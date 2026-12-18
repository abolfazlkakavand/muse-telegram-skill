#!/usr/bin/env python3
"""Secret gateway in front of a local Telegram Bot API server.

Runs on the owner's server (Sweden). The bot token lives ONLY here
(env file, mode 0600); Muse talks to this gateway over HTTPS with a
Bearer secret. The local Bot API server binds 127.0.0.1:8081 and is
never world-open. Methods are allowlisted; sends are restricted to
the configured owner chat when OWNER_CHAT_ID is set. Files stream
both ways; nothing is buffered whole in RAM. Logs never contain the
token, secret, or file names.
"""
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import tempfile
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("BOT_TOKEN", "")
SECRET = os.environ.get("GATEWAY_SECRET", "")
LOCAL = os.environ.get("LOCAL_BOT_API", "http://127.0.0.1:8081")
OWNER_CHAT_ID = os.environ.get("OWNER_CHAT_ID", "")
PORT = int(os.environ.get("GATEWAY_PORT", "2054"))  # behind nginx TLS :2053
DATA_DIR = os.environ.get("BOT_API_DATA_DIR", "/var/lib/telegram-bot-api")
MAX_BODY = 2000 * 1000 * 1000 + 1024 * 1024
MAX_FETCH = 2000 * 1000 * 1000          # local Bot API upload cap
MAX_SPLIT = 10 * 1000 * 1000 * 1000     # split-download ceiling (spool cap)
PART_SIZE = 1900 * 1000 * 1000          # each split part stays under cap
CHUNK = 1024 * 1024                     # 1 MiB streaming chunks
# Single source of truth: ../VERSION, read at runtime when present.
# The literal is only the fallback for the lone copy installed at
# /usr/local/bin/file-gateway.py; a consistency test asserts the
# VERSION file and every language's fallback match.
GATEWAY_VERSION = "3.9.55"
try:
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                           "..", "VERSION"), encoding="utf-8") as _vf:
        _v = _vf.read().strip()
    if re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", _v):
        GATEWAY_VERSION = _v
except OSError:
    pass
# fetch-send progress by operation id (idempotency + status polling)
_PROGRESS = {}
_PROGRESS_LOCK = threading.Lock()
_PROGRESS_TTL = 3600
# Queue/concurrency (v3.9.13): the file server is small, so only ONE
# large transfer (fetch-send download+send, chunked-upload send, or a
# >50MB multipart proxy) runs at a time; the rest wait in queue
# (progress phase "queued") instead of crushing RAM/bandwidth.
_LARGE_SEND_SEM = threading.BoundedSemaphore(1)
LARGE_QUEUE_TIMEOUT = 3600
UPLOAD_CHUNK_MAX = 16 * 1024 * 1024
# Stage 6: per-upload locks so concurrent init/chunk/send for the
# same upload_id can never interleave (double append, truncate a
# live upload, or deliver the same upload twice).
_UPLOAD_LOCKS = {}
_UPLOAD_LOCKS_GUARD = threading.Lock()
_CLAIM_LOCK = threading.Lock()


def _upload_lock(upload_id):
    with _UPLOAD_LOCKS_GUARD:
        return _UPLOAD_LOCKS.setdefault(upload_id, threading.Lock())
VIDEO_EXTS = (".mp4", ".mov", ".m4v")
VIDEO_CTYPES = ("video/mp4", "video/quicktime", "video/x-m4v")


def _is_video(filename, ctype):
    name = (filename or "").lower()
    return name.endswith(VIDEO_EXTS) or (ctype or "").lower() in VIDEO_CTYPES


class _LargeSlot:
    """One large transfer at a time; queued waiters report phase
    "queued" and honour cancel while waiting."""
    def __init__(self, op_id=None):
        self.op_id = op_id
        self.held = False
    def __enter__(self):
        deadline = time.time() + LARGE_QUEUE_TIMEOUT
        while True:
            if _LARGE_SEND_SEM.acquire(timeout=2.0):
                self.held = True
                return self
            if self.op_id:
                if (_progress_get(self.op_id) or {}).get("cancel_requested"):
                    raise FetchError(499, "cancelled while queued")
                _progress_set(self.op_id, phase="queued")
            if time.time() > deadline:
                raise FetchError(503, "large-send queue timeout; "
                                      "try again later")
    def __exit__(self, *exc):
        if self.held:
            _LARGE_SEND_SEM.release()
            self.held = False
        return False

ALLOWED_METHODS = {
    "getMe", "getUpdates", "sendMessage", "editMessageText",
    "deleteMessage", "sendChatAction", "sendDocument", "sendPhoto",
    "sendVideo", "sendAudio", "sendVoice", "sendAnimation",
    "sendSticker", "sendMediaGroup", "sendPoll", "stopPoll",
    "answerCallbackQuery", "setMessageReaction", "getFile",
    "getWebhookInfo", "deleteWebhook", "setMyCommands",
    "getMyCommands", "getChatMember", "sendLocation", "forwardMessage",
    "copyMessage", "pinChatMessage", "unpinChatMessage", "logOut",
    "close", "sendRichMessage", "deleteMyCommands",
    "editMessageReplyMarkup", "leaveChat", "setMyProfilePhoto",
    "getUserProfilePhotos",
}
SEND_METHODS = {m for m in ALLOWED_METHODS if m.startswith("send")}
# Stage 6: the owner-chat restriction covers every mutating method
# that carries a chat_id (not only small JSON send*), including
# multipart bodies. Read-only methods (getChatMember etc.) and
# leaveChat (group cleanup) stay unrestricted.
OWNER_CHAT_METHODS = SEND_METHODS | {
    "editMessageText", "editMessageReplyMarkup", "deleteMessage",
    "pinChatMessage", "unpinChatMessage", "stopPoll",
    "forwardMessage", "copyMessage", "sendChatAction",
    "setMessageReaction"}


def _local_conn():
    p = urllib.parse.urlsplit(LOCAL)
    conn = http.client.HTTPConnection(p.hostname, p.port or 80,
                                      timeout=3600)
    try:
        conn.connect()
        conn.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except OSError:
        pass
    return conn


# --- fetch spool retention (owner rule v3.9.5) ---------------------------
# A fetched file is teed into the spool while it streams to Telegram.
# After a confirmed send it stays 10 minutes (a re-request in that
# window resends from spool, no re-download), then it is deleted from
# the server. A cancelled/failed partial also stays 10 minutes (a
# re-request resumes it with a Range request when possible), then it
# is deleted. Spool cap 10 GB: over the cap the owner is warned, the
# current send always finishes (never cancelled mid-send), and only
# then are the oldest finished spool files pruned.
SPOOL_DIR = os.environ.get(
    "FETCH_SPOOL_DIR",
    os.path.join(tempfile.gettempdir(), "muse-fetch-spool"))
SPOOL_RETENTION_SECONDS = 600
SPOOL_CAP_BYTES = 10 * 1000 * 1000 * 1000
_SPOOL_WARNED_AT = [0.0]


def _spool_paths(op_id):
    safe = re.sub(r"[^A-Za-z0-9_.:-]+", "_", op_id)[:128]
    return (os.path.join(SPOOL_DIR, safe + ".bin"),
            os.path.join(SPOOL_DIR, safe + ".json"))


def _spool_write_meta(op_id, meta):
    os.makedirs(SPOOL_DIR, mode=0o700, exist_ok=True)
    _, meta_path = _spool_paths(op_id)
    tmp = meta_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(meta, fh)
    os.replace(tmp, meta_path)


def _spool_read_all():
    out = []
    try:
        names = os.listdir(SPOOL_DIR)
    except OSError:
        return out
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(SPOOL_DIR, name),
                      encoding="utf-8") as fh:
                meta = json.load(fh)
            if isinstance(meta, dict) and meta.get("operation_id"):
                out.append(meta)
        except (OSError, ValueError):
            continue
    return out


def _spool_delete(meta):
    data_path, meta_path = _spool_paths(meta["operation_id"])
    for path in (data_path, meta_path):
        try:
            os.unlink(path)
        except OSError:
            pass


def _spool_warn_owner(total):
    now = time.time()
    if now - _SPOOL_WARNED_AT[0] < 3600 or not OWNER_CHAT_ID:
        return
    _SPOOL_WARNED_AT[0] = now
    try:
        conn = _local_conn()
        body = json.dumps({
            "chat_id": int(OWNER_CHAT_ID),
            "text": ("⚠️ فضای موقت فایل‌ها (spool) از ۱۰ گیگابایت گذشت "
                     f"({total / 1e9:.1f} گیگابایت). ارسال فعلی قطع "
                     "نمی‌شه؛ بعد از تموم شدنش قدیمی‌ترین فایل‌های "
                     "موقت پاک می‌شن.")}).encode()
        conn.request("POST", f"/bot{TOKEN}/sendMessage", body,
                     {"Content-Type": "application/json"})
        conn.getresponse().read()
        conn.close()
    except Exception:
        pass


def _dir_entries(d):
    try:
        return [os.path.join(d, n) for n in os.listdir(d)]
    except OSError:
        return []


def _fsize(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def _fmtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0


def _active_op(op_id):
    """True while a transfer for this op is really running, so the
    periodic prune never deletes a file mid-send."""
    rec = _progress_get(op_id)
    return bool(rec and rec.get("phase") in
                ("queued", "fetching", "downloading", "sending",
                 "uploading"))


def _spool_prune(protect_op=None, now=None):
    """Real retention + cap, run periodically (see _prune_loop) and
    opportunistically: expired finished spool AND upload files are
    deleted after the 10-minute window; orphans (data/meta left by a
    crash, corrupt meta, stale .tmp) older than the window are
    deleted too. The 10 GB cap counts EVERYTHING in the spool —
    fetch spool, chunked uploads and orphans — warns the owner, and
    prunes oldest finished/orphan files first. In-progress files
    and `protect_op` are never touched: a send is never cancelled
    by pruning."""
    now = time.time() if now is None else now
    finished = []   # (finished_at, size, [paths]) cap candidates
    total = 0
    # --- fetch spool entries (meta-tracked) ---
    known = set()
    for meta in _spool_read_all():
        op = meta["operation_id"]
        data_path, meta_path = _spool_paths(op)
        known.update((data_path, meta_path))
        size = _fsize(data_path)
        state = meta.get("state")
        expires = meta.get("expires_at")
        if state in ("sent", "partial", "cancelled", "complete",
                     "failed", "unknown") \
                and isinstance(expires, (int, float)) \
                and now >= expires and op != protect_op \
                and not _active_op(op):
            _spool_delete(meta)      # verified gone from the server
            continue
        total += size
        if state in ("sent", "partial", "cancelled", "complete",
                     "failed", "unknown") and op != protect_op \
                and not _active_op(op):
            finished.append((meta.get("finished_at")
                             or meta.get("created_at") or 0,
                             size, [data_path, meta_path]))
    # --- chunked uploads (meta-tracked) ---
    up_dir = os.path.join(SPOOL_DIR, "uploads")
    for path in _dir_entries(up_dir):
        if not path.endswith(".json"):
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                meta = json.load(fh)
            uid = meta["upload_id"]
        except (OSError, ValueError, KeyError, TypeError):
            continue    # corrupt meta: handled as orphan below
        data_path, meta_path = _upload_paths(uid)
        known.update((data_path, meta_path))
        size = _fsize(data_path)
        expires = meta.get("expires_at")
        op = "upload:" + uid
        if meta.get("state") in ("sent", "failed", "complete",
                                 "cancelled", "uploading", "unknown") \
                and isinstance(expires, (int, float)) \
                and now >= expires and not _active_op(op):
            for fp in (data_path, meta_path):
                try:
                    os.unlink(fp)
                except OSError:
                    pass
            continue
        total += size
        if meta.get("state") in ("sent", "failed", "complete",
                                 "cancelled", "unknown") \
                and not _active_op(op):
            finished.append((meta.get("finished_at")
                             or meta.get("created_at") or 0,
                             size, [data_path, meta_path]))
    # --- orphans: crash leftovers with no (readable) meta ---
    for path in _dir_entries(SPOOL_DIR) + _dir_entries(up_dir):
        if path in known or os.path.isdir(path):
            continue
        size = _fsize(path)
        if now - _fmtime(path) >= SPOOL_RETENTION_SECONDS:
            try:
                os.unlink(path)
                continue
            except OSError:
                pass
        total += size
        finished.append((_fmtime(path), size, [path]))
    if total > SPOOL_CAP_BYTES:
        _spool_warn_owner(total)
        for _at, size, paths in sorted(finished):
            if total <= SPOOL_CAP_BYTES:
                break
            total -= size
            for fp in paths:
                try:
                    os.unlink(fp)
                except OSError:
                    pass
    return total


def _prune_loop():
    """Periodic housekeeping: retention/cap hold even when no new
    transfer arrives to trigger an opportunistic prune."""
    while True:
        time.sleep(60)
        try:
            _spool_prune()
        except Exception:
            pass


def _spool_find(url_sha, chat_id, now=None):
    """Reusable spool entry for the same URL+chat inside retention."""
    now = time.time() if now is None else now
    best = None
    for meta in _spool_read_all():
        if meta.get("url_sha256") != url_sha \
                or str(meta.get("chat_id")) != str(chat_id):
            continue
        if meta.get("state") not in ("sent", "complete", "partial",
                                     "cancelled", "unknown", "sending",
                                     "fetching", "downloading"):
            continue
        if isinstance(meta.get("expires_at"), (int, float)) \
                and now >= meta["expires_at"]:
            continue
        data_path, _ = _spool_paths(meta["operation_id"])
        if not os.path.isfile(data_path):
            continue
        if best is None or (meta.get("finished_at") or 0) > \
                (best.get("finished_at") or 0):
            best = meta
    return best


class FetchError(Exception):
    def __init__(self, code, description):
        super().__init__(description)
        self.code = code
        self.description = description


def _progress_set(op_id, **fields):
    with _PROGRESS_LOCK:
        now = time.time()
        for key in [k for k, v in _PROGRESS.items()
                    if now - v.get("updated_at", now) > _PROGRESS_TTL]:
            del _PROGRESS[key]
        rec = _PROGRESS.setdefault(op_id, {"operation_id": op_id})
        rec.update(fields, updated_at=now)
        return dict(rec)


def _progress_get(op_id):
    with _PROGRESS_LOCK:
        rec = _PROGRESS.get(op_id)
        return dict(rec) if rec else None


def _validate_public_https(url):
    """SSRF guard for fetch-send: https on port 443 only, no
    userinfo, and EVERY resolved address must be a public IP.
    Returns (host, ip, path) — the caller connects to the validated
    IP itself (TLS SNI/cert still checked against the host), so a
    DNS-rebinding second resolution can never swap in a private
    address between check and connect."""
    if not isinstance(url, str) or len(url) > 4000:
        raise FetchError(400, "url must be an https link")
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or not parts.hostname \
            or parts.username or parts.password \
            or (parts.port or 443) != 443:
        raise FetchError(400, "only https://host links (port 443) "
                              "can be fetched")
    host = parts.hostname.lower()
    try:
        infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    except OSError:
        raise FetchError(502, "host does not resolve")
    ips = []
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global:
            raise FetchError(403, "host resolves to a non-public "
                                  "address; fetch refused")
        ips.append(ip)
    if not ips:
        raise FetchError(502, "host does not resolve")
    ips.sort(key=lambda ip: ip.version)      # prefer IPv4
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    return host, str(ips[0]), path


def _open_fetch(url, redirects=5, range_from=None, if_range=None):
    """GET an https URL through the SSRF guard, following redirects
    only after re-validating each hop. Returns (response, final_url).
    The body is streamed by the caller; nothing touches disk here."""
    for _ in range(redirects + 1):
        host, ip, path = _validate_public_https(url)
        raw = socket.create_connection((ip, 443), timeout=30)
        raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        ctx = ssl.create_default_context()
        sock = ctx.wrap_socket(raw, server_hostname=host)
        conn = http.client.HTTPConnection(host, 443, timeout=120)
        conn.sock = sock
        headers = {"Host": host,
                   "User-Agent": "muse-file-gateway/3.9.5",
                   "Accept-Encoding": "identity",
                   "Connection": "close"}
        if range_from:
            headers["Range"] = f"bytes={range_from}-"
            if if_range:
                # Resume only if the origin file is unchanged; a
                # changed ETag/Last-Modified makes the origin answer
                # 200 with the whole new file instead of a 206 tail
                # that would corrupt the retained partial.
                headers["If-Range"] = if_range
        conn.request("GET", path, headers=headers)
        resp = conn.getresponse()
        if resp.status in (301, 302, 303, 307, 308):
            location = resp.getheader("Location") or ""
            resp.read(65536)
            conn.close()
            if not location:
                raise FetchError(502, "redirect without location")
            url = urllib.parse.urljoin(url, location)
            continue
        if resp.status == 416 and range_from:
            # Range not satisfiable: keep the Content-Range total so
            # the caller can tell "partial is already complete" from
            # "partial is stale" instead of retrying forever.
            crange = resp.getheader("Content-Range") or ""
            resp.read(65536)
            conn.close()
            raise FetchError(416, crange)
        if resp.status not in (200, 206):
            resp.read(65536)
            conn.close()
            raise FetchError(502, f"download failed: HTTP {resp.status}")
        return resp, conn, url
    raise FetchError(502, "too many redirects")


def _parse_content_range(value):
    """(start, end, total) from a Content-Range header; any part may
    be None ('bytes */123' -> (None, None, 123))."""
    m = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+|\*)", (value or "").strip())
    if m:
        return (int(m.group(1)), int(m.group(2)),
                None if m.group(3) == "*" else int(m.group(3)))
    m = re.fullmatch(r"bytes \*/(\d+)", (value or "").strip())
    if m:
        return (None, None, int(m.group(1)))
    return (None, None, None)


def _resume_response_ok(resp, resume_from, expected_total, stored_etag):
    """A 206 is only appended to the retained partial when it really
    continues THAT file: Content-Range starts exactly at the partial
    size, the total matches the retained total (when known), the
    declared length fits, and the ETag still matches the one stored
    with the partial. Anything else must restart from zero rather
    than splice two different files together."""
    if resp.status != 206:
        return False
    start, end, total = _parse_content_range(
        resp.getheader("Content-Range"))
    if start != resume_from or end is None or end < start:
        return False
    if total is not None and end >= total:
        return False
    if expected_total is not None and total is not None \
            and total != expected_total:
        return False
    length = resp.getheader("Content-Length")
    if length and length.isdigit() \
            and int(length) != end - start + 1:
        return False
    etag = resp.getheader("ETag")
    if stored_etag and etag and etag != stored_etag:
        return False
    return True


def _safe_filename(name, url, content_disposition=""):
    cand = ""
    m = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)"?',
                  content_disposition or "", re.IGNORECASE)
    if m:
        cand = urllib.parse.unquote(m.group(1))
    if not cand:
        cand = name or urllib.parse.unquote(
            urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1])
    cand = re.sub(r"[^A-Za-z0-9._()\- ]+", "_", cand).strip(" .")
    return (cand or "download.bin")[:180]


def _send_document_stream(chat_id, caption, filename, ctype, total,
                          chunks, op_id, phase, method="sendDocument",
                          field="document", extra_fields=None):
    """Multipart sendDocument/sendVideo to the local Bot API, streaming
    chunks straight through (1 MiB), counting bytes for progress and
    the size cap. `total` is the exact file size (multipart needs it).
    A definite Telegram rejection of sendVideo raises FetchError with
    code 422 so the caller can honestly fall back to sendDocument."""
    boundary = "----muse-" + uuid.uuid4().hex
    head = (f"--{boundary}\r\nContent-Disposition: form-data; "
            f'name="chat_id"\r\n\r\n{chat_id}\r\n').encode()
    if caption:
        head += (f"--{boundary}\r\nContent-Disposition: form-data; "
                 f'name="caption"\r\n\r\n{caption}\r\n').encode()
    for k, v in (extra_fields or {}).items():
        if v is None:
            continue
        head += (f"--{boundary}\r\nContent-Disposition: form-data; "
                 f'name="{k}"\r\n\r\n{v}\r\n').encode()
    head += (f"--{boundary}\r\nContent-Disposition: form-data; "
             f'name="{field}"; filename="{filename}"\r\n'
             f"Content-Type: {ctype}\r\n\r\n").encode()
    tail = f"\r\n--{boundary}--\r\n".encode()
    conn = _local_conn()
    conn.putrequest("POST", f"/bot{TOKEN}/{method}")
    conn.putheader("Content-Type",
                   f"multipart/form-data; boundary={boundary}")
    conn.putheader("Content-Length",
                   str(len(head) + total + len(tail)))
    conn.endheaders()
    conn.send(head)
    sent = 0
    last_report = 0.0
    for chunk in chunks:
        if not chunk:
            continue
        if (_progress_get(op_id) or {}).get("cancel_requested"):
            conn.close()
            raise FetchError(499, "cancelled")
        sent += len(chunk)
        if sent > MAX_FETCH:
            conn.close()
            raise FetchError(413, "file is over the 2000 MB cap")
        conn.send(chunk)
        now = time.time()
        if now - last_report >= 1.0:
            last_report = now
            _progress_set(op_id, phase=phase, bytes=sent, total=total)
    if sent != total:
        conn.close()
        raise FetchError(502, "download size changed mid-transfer")
    conn.send(tail)
    resp = conn.getresponse()
    data = resp.read()
    conn.close()
    try:
        result = json.loads(data.decode("utf-8", "replace"))
    except ValueError:
        raise FetchError(502, "local Bot API returned non-JSON")
    if not result.get("ok"):
        desc = str(result.get("description") or "send failed")[:200]
        # Definite rejection (we got a Telegram answer): video callers
        # may fall back to document without risking a duplicate.
        raise FetchError(422 if method == "sendVideo" else 502,
                         "telegram error: " + desc)
    return result.get("result") or {}, sent


def _send_media_stream(chat_id, caption, filename, ctype, total,
                       chunk_factory, op_id, phase, want_video=None):
    """Send as video when the file is a video (v3.9.13), else document.
    `chunk_factory` is a callable returning a FRESH chunk iterator, so
    a definite sendVideo rejection can honestly retry as sendDocument
    from the same spool without re-downloading. Returns
    (result, sent, sent_as, fallback_reason)."""
    if want_video is None:
        want_video = _is_video(filename, ctype)
    if want_video:
        try:
            result, sent = _send_document_stream(
                chat_id, caption, filename, ctype, total,
                chunk_factory(), op_id, phase, method="sendVideo",
                field="video",
                extra_fields={"supports_streaming": "true"})
            return result, sent, "video", None
        except FetchError as exc:
            if exc.code != 422:
                raise
            reason = exc.description
            note = "⚠️ به‌صورت سند فرستاده شد (تلگرام ویدیو رو قبول نکرد)."
            cap2 = ((caption + "\n" + note) if caption else note)[:1024]
            result, sent = _send_document_stream(
                chat_id, cap2, filename, ctype, total,
                chunk_factory(), op_id, phase)
            return result, sent, "document", reason
    result, sent = _send_document_stream(
        chat_id, caption, filename, ctype, total, chunk_factory(),
        op_id, phase)
    return result, sent, "document", None


def _send_split_parts(chat_id, meta, spool_path, total, filename,
                      ctype, op_id, resend=False):
    """Send a complete spool file as <2GB parts with the persistent
    per-part ledger (stage 6, same meta format as the Rust
    gateway): each part is claimed in meta before its Bot API call
    and recorded sent before the next part, so a retry after
    cancel/crash/rollback resumes at the first unsent part and
    never repeats a sent one. An unknown-outcome part stops the
    retry with 409 unless resend is explicit."""
    nparts = (total + PART_SIZE - 1) // PART_SIZE
    ledger = meta.get("split_parts")
    if not isinstance(ledger, list) or len(ledger) != nparts \
            or meta.get("split_part_size") != PART_SIZE \
            or meta.get("split_total") != total:
        ledger = [{"index": i + 1, "state": "pending",
                   "message_id": None,
                   "bytes": min(PART_SIZE, total - i * PART_SIZE)}
                  for i in range(nparts)]
        meta.update(split_parts=ledger, split_part_size=PART_SIZE,
                    split_total=total)
    meta.update(state="sending", updated_at=time.time())
    _spool_write_meta(meta["operation_id"], meta)
    message_ids = []
    with open(spool_path, "rb") as fh:
        for i in range(nparts):
            plen = min(PART_SIZE, total - i * PART_SIZE)
            part = ledger[i]
            if part.get("state") == "sent":
                message_ids.append(part.get("message_id"))
                continue
            if part.get("state") == "unknown" and not resend:
                meta.update(state="unknown", updated_at=time.time())
                _spool_write_meta(meta["operation_id"], meta)
                raise FetchError(
                    409, f"part {i+1} send outcome unknown; "
                         "not resending")
            if (_progress_get(op_id) or {}).get("cancel_requested"):
                raise FetchError(499, "cancelled")
            part.update(state="sending", bytes=plen)
            meta["updated_at"] = time.time()
            _spool_write_meta(meta["operation_id"], meta)
            fh.seek(i * PART_SIZE)
            left = [plen]
            def part_chunks(left=left, fh=fh):
                while left[0] > 0:
                    chunk = fh.read(min(CHUNK, left[0]))
                    if not chunk:
                        break
                    left[0] -= len(chunk)
                    yield chunk
            pcap = (f"قسمت {i+1} از {nparts} — {filename}\n"
                    f"برای چسباندن همه قسمت‌ها به ترتیب: "
                    f"cat {filename}.part* > {filename}")
            try:
                pres, _ = _send_document_stream(
                    chat_id, pcap[:1024], f"{filename}.part{i+1:03d}",
                    ctype, plen, part_chunks(), op_id, "sending")
            except FetchError as exc:
                part["state"] = "pending" if exc.code == 499 else "failed"
                meta["updated_at"] = time.time()
                _spool_write_meta(meta["operation_id"], meta)
                raise
            part.update(state="sent",
                        message_id=pres.get("message_id"))
            meta["updated_at"] = time.time()
            _spool_write_meta(meta["operation_id"], meta)
            message_ids.append(pres.get("message_id"))
    result = {"message_id": message_ids[-1] if message_ids else None,
              "message_ids": message_ids, "parts": nparts}
    return result, total


def _fetch_probe(body):
    """Size check BEFORE any download: open the https URL (SSRF-guarded),
    read headers only, close immediately. Reports whether the file is
    over the 2000 MB local Bot API cap and whether splitting it on this
    server is feasible (size ceiling + free disk)."""
    if not OWNER_CHAT_ID:
        raise FetchError(403, "OWNER_CHAT_ID is not configured")
    if str(body.get("chat_id") or "") != OWNER_CHAT_ID:
        raise FetchError(403, "chat not allowed")
    url = body.get("url") or ""
    resp, conn, final_url = _open_fetch(url)
    try:
        length = resp.getheader("Content-Length")
        total = int(length) if length and length.isdigit() else None
        filename = _safe_filename(str(body.get("filename") or ""),
                                  final_url,
                                  resp.getheader("Content-Disposition") or "")
    finally:
        conn.close()
    feasible = False
    if total is not None and total > MAX_FETCH and total <= MAX_SPLIT:
        try:
            os.makedirs(SPOOL_DIR, mode=0o700, exist_ok=True)
            feasible = shutil.disk_usage(SPOOL_DIR).free > total + 500_000_000
        except OSError:
            feasible = False
    return {"ok": True, "bytes": total, "filename": filename,
            "over_limit": bool(total is not None and total > MAX_FETCH),
            "split_feasible": feasible, "limit_bytes": MAX_FETCH}


def _fetch_send_inner(body):
    """Download an https file ON this server and send it to the
    owner's chat via the local Bot API — one transfer instead of
    download-to-Muse + upload-to-server. Owner chat only, SSRF-
    guarded, size-capped, streamed through a retention spool:
    sent/complete files and cancelled partials stay 10 minutes for a
    re-request (resend/resume from spool), then are deleted from
    the server; the 10 GB spool cap warns the owner and prunes the
    oldest finished files after the current send, never mid-send."""
    if not OWNER_CHAT_ID:
        raise FetchError(403, "OWNER_CHAT_ID is not configured; "
                              "fetch-send is owner-only")
    chat_id = str(body.get("chat_id") or "")
    if chat_id != OWNER_CHAT_ID:
        raise FetchError(403, "chat not allowed")
    url = body.get("url") or ""
    caption = str(body.get("caption") or "")[:1024]
    split = bool(body.get("split"))
    op_id = str(body.get("operation_id") or "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", op_id):
        op_id = "fetch-" + uuid.uuid4().hex
    with _CLAIM_LOCK:
        existing = _progress_get(op_id)
        if existing and existing.get("phase") == "done" \
                and not body.get("resend"):
            return dict(existing["result"], duplicate=True,
                        operation_id=op_id)
        if existing and existing.get("phase") in ("downloading",
                                                  "sending", "fetching"):
            raise FetchError(409, "this fetch is already running")
        # Claim atomically: a concurrent same-operation request can
        # no longer slip between the check and the first progress
        # write and deliver the file a second time.
        _progress_set(op_id, phase="downloading", bytes=0,
                      cancel_requested=bool(
                          (existing or {}).get("cancel_requested")))
    _spool_prune(protect_op=op_id)
    url_sha = hashlib.sha256(url.encode()).hexdigest()
    now = time.time()
    meta = {"operation_id": op_id, "chat_id": chat_id,
            "url_sha256": url_sha, "state": "downloading",
            "created_at": now, "finished_at": None,
            "expires_at": None, "bytes": 0, "total": None,
            "filename": None, "ctype": "application/octet-stream",
            "caption": caption, "etag": None, "last_modified": None,
            "message_id": None}
    spool_path, _ = _spool_paths(op_id)
    sent_as, fallback_reason = "document", None
    os.makedirs(SPOOL_DIR, mode=0o700, exist_ok=True)
    reusable = None if body.get("force_refetch") else \
        _spool_find(url_sha, chat_id)
    try:
        if reusable and reusable.get("state") == "sent" \
                and reusable.get("message_id") \
                and reusable.get("caption") == caption \
                and not body.get("resend") \
                and not body.get("force_refetch"):
            # Same file + same caption already delivered inside
            # retention, even under a different operation_id: a
            # retry must not deliver it again. A new caption is a
            # new, legitimate send and falls through to resend.
            out = {"ok": True,
                   "message_id": reusable["message_id"],
                   "message_ids": reusable.get("message_ids"),
                   "parts": reusable.get("parts"),
                   "bytes": reusable.get("bytes"),
                   "filename": reusable.get("filename"),
                   "via_bot": "file", "operation_id": op_id,
                   "from_spool": True, "duplicate": True,
                   "sent_as": reusable.get("sent_as") or "document",
                   "video_fallback_reason": None,
                   "spool_retained_seconds": SPOOL_RETENTION_SECONDS}
            _progress_set(op_id, phase="done", result=out)
            return out
        if reusable and reusable.get("state") == "unknown" \
                and not reusable.get("split_parts") \
                and not body.get("resend"):
            # A previous send's outcome is unknown (Rust gateway):
            # never resend blindly after a rollback either.
            raise FetchError(409, "previous send outcome unknown; "
                                  "not resending")
        if reusable and (reusable.get("state") in ("sent", "complete")
                or (reusable.get("state") in ("unknown", "cancelled",
                        "sending", "fetching", "downloading")
                    and isinstance(reusable.get("total"), int)
                    and reusable.get("total", 0) > 0
                    and os.path.isfile(_spool_paths(
                        reusable["operation_id"])[0])
                    and os.path.getsize(_spool_paths(
                        reusable["operation_id"])[0])
                        == reusable["total"])):
            # Re-request inside retention: resend from spool, no
            # re-download; retention extends another 10 minutes.
            src_path, _ = _spool_paths(reusable["operation_id"])
            total = os.path.getsize(src_path)
            meta.update(filename=reusable.get("filename")
                        or "download.bin",
                        ctype=reusable.get("ctype")
                        or "application/octet-stream",
                        total=total, state="sending")
            _spool_write_meta(op_id, meta)
            _progress_set(op_id, phase="sending", bytes=0, total=total,
                          cancel_requested=bool(
                              (_progress_get(op_id) or {})
                              .get("cancel_requested")))
            def _spool_chunks(path=src_path):
                with open(path, "rb") as fh:
                    yield from iter(lambda: fh.read(CHUNK), b"")
            if total > MAX_FETCH or reusable.get("split_parts"):
                result, sent = _send_split_parts(
                    chat_id, reusable, src_path, total,
                    meta["filename"], meta["ctype"], op_id,
                    resend=bool(body.get("resend")))
                sent_as, fallback_reason = "document", None
            else:
                result, sent, sent_as, fallback_reason = \
                    _send_media_stream(
                        chat_id, caption, meta["filename"],
                        meta["ctype"], total, _spool_chunks, op_id,
                        "sending",
                        want_video=bool(body.get("as_video"))
                        or _is_video(meta["filename"], meta["ctype"]))
            if reusable["operation_id"] != op_id:
                # Keep one retained copy (the original), extend it.
                reusable["expires_at"] = time.time() \
                    + SPOOL_RETENTION_SECONDS
                reusable["finished_at"] = time.time()
                reusable["caption"] = caption
                reusable["message_id"] = result.get("message_id")
                _spool_write_meta(reusable["operation_id"], reusable)
                _spool_delete(meta)
            filename = meta["filename"]
            from_spool = True
        else:
            from_spool = False
            resume_from = 0
            if reusable and reusable.get("state") in ("partial",
                                                      "cancelled") \
                    and isinstance(reusable.get("total"), int) \
                    and reusable.get("bytes", 0) > 0 \
                    and reusable["bytes"] < reusable["total"]:
                resume_from = int(reusable["bytes"])
            stored_etag = (reusable or {}).get("etag")
            if_range = stored_etag or (reusable or {}).get(
                "last_modified")
            try:
                resp, conn, final_url = _open_fetch(
                    url, range_from=resume_from or None,
                    if_range=if_range if resume_from else None)
            except FetchError as exc:
                if exc.code != 416 or not resume_from:
                    raise
                _st, _en, range_total = _parse_content_range(
                    exc.description)
                if range_total is not None \
                        and range_total == resume_from:
                    # The retained partial IS the whole file (the
                    # last bytes landed before the drop): mark it
                    # complete and send from spool, no re-download
                    # and no endless 416 retry.
                    reusable.update(state="complete",
                                    total=range_total,
                                    bytes=range_total,
                                    finished_at=time.time(),
                                    expires_at=time.time()
                                    + SPOOL_RETENTION_SECONDS)
                    _spool_write_meta(reusable["operation_id"],
                                      reusable)
                    _progress_set(op_id, phase="queued")
                    body2 = dict(body)
                    body2.pop("force_refetch", None)
                    return _fetch_send_inner(body2)
                # Stale partial (origin shrank/changed): discard it
                # and fetch the whole file once, from zero.
                _spool_delete(reusable)
                reusable = None
                resume_from = 0
                resp, conn, final_url = _open_fetch(url)
            try:
                if resume_from and _resume_response_ok(
                        resp, resume_from, reusable.get("total"),
                        stored_etag):
                    _st, _en, range_total = _parse_content_range(
                        resp.getheader("Content-Range"))
                    total = range_total if range_total is not None \
                        else reusable["total"]
                    mode = "ab"
                elif resume_from and resp.status == 206:
                    # Invalid continuation (wrong start/total/ETag):
                    # never splice it onto the partial. Restart the
                    # whole download once.
                    conn.close()
                    _spool_delete(reusable)
                    reusable = None
                    resume_from = 0
                    resp, conn, final_url = _open_fetch(url)
                    mode = "wb"
                    length = resp.getheader("Content-Length")
                    total = int(length) if length and length.isdigit() \
                        else None
                else:
                    resume_from = 0
                    mode = "wb"
                    length = resp.getheader("Content-Length")
                    total = int(length) if length and length.isdigit() \
                        else None
                cap = MAX_SPLIT if split else MAX_FETCH
                if total is not None and total > cap:
                    raise FetchError(413,
                                     "file is over the 2000 MB cap")
                filename = _safe_filename(
                    str(body.get("filename") or "")
                    or (reusable or {}).get("filename") or "",
                    final_url,
                    resp.getheader("Content-Disposition") or "")
                ctype = (resp.getheader("Content-Type")
                         or "application/octet-stream") \
                    .split(";")[0].strip()
                if not re.fullmatch(r"[A-Za-z0-9!#$&^_.+-]+/"
                                    r"[A-Za-z0-9!#$&^_.+-]+", ctype):
                    ctype = "application/octet-stream"
                meta.update(filename=filename, ctype=ctype,
                            total=total, bytes=resume_from,
                            etag=resp.getheader("ETag")
                            or (stored_etag if resume_from else None),
                            last_modified=resp.getheader(
                                "Last-Modified"))
                if resume_from:
                    src_path, _ = _spool_paths(
                        reusable["operation_id"])
                    if os.path.abspath(src_path) != \
                            os.path.abspath(spool_path):
                        with open(src_path, "rb") as src, \
                                open(spool_path, "wb") as dst:
                            while True:
                                chunk = src.read(CHUNK)
                                if not chunk:
                                    break
                                dst.write(chunk)
                        _spool_delete(reusable)
                _spool_write_meta(op_id, meta)
                if total is not None and not split:
                    # Tee: origin -> Telegram + spool in one pass.
                    meta["state"] = "fetching"
                    _spool_write_meta(op_id, meta)
                    _progress_set(op_id, phase="fetching",
                                  bytes=resume_from, total=total,
                                  cancel_requested=bool(
                                      (_progress_get(op_id) or {})
                                      .get("cancel_requested")))
                    spool_fh = open(spool_path, mode)
                    got = [resume_from]

                    def tee():
                        try:
                            if resume_from:
                                with open(spool_path, "rb") as old:
                                    while True:
                                        chunk = old.read(CHUNK)
                                        if not chunk:
                                            break
                                        yield chunk
                            while True:
                                chunk = resp.read(CHUNK)
                                if not chunk:
                                    break
                                spool_fh.write(chunk)
                                got[0] += len(chunk)
                                meta["bytes"] = got[0]
                                yield chunk
                        finally:
                            spool_fh.close()
                    tee_used = [False]
                    def _tee_or_spool():
                        if not tee_used[0]:
                            tee_used[0] = True
                            yield from tee()
                        else:
                            # Video rejected after tee: spool is
                            # complete, resend as document from it.
                            with open(spool_path, "rb") as fh:
                                yield from iter(
                                    lambda: fh.read(CHUNK), b"")
                    try:
                        result, sent, sent_as, fallback_reason = \
                            _send_media_stream(
                                chat_id, caption, filename, ctype,
                                total, _tee_or_spool, op_id, "fetching",
                                want_video=bool(body.get("as_video"))
                                or _is_video(filename, ctype))
                    except BaseException:
                        meta["bytes"] = got[0]
                        raise
                else:
                    # Unknown size: spool first (one network
                    # transfer), then stream spool -> Telegram.
                    got = resume_from
                    last_report = 0.0
                    _progress_set(op_id, phase="downloading",
                                  bytes=resume_from, total=total,
                                  cancel_requested=bool(
                                      (_progress_get(op_id) or {})
                                      .get("cancel_requested")))
                    with open(spool_path, mode) as fh:
                        while True:
                            if (_progress_get(op_id) or {}).get(
                                    "cancel_requested"):
                                meta["bytes"] = got
                                raise FetchError(499, "cancelled")
                            chunk = resp.read(CHUNK)
                            if not chunk:
                                break
                            got += len(chunk)
                            if got > (MAX_SPLIT if split else MAX_FETCH):
                                meta["bytes"] = got
                                raise FetchError(
                                    413, "file is over the 2000 MB cap")
                            fh.write(chunk)
                            now2 = time.time()
                            if now2 - last_report >= 1.0:
                                last_report = now2
                                _progress_set(op_id,
                                              phase="downloading",
                                              bytes=got, total=None)
                    if total is not None and got != total:
                        # Short read: keep the partial for a validated
                        # resume; never send/split an incomplete file
                        # as if it were whole.
                        meta["bytes"] = got
                        raise FetchError(
                            502, "download incomplete: "
                            f"{got} of {total} bytes")
                    meta.update(bytes=got, total=got, state="sending")
                    _spool_write_meta(op_id, meta)
                    _progress_set(op_id, phase="sending", bytes=0,
                                  total=got)
                    if split and got > MAX_FETCH:
                        # Send <2GB parts sequentially with the
                        # persistent per-part ledger; owner rejoins
                        # them in order (cat instructions in each
                        # caption).
                        result, sent = _send_split_parts(
                            chat_id, meta, spool_path, got, filename,
                            ctype, op_id,
                            resend=bool(body.get("resend")))
                    else:
                        def _got_chunks():
                            with open(spool_path, "rb") as fh:
                                yield from iter(
                                    lambda: fh.read(CHUNK), b"")
                        result, sent, sent_as, fallback_reason = \
                            _send_media_stream(
                                chat_id, caption, filename, ctype, got,
                                _got_chunks, op_id, "sending",
                                want_video=bool(body.get("as_video"))
                                or _is_video(filename, ctype))
                    total = got
            finally:
                conn.close()
    except FetchError as exc:
        cancelled = exc.code == 499
        # Partial/cancelled spool stays 10 minutes for a re-request
        # (resume), then the prune deletes it from the server.
        try:
            meta["bytes"] = os.path.getsize(spool_path) \
                if os.path.isfile(spool_path) else meta.get("bytes", 0)
        except OSError:
            pass
        complete = meta.get("total") is not None \
            and meta.get("bytes") == meta.get("total") \
            and meta.get("bytes", 0) > 0
        meta.update(state="cancelled" if cancelled else
                    ("complete" if complete else "partial"),
                    finished_at=time.time(),
                    expires_at=time.time() + SPOOL_RETENTION_SECONDS)
        if meta.get("bytes"):
            _spool_write_meta(op_id, meta)
        else:
            _spool_delete(meta)
        _progress_set(op_id, phase="cancelled" if cancelled else "error",
                      error=exc.description)
        _spool_prune(protect_op=op_id)
        raise
    except (OSError, http.client.HTTPException) as exc:
        try:
            meta["bytes"] = os.path.getsize(spool_path) \
                if os.path.isfile(spool_path) else 0
        except OSError:
            meta["bytes"] = 0
        meta.update(state="partial", finished_at=time.time(),
                    expires_at=time.time() + SPOOL_RETENTION_SECONDS)
        if meta["bytes"]:
            _spool_write_meta(op_id, meta)
        else:
            _spool_delete(meta)
        _progress_set(op_id, phase="error", error=str(exc)[:200])
        _spool_prune(protect_op=op_id)
        raise FetchError(502, f"fetch failed: {exc}"[:220])
    # Confirmed send: retain the spool copy 10 minutes, then prune
    # deletes it from the server. Cap pruning runs now (after the
    # send), never mid-send.
    if not from_spool or reusable["operation_id"] == op_id:
        # Keep the split ledger (it may live on the reusable meta
        # when this operation adopted the retained copy).
        for _k in ("split_parts", "split_part_size", "split_total"):
            if _k not in meta and reusable and _k in reusable:
                meta[_k] = reusable[_k]
        meta.update(state="sent", bytes=sent, total=sent,
                    caption=caption, sent_as=sent_as,
                    message_id=result.get("message_id"),
                    message_ids=result.get("message_ids"),
                    parts=result.get("parts"),
                    finished_at=time.time(),
                    expires_at=time.time() + SPOOL_RETENTION_SECONDS)
        _spool_write_meta(op_id, meta)
    out = {"ok": True, "message_id": result.get("message_id"),
           "message_ids": result.get("message_ids"),
           "parts": result.get("parts"),
           "bytes": sent, "filename": filename, "via_bot": "file",
           "operation_id": op_id, "from_spool": from_spool,
           "sent_as": sent_as, "video_fallback_reason": fallback_reason,
           "spool_retained_seconds": SPOOL_RETENTION_SECONDS}
    _progress_set(op_id, phase="done", bytes=sent, total=sent,
                  result=out)
    _spool_prune(protect_op=op_id)
    return out


def _fetch_send(body):
    """Queue wrapper: one large transfer at a time (v3.9.13)."""
    op_id = str(body.get("operation_id") or "")
    existing = _progress_get(op_id) if op_id else None
    if existing and existing.get("phase") == "done" \
            and not body.get("resend"):
        return dict(existing["result"], duplicate=True,
                    operation_id=op_id)
    with _LargeSlot(op_id or None):
        return _fetch_send_inner(body)


# --- chunked/resumable upload (v3.9.13) ---------------------------------
# Muse uploads a large local file to the gateway spool in chunks;
# a dropped connection resumes from the server-side offset (status
# query), never from zero and never re-downloading. The final
# gateway->Telegram send is still ONE multipart request (the Bot API
# has no resumable upload), but it retries from this spool without
# re-uploading. Spool kept 10 minutes after send/failure, then pruned.
def _upload_paths(upload_id):
    safe = re.sub(r"[^A-Za-z0-9_.:-]+", "_", upload_id)[:128]
    d = os.path.join(SPOOL_DIR, "uploads")
    return (os.path.join(d, safe + ".bin"),
            os.path.join(d, safe + ".json"))


def _upload_meta(upload_id):
    _, mp = _upload_paths(upload_id)
    try:
        with open(mp, encoding="utf-8") as fh:
            meta = json.load(fh)
        return meta if isinstance(meta, dict) else None
    except (OSError, ValueError):
        return None


def _upload_write_meta(meta):
    dp, mp = _upload_paths(meta["upload_id"])
    os.makedirs(os.path.dirname(dp), mode=0o700, exist_ok=True)
    tmp = mp + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(meta, fh)
    os.replace(tmp, mp)


def _upload_prune(now=None):
    # Unified prune: uploads share the spool retention + 10 GB cap.
    return _spool_prune(now=now)


def _upload_init_inner(body):
    if not OWNER_CHAT_ID:
        raise FetchError(403, "OWNER_CHAT_ID is not configured")
    if str(body.get("chat_id") or "") != OWNER_CHAT_ID:
        raise FetchError(403, "chat not allowed")
    upload_id = str(body.get("upload_id") or "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", upload_id):
        raise FetchError(400, "bad upload_id")
    total = body.get("total")
    if not isinstance(total, int) or not 0 < total <= MAX_FETCH:
        raise FetchError(413, "file is over the 2000 MB cap")
    method = body.get("method") or "sendDocument"
    if method not in ("sendDocument", "sendVideo"):
        raise FetchError(400, "method not allowed for upload")
    _upload_prune()
    _spool_prune()
    existing = _upload_meta(upload_id)
    if existing and existing.get("total") == total \
            and str(existing.get("chat_id")) == OWNER_CHAT_ID:
        dp, _ = _upload_paths(upload_id)
        offset = os.path.getsize(dp) if os.path.isfile(dp) else 0
        return {"ok": True, "upload_id": upload_id, "offset": offset,
                "total": total, "state": existing.get("state"),
                "message_id": existing.get("message_id"),
                "sent_as": existing.get("sent_as"), "resumed": offset > 0}
    filename = _safe_filename(str(body.get("filename") or ""), "")
    meta = {"upload_id": upload_id, "chat_id": OWNER_CHAT_ID,
            "total": total, "filename": filename,
            "ctype": str(body.get("ctype")
                         or "application/octet-stream")[:100],
            "caption": str(body.get("caption") or "")[:1024],
            "method": method, "state": "uploading",
            "created_at": time.time(), "expires_at": None,
            "message_id": None, "sent_as": None}
    dp, _ = _upload_paths(upload_id)
    os.makedirs(os.path.dirname(dp), mode=0o700, exist_ok=True)
    with open(dp, "wb"):
        pass
    _upload_write_meta(meta)
    return {"ok": True, "upload_id": upload_id, "offset": 0,
            "total": total, "state": "uploading", "resumed": False}


def _upload_init(body):
    # Serialized per upload_id: two concurrent inits can no longer
    # both see "no existing upload" and truncate each other's file.
    with _upload_lock(str(body.get("upload_id") or "")):
        return _upload_init_inner(body)


def _upload_status(upload_id):
    meta = _upload_meta(upload_id)
    if not meta:
        raise FetchError(404, "unknown upload")
    dp, _ = _upload_paths(upload_id)
    offset = os.path.getsize(dp) if os.path.isfile(dp) else 0
    return {"ok": True, "upload_id": upload_id, "offset": offset,
            "total": meta.get("total"), "state": meta.get("state"),
            "message_id": meta.get("message_id"),
            "sent_as": meta.get("sent_as")}


def _upload_chunk_inner(upload_id, offset, data):
    meta = _upload_meta(upload_id)
    if not meta or meta.get("state") not in ("uploading", "complete",
                                             "failed"):
        raise FetchError(404, "unknown or finished upload")
    if len(data) > UPLOAD_CHUNK_MAX:
        raise FetchError(413, "chunk too large")
    dp, _ = _upload_paths(upload_id)
    current = os.path.getsize(dp) if os.path.isfile(dp) else 0
    if offset < current:
        # Retry of a chunk whose response was lost: already stored —
        # but only if the bytes really match what is on disk. A
        # different chunk at an old offset is corruption, not a
        # duplicate, and must not be silently acked.
        with open(dp, "rb") as fh:
            fh.seek(offset)
            stored = fh.read(len(data))
        if stored != data:
            raise FetchError(409, "chunk content mismatch at "
                                  f"offset {offset}")
        return {"ok": True, "upload_id": upload_id,
                "offset": current, "duplicate_chunk": True}
    if offset != current:
        raise FetchError(409, f"offset mismatch: server has {current}")
    if current + len(data) > meta["total"]:
        raise FetchError(413, "chunk exceeds declared total")
    with open(dp, "ab") as fh:
        fh.write(data)
    meta["state"] = "complete" if current + len(data) == meta["total"] \
        else "uploading"
    meta["expires_at"] = time.time() + SPOOL_RETENTION_SECONDS
    _upload_write_meta(meta)
    return {"ok": True, "upload_id": upload_id,
            "offset": current + len(data), "total": meta["total"]}


def _upload_chunk(upload_id, offset, data):
    # Serialized per upload_id: two chunks at the same offset can no
    # longer both pass the offset check and both append.
    with _upload_lock(upload_id):
        return _upload_chunk_inner(upload_id, offset, data)


def _upload_send(body):
    """Send a fully uploaded spool file to Telegram (queued, one at a
    time). Retrying this after a failure resends from spool — no
    re-upload, no re-download. Already-sent uploads return the same
    message_id (no duplicate)."""
    if not OWNER_CHAT_ID or str(body.get("chat_id") or "") \
            != OWNER_CHAT_ID:
        raise FetchError(403, "chat not allowed")
    upload_id = str(body.get("upload_id") or "")
    # Claim atomically under the per-upload lock. A concurrent send
    # of the same upload waits for the first one's outcome and then
    # returns the same message_id as a duplicate — it never sends
    # the file a second time.
    deadline = time.time() + LARGE_QUEUE_TIMEOUT
    while True:
        with _upload_lock(upload_id):
            meta = _upload_meta(upload_id)
            if not meta:
                raise FetchError(404, "unknown upload")
            if meta.get("state") == "sent" and meta.get("message_id"):
                return {"ok": True, "upload_id": upload_id,
                        "duplicate": True,
                        "message_id": meta["message_id"],
                        "sent_as": meta.get("sent_as"),
                        "bytes": meta["total"], "via_bot": "file"}
            if meta.get("state") == "unknown" \
                    and not body.get("resend"):
                raise FetchError(409, "previous send outcome "
                                      "unknown; not resending")
            if meta.get("state") != "sending":
                dp, _ = _upload_paths(upload_id)
                size = os.path.getsize(dp) if os.path.isfile(dp) else 0
                if size != meta["total"]:
                    raise FetchError(
                        409, f"upload incomplete: {size} of "
                        f"{meta['total']} bytes")
                meta.update(state="sending", updated_at=time.time())
                _upload_write_meta(meta)
                break
            stale = time.time() - (meta.get("updated_at") or 0) \
                > LARGE_QUEUE_TIMEOUT + 60
            if stale:
                meta.update(state="failed", updated_at=time.time())
                _upload_write_meta(meta)
                continue
        if time.time() > deadline:
            raise FetchError(409, "this upload send is already running")
        time.sleep(0.2)
    op_id = "upload:" + upload_id
    with _LargeSlot(op_id):
        # Preserve a cancel tapped before this send started.
        _progress_set(op_id, phase="sending", bytes=0,
                      total=meta["total"],
                      cancel_requested=bool(
                          (_progress_get(op_id) or {})
                          .get("cancel_requested")))
        if (_progress_get(op_id) or {}).get("cancel_requested"):
            meta.update(state="cancelled",
                        expires_at=time.time()
                        + SPOOL_RETENTION_SECONDS)
            _upload_write_meta(meta)
            raise FetchError(499, "cancelled")
        def chunks():
            with open(dp, "rb") as fh:
                yield from iter(lambda: fh.read(CHUNK), b"")
        try:
            result, sent, sent_as, reason = _send_media_stream(
                OWNER_CHAT_ID, meta.get("caption"), meta["filename"],
                meta.get("ctype"), meta["total"], chunks, op_id,
                "sending",
                want_video=(meta.get("method") == "sendVideo"
                            or _is_video(meta["filename"],
                                         meta.get("ctype"))))
        except BaseException:
            meta.update(state="failed",
                        expires_at=time.time()
                        + SPOOL_RETENTION_SECONDS)
            _upload_write_meta(meta)
            raise
    meta.update(state="sent", message_id=result.get("message_id"),
                sent_as=sent_as,
                expires_at=time.time() + SPOOL_RETENTION_SECONDS)
    _upload_write_meta(meta)
    _progress_set(op_id, phase="done", bytes=sent, total=sent)
    _upload_prune()
    return {"ok": True, "upload_id": upload_id,
            "message_id": result.get("message_id"),
            "sent_as": sent_as, "video_fallback_reason": reason,
            "bytes": sent, "via_bot": "file",
            "spool_retained_seconds": SPOOL_RETENTION_SECONDS}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # never log paths (token) or names
        pass

    def _json(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _auth(self):
        got = self.headers.get("Authorization", "")
        return bool(SECRET) and hmac.compare_digest(
            got, "Bearer " + SECRET)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "service": "file-gateway",
                                    "version": GATEWAY_VERSION,
                                    "fetch_send": True, "chunked_upload": True,
                                    "large_send_queue": 1, "video_send": True,
                                    "spool_retention_seconds": SPOOL_RETENTION_SECONDS,
                                    "local_api": bool(TOKEN)})
        if not self._auth():
            return self._json(401, {"ok": False, "description": "unauthorized"})
        pm = re.fullmatch(r"/fetch-progress/([A-Za-z0-9_.:-]{1,128})",
                          self.path)
        if pm:
            rec = _progress_get(pm.group(1))
            if rec is None:
                return self._json(404, {"ok": False,
                                        "description": "unknown operation"})
            rec.pop("result", None)
            return self._json(200, dict(rec, ok=True))
        um = re.fullmatch(r"/upload-status/([A-Za-z0-9_.:-]{1,128})",
                          self.path)
        if um:
            try:
                return self._json(200, _upload_status(um.group(1)))
            except FetchError as exc:
                return self._json(exc.code, {"ok": False,
                                             "description": exc.description})
        m = re.fullmatch(r"/file/([A-Za-z0-9_-]{1,256})", self.path)
        if not m:
            return self._json(404, {"ok": False, "description": "not found"})
        # getFile on the local server returns an absolute path; stream it
        # only if it stays inside the Bot API data dir, then delete it so
        # the disk never fills.
        conn = _local_conn()
        body = json.dumps({"file_id": m.group(1)}).encode()
        conn.request("POST", f"/bot{TOKEN}/getFile", body,
                     {"Content-Type": "application/json"})
        resp = conn.getresponse()
        meta = json.loads(resp.read().decode("utf-8", "replace"))
        conn.close()
        fpath = ((meta.get("result") or {}).get("file_path") or "")
        real = os.path.realpath(fpath)
        if not meta.get("ok") or not real.startswith(
                os.path.realpath(DATA_DIR) + os.sep) \
                or not os.path.isfile(real):
            return self._json(404, {"ok": False,
                                    "description": "file not found"})
        size = os.path.getsize(real)
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(size))
        self.end_headers()
        try:
            with open(real, "rb") as fh:
                while True:
                    chunk = fh.read(CHUNK)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        finally:
            try:
                os.unlink(real)  # delivered: delete from server disk
            except OSError:
                pass

    def do_POST(self):
        if not self._auth():
            return self._json(401, {"ok": False, "description": "unauthorized"})
        if self.path == "/fetch-cancel":
            length = int(self.headers.get("Content-Length") or 0)
            if length > 65536:
                return self._json(413, {"ok": False,
                                        "description": "too large"})
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                return self._json(400, {"ok": False,
                                        "description": "bad json"})
            op_id = str(body.get("operation_id") or "")
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}",
                                op_id):
                return self._json(400, {"ok": False,
                                        "description": "bad operation"})
            want = body.get("cancel_requested", True)
            _progress_set(op_id, cancel_requested=bool(want))
            return self._json(200, {"ok": True, "operation_id": op_id,
                                    "cancel_requested": bool(want)})
        if self.path in ("/fetch-send", "/fetch-probe"):
            length = int(self.headers.get("Content-Length") or 0)
            if length > 65536:
                return self._json(413, {"ok": False,
                                        "description": "too large"})
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                return self._json(400, {"ok": False,
                                        "description": "bad json"})
            try:
                return self._json(200, _fetch_probe(body) if self.path == "/fetch-probe" else _fetch_send(body))
            except FetchError as exc:
                return self._json(exc.code, {"ok": False,
                                             "description": exc.description})
        if self.path in ("/upload-init", "/upload-send"):
            length = int(self.headers.get("Content-Length") or 0)
            if length > 65536:
                return self._json(413, {"ok": False,
                                        "description": "too large"})
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                return self._json(400, {"ok": False,
                                        "description": "bad json"})
            try:
                fn = _upload_init if self.path == "/upload-init" \
                    else _upload_send
                return self._json(200, fn(body))
            except FetchError as exc:
                return self._json(exc.code, {"ok": False,
                                             "description": exc.description})
        if self.path == "/upload-chunk":
            length = int(self.headers.get("Content-Length") or 0)
            if length > UPLOAD_CHUNK_MAX:
                return self._json(413, {"ok": False,
                                        "description": "chunk too large"})
            upload_id = self.headers.get("X-Upload-Id", "")
            try:
                offset = int(self.headers.get("X-Offset", "-1"))
            except ValueError:
                offset = -1
            data = self.rfile.read(length) if length else b""
            try:
                return self._json(200, _upload_chunk(
                    upload_id, offset, data))
            except FetchError as exc:
                return self._json(exc.code, {"ok": False,
                                             "description": exc.description})
        m = re.fullmatch(r"/api/([A-Za-z]+)", self.path)
        if not m or m.group(1) not in ALLOWED_METHODS:
            return self._json(403, {"ok": False,
                                    "description": "method not allowed"})
        method = m.group(1)
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            return self._json(413, {"ok": False, "description": "too large"})
        ctype = self.headers.get("Content-Type", "application/json")
        # Owner-chat restriction (stage 6): JSON of any size class
        # and multipart alike. The skill always puts scalar fields
        # (chat_id first) before file parts, so the chat_id is in
        # the first 256 KiB; a mutating call whose chat_id cannot be
        # found there fails closed instead of bypassing the check.
        head = b""
        if OWNER_CHAT_ID and method in OWNER_CHAT_METHODS:
            if ctype.startswith("application/json"):
                if length > 4 * 1024 * 1024:
                    return self._json(413, {"ok": False,
                                            "description": "too large"})
                head = self.rfile.read(length)
                try:
                    chat_id = str(json.loads(head).get("chat_id", ""))
                except Exception:
                    chat_id = ""
                length = 0
            elif ctype.startswith("multipart/form-data"):
                head = self.rfile.read(min(length, 262144))
                length -= len(head)
                mchat = re.search(
                    rb'name="chat_id"\r\n\r\n([^\r\n]+)', head)
                chat_id = mchat.group(1).decode(
                    "utf-8", "replace").strip() if mchat else ""
            else:
                return self._json(403, {"ok": False, "description":
                                        "chat not allowed"})
            if chat_id != OWNER_CHAT_ID:
                return self._json(403, {"ok": False,
                                        "description": "chat not allowed"})
        # >50MB multipart sends join the one-at-a-time large queue.
        slot = _LargeSlot() if length > 50 * 1024 * 1024 else None
        if slot is not None:
            try:
                slot.__enter__()
            except FetchError as exc:
                return self._json(exc.code, {"ok": False,
                                             "description": exc.description})
        try:
            conn = _local_conn()
            conn.putrequest("POST", f"/bot{TOKEN}/{method}")
            conn.putheader("Content-Type", ctype)
            conn.putheader("Content-Length",
                           str(len(head) + length))
            conn.endheaders()
            if head:
                conn.send(head)
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(CHUNK, remaining))
                if not chunk:
                    break
                conn.send(chunk)
                remaining -= len(chunk)
            resp = conn.getresponse()
            data = resp.read()
            conn.close()
            self.send_response(resp.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        finally:
            if slot is not None:
                slot.__exit__()

if __name__ == "__main__":
    if not TOKEN or not SECRET:
        raise SystemExit("BOT_TOKEN and GATEWAY_SECRET are required")
    threading.Thread(target=_prune_loop, daemon=True,
                     name="spool-prune").start()
    _spool_prune()
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
