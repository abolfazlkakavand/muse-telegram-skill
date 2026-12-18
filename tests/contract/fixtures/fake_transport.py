"""Fake Telegram Bot API transport for the contract harness.

This is the ONE implementation-specific seam in the contract suite: it is
installed as ``sitecustomize.py`` on PYTHONPATH for the Python CLI so the
real CLI subprocess talks to a scripted fake instead of api.telegram.org.
It never touches the network and it arms the CLI's own isolated-state
guard marker (MUSE_TELEGRAM_FAKE_TRANSPORT=1), exactly like the existing
subprocess tests. A future implementation in another language replaces
this adapter (e.g. with a local fake Bot API server) and keeps the JSON
fixtures unchanged.

Scenario (JSON file named by CONTRACT_FAKE_SCENARIO):
  {"updates": [...],                      # getUpdates source, offset-filtered
   "fail": {"sendMessage": [[400, {...}]]},  # queued HTTP failures
   "delay": {"getMe": 0.5},               # seconds, before answering
   "results": {"getMe": {...}}}           # per-method result overrides

Every call is appended as one JSON line to CONTRACT_FAKE_LOG:
  {"method": ..., "body": {...}, "state_offset": <offset in state.json
   at call time, or null>}
state_offset lets a test prove ordering against durable state (typing is
fired before the inbox offset advances).
"""
import io
import json
import os
import re
import time
import urllib.error
import urllib.request

os.environ["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"

# Stage 9 differential watch tests: poll-error backoff (10s conflict,
# 3600s fatal) must not make the suite sleep for real. Only when the
# test explicitly asks, cap sleeps in this fake-transport subprocess;
# timing semantics under test come from timestamps, not sleep length.
if os.environ.get("CONTRACT_FAKE_FAST_SLEEP") == "1":
    _real_sleep = time.sleep
    time.sleep = lambda s: _real_sleep(min(float(s), 0.01))

_SCENARIO_PATH = os.environ.get("CONTRACT_FAKE_SCENARIO", "")
_LOG_PATH = os.environ.get("CONTRACT_FAKE_LOG", "")
try:
    with open(_SCENARIO_PATH, encoding="utf-8") as _fh:
        _SCENARIO = json.load(_fh)
except Exception:
    _SCENARIO = {}
_FAIL = {k: list(v) for k, v in (_SCENARIO.get("fail") or {}).items()}
_SEQ = [0]

# Queued failures and the sendMessage id sequence persist across
# CLI invocations of one scenario (a real Bot API does not reset
# between commands): consumption is recorded beside the call log,
# keyed by the scenario file's identity so a rewritten scenario
# starts fresh. Stage 8 differential tests run multi-command
# sequences against this fake and a persistent fake server.
_STATE_PATH = (_LOG_PATH + ".state.json") if _LOG_PATH else ""


def _scenario_fingerprint():
    try:
        st = os.stat(_SCENARIO_PATH)
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return ""


def _load_persisted():
    if not _STATE_PATH:
        return
    try:
        with open(_STATE_PATH, encoding="utf-8") as fh:
            saved = json.load(fh)
    except Exception:
        return
    if saved.get("fingerprint") != _scenario_fingerprint():
        return
    for method, queue in (saved.get("fail") or {}).items():
        _FAIL[method] = list(queue)
    _SEQ[0] = int(saved.get("seq") or 0)


def _save_persisted():
    if not _STATE_PATH:
        return
    try:
        tmp = _STATE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"fingerprint": _scenario_fingerprint(),
                       "fail": _FAIL, "seq": _SEQ[0]}, fh)
        os.replace(tmp, _STATE_PATH)
    except OSError:
        pass


_load_persisted()


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _state_offset():
    home = os.environ.get("TELEGRAM_SKILL_HOME") or ""
    try:
        with open(os.path.join(home, "state.json"), encoding="utf-8") as fh:
            return json.load(fh).get("offset")
    except Exception:
        return None


def _log(method, body):
    if not _LOG_PATH:
        return
    line = json.dumps({"method": method, "body": body,
                       "state_offset": _state_offset()},
                      ensure_ascii=False) + "\n"
    fd = os.open(_LOG_PATH, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, line.encode("utf-8"))
    finally:
        os.close(fd)


def _result(method, body):
    overrides = _SCENARIO.get("results") or {}
    if method in overrides:
        return overrides[method]
    if method == "getMe":
        return {"id": 1, "username": "mybot", "first_name": "My Bot"}
    if method == "getUpdates":
        offset = body.get("offset") or 0
        return [u for u in (_SCENARIO.get("updates") or [])
                if int(u.get("update_id", 0)) >= offset]
    if method == "sendMessage":
        _SEQ[0] += 1
        _save_persisted()
        return {"message_id": 1000 + _SEQ[0],
                "chat": {"id": body.get("chat_id")}}
    if method == "getWebhookInfo":
        return {"url": "", "pending_update_count": 0}
    if method == "getFile":
        return {"file_path": "photos/file_1.jpg"}
    return True


def _fake_open(self, req, timeout=None):
    url = req.full_url
    m = re.fullmatch(r"https://api\.telegram\.org/(file/)?bot[^/]+/(.*)", url)
    if not m:
        raise urllib.error.URLError("contract fake: unexpected URL " + url)
    if m.group(1):
        return _Resp(b"FAKEFILE")
    method = m.group(2)
    raw = req.data or b""
    try:
        body = json.loads(raw) if raw.startswith(b"{") else {}
    except ValueError:
        body = {}
    _log(method, body)
    delay = (_SCENARIO.get("delay") or {}).get(method)
    if delay:
        time.sleep(float(delay))
    queue = _FAIL.get(method)
    if queue:
        code, payload = queue.pop(0)
        _save_persisted()
        raise urllib.error.HTTPError(
            url, code, "contract fake failure", {},
            io.BytesIO(json.dumps(payload).encode()))
    return _Resp(json.dumps({"ok": True,
                             "result": _result(method, body)}).encode())


urllib.request.OpenerDirector.open = _fake_open
