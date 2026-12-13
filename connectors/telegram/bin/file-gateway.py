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
GATEWAY_VERSION = "3.9.11"
# fetch-send progress by operation id (idempotency + status polling)
_PROGRESS = {}
_PROGRESS_LOCK = threading.Lock()
_PROGRESS_TTL = 3600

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
    "editMessageReplyMarkup", "leaveChat",
}
SEND_METHODS = {m for m in ALLOWED_METHODS if m.startswith("send")}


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


def _spool_prune(protect_op=None, now=None):
    """Delete expired spool files; over the 10 GB cap, warn the
    owner and prune the oldest FINISHED files. In-progress files
    (downloading/sending/fetching) and `protect_op` are never
    touched — a send is never cancelled by pruning."""
    now = time.time() if now is None else now
    metas = _spool_read_all()
    kept = []
    for meta in metas:
        expires = meta.get("expires_at")
        if meta.get("state") in ("sent", "partial", "cancelled",
                                 "complete") \
                and isinstance(expires, (int, float)) \
                and now >= expires \
                and meta["operation_id"] != protect_op:
            _spool_delete(meta)      # verified gone from the server
        else:
            kept.append(meta)
    def size_of(meta):
        data_path, _ = _spool_paths(meta["operation_id"])
        try:
            return os.path.getsize(data_path)
        except OSError:
            return 0
    total = sum(size_of(m) for m in kept)
    if total > SPOOL_CAP_BYTES:
        _spool_warn_owner(total)
        finished = sorted(
            (m for m in kept
             if m.get("state") in ("sent", "partial", "cancelled",
                                   "complete")
             and m["operation_id"] != protect_op),
            key=lambda m: m.get("finished_at") or m.get("created_at")
            or 0)
        for meta in finished:
            if total <= SPOOL_CAP_BYTES:
                break
            total -= size_of(meta)
            _spool_delete(meta)
    return total


def _spool_find(url_sha, chat_id, now=None):
    """Reusable spool entry for the same URL+chat inside retention."""
    now = time.time() if now is None else now
    best = None
    for meta in _spool_read_all():
        if meta.get("url_sha256") != url_sha \
                or str(meta.get("chat_id")) != str(chat_id):
            continue
        if meta.get("state") not in ("sent", "complete", "partial",
                                     "cancelled"):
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


def _open_fetch(url, redirects=5, range_from=None):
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
        if resp.status not in (200, 206):
            resp.read(65536)
            conn.close()
            raise FetchError(502, f"download failed: HTTP {resp.status}")
        return resp, conn, url
    raise FetchError(502, "too many redirects")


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
                          chunks, op_id, phase):
    """Multipart sendDocument to the local Bot API, streaming chunks
    straight through (1 MiB), counting bytes for progress and the
    size cap. `total` is the exact file size (multipart needs it)."""
    boundary = "----muse-" + uuid.uuid4().hex
    head = (f"--{boundary}\r\nContent-Disposition: form-data; "
            f'name="chat_id"\r\n\r\n{chat_id}\r\n').encode()
    if caption:
        head += (f"--{boundary}\r\nContent-Disposition: form-data; "
                 f'name="caption"\r\n\r\n{caption}\r\n').encode()
    head += (f"--{boundary}\r\nContent-Disposition: form-data; "
             f'name="document"; filename="{filename}"\r\n'
             f"Content-Type: {ctype}\r\n\r\n").encode()
    tail = f"\r\n--{boundary}--\r\n".encode()
    conn = _local_conn()
    conn.putrequest("POST", f"/bot{TOKEN}/sendDocument")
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
        raise FetchError(502, "telegram error: " + str(
            result.get("description") or "send failed")[:200])
    return result.get("result") or {}, sent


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


def _fetch_send(body):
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
    existing = _progress_get(op_id)
    if existing and existing.get("phase") == "done" \
            and not body.get("resend"):
        return dict(existing["result"], duplicate=True,
                    operation_id=op_id)
    if existing and existing.get("phase") in ("downloading",
                                              "sending", "fetching"):
        raise FetchError(409, "this fetch is already running")
    _spool_prune(protect_op=op_id)
    url_sha = hashlib.sha256(url.encode()).hexdigest()
    now = time.time()
    meta = {"operation_id": op_id, "chat_id": chat_id,
            "url_sha256": url_sha, "state": "downloading",
            "created_at": now, "finished_at": None,
            "expires_at": None, "bytes": 0, "total": None,
            "filename": None, "ctype": "application/octet-stream"}
    spool_path, _ = _spool_paths(op_id)
    os.makedirs(SPOOL_DIR, mode=0o700, exist_ok=True)
    reusable = None if body.get("force_refetch") else \
        _spool_find(url_sha, chat_id)
    try:
        if reusable and reusable.get("state") in ("sent", "complete"):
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
                          cancel_requested=False)
            with open(src_path, "rb") as fh:
                result, sent = _send_document_stream(
                    chat_id, caption, meta["filename"], meta["ctype"],
                    total, iter(lambda: fh.read(CHUNK), b""), op_id,
                    "sending")
            if reusable["operation_id"] != op_id:
                # Keep one retained copy (the original), extend it.
                reusable["expires_at"] = time.time() \
                    + SPOOL_RETENTION_SECONDS
                reusable["finished_at"] = time.time()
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
            resp, conn, final_url = _open_fetch(
                url, range_from=resume_from or None)
            try:
                if resume_from and resp.status == 206:
                    total = reusable["total"]
                    mode = "ab"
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
                            total=total, bytes=resume_from)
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
                                  cancel_requested=False)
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
                    try:
                        result, sent = _send_document_stream(
                            chat_id, caption, filename, ctype, total,
                            tee(), op_id, "fetching")
                    except BaseException:
                        meta["bytes"] = got[0]
                        raise
                else:
                    # Unknown size: spool first (one network
                    # transfer), then stream spool -> Telegram.
                    got = 0
                    last_report = 0.0
                    _progress_set(op_id, phase="downloading", bytes=0,
                                  total=None, cancel_requested=False)
                    with open(spool_path, "wb") as fh:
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
                    meta.update(bytes=got, total=got, state="sending")
                    _spool_write_meta(op_id, meta)
                    _progress_set(op_id, phase="sending", bytes=0,
                                  total=got)
                    if split and got > MAX_FETCH:
                        # Send <2GB parts sequentially; owner rejoins
                        # them in order (cat / copy /b instructions in
                        # each caption).
                        nparts = (got + PART_SIZE - 1) // PART_SIZE
                        message_ids = []
                        with open(spool_path, "rb") as fh:
                            for i in range(nparts):
                                plen = min(PART_SIZE, got - i * PART_SIZE)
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
                                pres, _ = _send_document_stream(
                                    chat_id, pcap[:1024],
                                    f"{filename}.part{i+1:03d}", ctype,
                                    plen, part_chunks(), op_id, "sending")
                                message_ids.append(pres.get("message_id"))
                        result = {"message_id": message_ids[-1] if message_ids else None,
                                  "message_ids": message_ids, "parts": nparts}
                        sent = got
                    else:
                        with open(spool_path, "rb") as fh:
                            result, sent = _send_document_stream(
                                chat_id, caption, filename, ctype, got,
                                iter(lambda: fh.read(CHUNK), b""), op_id,
                                "sending")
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
        meta.update(state="sent", bytes=sent, total=sent,
                    finished_at=time.time(),
                    expires_at=time.time() + SPOOL_RETENTION_SECONDS)
        _spool_write_meta(op_id, meta)
    out = {"ok": True, "message_id": result.get("message_id"),
           "message_ids": result.get("message_ids"),
           "parts": result.get("parts"),
           "bytes": sent, "filename": filename, "via_bot": "file",
           "operation_id": op_id, "from_spool": from_spool,
           "spool_retained_seconds": SPOOL_RETENTION_SECONDS}
    _progress_set(op_id, phase="done", bytes=sent, total=sent,
                  result=out)
    _spool_prune(protect_op=op_id)
    return out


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
                                    "fetch_send": True, "spool_retention_seconds": SPOOL_RETENTION_SECONDS,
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
            _progress_set(op_id, cancel_requested=True)
            return self._json(200, {"ok": True, "operation_id": op_id,
                                    "cancel_requested": True})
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
        m = re.fullmatch(r"/api/([A-Za-z]+)", self.path)
        if not m or m.group(1) not in ALLOWED_METHODS:
            return self._json(403, {"ok": False,
                                    "description": "method not allowed"})
        method = m.group(1)
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            return self._json(413, {"ok": False, "description": "too large"})
        ctype = self.headers.get("Content-Type", "application/json")
        # Owner-chat restriction for JSON sends (multipart chat_id is
        # checked by the skill; gateway secret holders are trusted here).
        head = b""
        if OWNER_CHAT_ID and method in SEND_METHODS \
                and ctype.startswith("application/json") and length <= 65536:
            head = self.rfile.read(length)
            try:
                chat_id = str(json.loads(head).get("chat_id", ""))
            except Exception:
                chat_id = ""
            if chat_id != OWNER_CHAT_ID:
                return self._json(403, {"ok": False,
                                        "description": "chat not allowed"})
            length = 0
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


if __name__ == "__main__":
    if not TOKEN or not SECRET:
        raise SystemExit("BOT_TOKEN and GATEWAY_SECRET are required")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
