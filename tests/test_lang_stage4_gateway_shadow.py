"""Stage 4: Rust file-gateway shadow skeleton.

Static checks always run (allowlist/owner-set/version parity with the
Python gateway). Behavioural checks run when the binary is built
(CI builds it; locally it is skipped, same as the stage 3 probe).
The fake local Bot API is in-process; no live bot is ever polled and
no external network is touched.
"""
import ast
import http.client
import json
import os
import re
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GW_DIR = ROOT / "connectors/telegram/native/gateway"
PY_GW = ROOT / "connectors/telegram/bin/file-gateway.py"
RS_GW = GW_DIR / "src/main.rs"
CANDIDATES = [
    GW_DIR / "target/x86_64-unknown-linux-musl/release/file-gateway-shadow",
    GW_DIR / "target/release/file-gateway-shadow",
]
BIN = next((p for p in CANDIDATES if p.exists()), None)
SECRET = "stage4-shadow-secret-0123456789"
OWNER = 111


def _py_sets():
    tree = ast.parse(PY_GW.read_text(encoding="utf-8"))
    sets = {}
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        name = node.targets[0].id
        value = node.value
        if isinstance(value, ast.BinOp):  # SEND_METHODS | {...}
            value = value.right
        if isinstance(value, ast.Set):
            sets[name] = {elt.value for elt in value.elts
                          if isinstance(elt, ast.Constant)}
    send = {m for m in sets["ALLOWED_METHODS"] if m.startswith("send")}
    # OWNER_CHAT_METHODS = SEND_METHODS | {...} in the source.
    owner_extra = sets.get("OWNER_CHAT_METHODS", set())
    return sets["ALLOWED_METHODS"], send | owner_extra


class TestShadowParityStatic(unittest.TestCase):
    def test_allowlist_and_owner_sets_match_python(self):
        rs = RS_GW.read_text(encoding="utf-8")
        block = re.search(r"ALLOWED_METHODS: &\[&str\] = &\[(.*?)\];",
                          rs, re.S).group(1)
        rs_allowed = set(re.findall(r'"([A-Za-z]+)"', block))
        py_allowed, py_owner = _py_sets()
        self.assertEqual(rs_allowed, py_allowed)
        owner_block = re.search(
            r"fn owner_restricted.*?matches!\(\s*method,(.*?)\)\s*\)",
            rs, re.S).group(1)
        rs_owner = {m for m in rs_allowed if m.startswith("send")} | set(
            re.findall(r'"([A-Za-z]+)"', owner_block))
        self.assertEqual(rs_owner, py_owner)

    def test_version_fallback_matches(self):
        version = (ROOT / "connectors/telegram/VERSION").read_text(
            encoding="utf-8").strip()
        rs = RS_GW.read_text(encoding="utf-8")
        self.assertIn(f'GATEWAY_VERSION_FALLBACK: &str = "{version}"', rs)
        self.assertIn(f'GATEWAY_VERSION = "{version}"',
                      PY_GW.read_text(encoding="utf-8"))

    def test_shadow_safety_defaults(self):
        rs = RS_GW.read_text(encoding="utf-8")
        # Loopback-only bind and a default port distinct from live.
        self.assertIn("shadow gateway binds loopback only", rs)
        self.assertIn('unwrap_or(2055)', rs)
        # Stage 6: fetch is implemented, and the test-only hooks
        # that weaken SSRF are refused on the live port.
        self.assertIn("FETCH_TEST_* hooks are refused on the live port", rs)
        self.assertIn('("fetch_send", jbool(true))', rs)


class _FakeLocalBotApi(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        type(self).calls.append({
            "path": self.path, "body": body,
            "ctype": self.headers.get("Content-Type")})
        data = json.dumps({"ok": True,
                           "result": {"message_id": 42}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@unittest.skipUnless(BIN, "shadow gateway binary not built (CI builds it)")
class TestShadowBehaviour(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _FakeLocalBotApi.calls = []
        cls.local = ThreadingHTTPServer(("127.0.0.1", 0),
                                        _FakeLocalBotApi)
        threading.Thread(target=cls.local.serve_forever,
                         daemon=True).start()
        cls.port = _free_port()
        env = dict(os.environ, BOT_TOKEN="stage4-fake-token",
                   GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                   GATEWAY_PORT=str(cls.port),
                   FETCH_SPOOL_DIR=tempfile.mkdtemp(prefix="stage4-spool-"),
                   LOCAL_BOT_API="http://127.0.0.1:%d"
                   % cls.local.server_address[1])
        cls.proc = subprocess.Popen([str(BIN)], env=env,
                                    stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL)
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                status, _ = cls._request("GET", "/health", auth=False)
                if status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.1)
        raise RuntimeError("shadow gateway did not come up")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.local.shutdown()

    @classmethod
    def _request(cls, method, path, body=None, auth=True, headers=None,
                 raw=None):
        conn = http.client.HTTPConnection("127.0.0.1", cls.port,
                                          timeout=10)
        hdrs = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        if auth is True:
            hdrs["Authorization"] = "Bearer " + SECRET
        elif isinstance(auth, str):
            hdrs["Authorization"] = "Bearer " + auth
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        try:
            parsed = json.loads(payload)
        except ValueError:
            parsed = None
        return resp.status, parsed

    def setUp(self):
        _FakeLocalBotApi.calls = []

    def test_health_honest_shadow_capabilities(self):
        status, body = self._request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["service"], "file-gateway")
        self.assertTrue(body["shadow"])
        self.assertEqual(body["implementation"], "rust")
        # Fetch is implemented since stage 6; chunked upload since
        # stage 5. Both honestly report true.
        self.assertTrue(body["fetch_send"])
        self.assertTrue(body["chunked_upload"])
        self.assertNotIn(SECRET, json.dumps(body))

    def test_auth_and_unknown_paths(self):
        for auth in (False, "wrong"):
            status, body = self._request("GET", "/fetch-progress/x",
                                         auth=auth)
            self.assertEqual(status, 401)
            self.assertFalse(body["ok"])
        status, _ = self._request("GET", "/no-such-path")
        self.assertEqual(status, 404)
        # Progress endpoint exists since stage 5 (upload cancel);
        # an unknown operation is a plain 404 like Python.
        status, _ = self._request("GET", "/fetch-progress/x")
        self.assertEqual(status, 404)

    def test_allowlist_owner_and_proxy(self):
        status, body = self._request("POST", "/api/getMe", body={})
        self.assertEqual((status, body["ok"]), (200, True))
        status, _ = self._request("POST", "/api/setWebhook", body={})
        self.assertEqual(status, 403)
        status, _ = self._request("POST", "/api/sendMessage",
                                  body={"chat_id": 999, "text": "x"})
        self.assertEqual(status, 403)
        # Nested chat_id must not spoof the top-level owner check.
        status, _ = self._request(
            "POST", "/api/sendMessage",
            body={"chat_id": 999, "reply": {"chat_id": OWNER}})
        self.assertEqual(status, 403)
        status, body = self._request(
            "POST", "/api/sendMessage",
            body={"chat_id": OWNER, "text": "سلام"})
        self.assertEqual((status, body["result"]["message_id"]),
                         (200, 42))
        # Duplicate chat_id keys: last wins like json.loads, so an
        # owner-first/non-owner-second body must not slip through.
        status, _ = self._request(
            "POST", "/api/sendMessage",
            raw=b'{"chat_id": %d, "chat_id": 999, "text": "x"}' % OWNER,
            headers={"Content-Type": "application/json"})
        self.assertEqual(status, 403)
        sends = [c for c in _FakeLocalBotApi.calls
                 if c["path"].endswith("/sendMessage")]
        self.assertEqual(len(sends), 1)
        self.assertEqual(json.loads(sends[0]["body"])["text"], "سلام")

    def test_owner_multipart_and_fail_closed(self):
        boundary = "----stage4"
        def multipart(chat_id):
            return (
                f"--{boundary}\r\nContent-Disposition: form-data; "
                f'name="chat_id"\r\n\r\n{chat_id}\r\n'
                f"--{boundary}\r\nContent-Disposition: form-data; "
                'name="document"; filename="a.bin"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n"
                "hello\r\n"
                f"--{boundary}--\r\n").encode()
        ctype = {"Content-Type":
                 f"multipart/form-data; boundary={boundary}"}
        status, _ = self._request("POST", "/api/sendDocument",
                                  raw=multipart(999), headers=ctype)
        self.assertEqual(status, 403)
        status, body = self._request("POST", "/api/sendDocument",
                                     raw=multipart(OWNER),
                                     headers=ctype)
        self.assertEqual(status, 200)
        self.assertIn(b"hello", _FakeLocalBotApi.calls[-1]["body"])
        # Unknown content type on a mutating method fails closed.
        status, _ = self._request(
            "POST", "/api/sendMessage", raw=b"chat_id=111",
            headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 403)

    def test_fetch_validated_upload_validated_no_send(self):
        # Fetch exists since stage 6; an empty/invalid request is
        # refused (owner check) before anything can be fetched/sent.
        for path in ("/fetch-send", "/fetch-probe"):
            status, body = self._request("POST", path, body={})
            self.assertEqual(status, 403, path)
            self.assertFalse(body["ok"])
        status, _ = self._request("POST", "/upload-init", body={})
        self.assertEqual(status, 403)  # no owner chat_id
        status, _ = self._request("POST", "/upload-chunk", body={})
        self.assertEqual(status, 404)  # unknown upload
        status, _ = self._request("POST", "/upload-send", body={})
        self.assertEqual(status, 403)  # no owner chat_id
        self.assertEqual(_FakeLocalBotApi.calls, [])

    def test_large_body_refused(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port,
                                          timeout=10)
        conn.putrequest("POST", "/api/sendDocument")
        conn.putheader("Authorization", "Bearer " + SECRET)
        conn.putheader("Content-Type", "multipart/form-data; boundary=x")
        conn.putheader("Content-Length", str(2000 * 1000 * 1000 + 1024 * 1024 + 1))
        conn.endheaders()
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 413)
        self.assertEqual(_FakeLocalBotApi.calls, [])


if __name__ == "__main__":
    unittest.main()
