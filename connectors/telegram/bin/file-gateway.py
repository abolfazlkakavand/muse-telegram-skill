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
import hmac
import http.client
import json
import os
import re
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("BOT_TOKEN", "")
SECRET = os.environ.get("GATEWAY_SECRET", "")
LOCAL = os.environ.get("LOCAL_BOT_API", "http://127.0.0.1:8081")
OWNER_CHAT_ID = os.environ.get("OWNER_CHAT_ID", "")
PORT = int(os.environ.get("GATEWAY_PORT", "2054"))  # behind nginx TLS :2053
DATA_DIR = os.environ.get("BOT_API_DATA_DIR", "/var/lib/telegram-bot-api")
MAX_BODY = 2000 * 1000 * 1000 + 1024 * 1024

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
    return http.client.HTTPConnection(p.hostname, p.port or 80, timeout=3600)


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
                                    "local_api": bool(TOKEN)})
        if not self._auth():
            return self._json(401, {"ok": False, "description": "unauthorized"})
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
                    chunk = fh.read(1024 * 1024)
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
            chunk = self.rfile.read(min(1024 * 1024, remaining))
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
