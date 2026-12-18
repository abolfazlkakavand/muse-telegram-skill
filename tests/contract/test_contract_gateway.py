"""Contract: file-gateway HTTP endpoints (SSRF/resume/cancel/dedupe).

The real gateway runs as a subprocess; the local Bot API behind it is a
fake HTTP server in this harness. No external network is touched: SSRF
cases use literal IPs / bad schemes that must be refused before connect.
"""
import hashlib
import http.client
import json
import os
import shlex
import socket
import subprocess
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from .harness import SKILL, VERSION_RE, assert_subset, fixture
except ImportError:
    from harness import SKILL, VERSION_RE, assert_subset, fixture

FX = fixture("gateway_cases.json")
SECRET = "contract-gateway-secret-0123456789"
OWNER = FX["owner_chat_id"]


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _FakeLocalBotApi(BaseHTTPRequestHandler):
    calls = []
    seq = [500]

    def log_message(self, *a):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        method = self.path.rsplit("/", 1)[-1]
        type(self).calls.append({"method": method, "body": body,
                                 "ctype": self.headers.get("Content-Type")})
        type(self).seq[0] += 1
        data = json.dumps({"ok": True, "result": {
            "message_id": type(self).seq[0]}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class GatewayBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import tempfile
        cls.tmp = tempfile.mkdtemp(prefix="contract-gw-")
        cls.spool = os.path.join(cls.tmp, "spool")
        os.makedirs(cls.spool)
        _FakeLocalBotApi.calls = []
        cls.local = ThreadingHTTPServer(("127.0.0.1", 0),
                                        _FakeLocalBotApi)
        threading.Thread(target=cls.local.serve_forever,
                         daemon=True).start()
        cls.port = _free_port()
        override = os.environ.get("CONTRACT_GATEWAY_CMD")
        cmd = shlex.split(override) if override else [
            sys.executable, os.path.join(SKILL, "bin", "file-gateway.py")]
        env = dict(os.environ, BOT_TOKEN="contract-fake-token",
                   GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                   GATEWAY_PORT=str(cls.port),
                   LOCAL_BOT_API="http://127.0.0.1:%d"
                   % cls.local.server_address[1],
                   FETCH_SPOOL_DIR=cls.spool,
                   BOT_API_DATA_DIR=os.path.join(cls.tmp, "data"))
        cls.proc = subprocess.Popen(cmd, env=env,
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
        raise RuntimeError("gateway did not come up")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.local.shutdown()
        import shutil
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def _request(cls, method, path, body=None, auth=True, headers=None,
                 raw=None):
        conn = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10)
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


class TestGatewayHealthAuth(GatewayBase):
    def test_health_schema_no_auth(self):
        status, body = self._request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        for key in FX["health_keys"]:
            self.assertIn(key, body)
        assert_subset(self, body, {"ok": True, "service": "file-gateway",
                                   "fetch_send": True,
                                   "chunked_upload": True,
                                   "spool_retention_seconds": 600})
        self.assertRegex(body["version"], VERSION_RE)
        self.assertNotIn(SECRET, json.dumps(body))

    def test_auth_required_and_error_shape(self):
        for auth in (False, "wrong-secret"):
            status, body = self._request(
                "GET", "/fetch-progress/nope", auth=auth)
            self.assertEqual(status, 401)
            assert_subset(self, body, {"ok": False})
            self.assertIn("description", body)
        status, body = self._request("GET", "/fetch-progress/nope")
        self.assertEqual(status, 404)
        status, body = self._request("GET", "/no-such-path")
        self.assertEqual(status, 404)

    def test_api_allowlist_and_owner_restriction(self):
        status, body = self._request("POST", "/api/getMe", body={})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        status, body = self._request("POST", "/api/setWebhook", body={})
        self.assertEqual(status, 403)
        assert_subset(self, body, {"ok": False})
        status, _ = self._request(
            "POST", "/api/sendMessage",
            body={"chat_id": 999, "text": "x"})
        self.assertEqual(status, 403)
        status, body = self._request(
            "POST", "/api/sendMessage",
            body={"chat_id": OWNER, "text": "x"})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])


class TestGatewayFetchGuard(GatewayBase):
    def test_ssrf_urls_refused_before_connect(self):
        for case in FX["ssrf_rejected_urls"]:
            with self.subTest(url=case["url"]):
                for path in ("/fetch-probe", "/fetch-send"):
                    status, body = self._request("POST", path, body={
                        "chat_id": OWNER, "url": case["url"],
                        "operation_id": "contract-ssrf"})
                    self.assertEqual(status, case["status"], path)
                    assert_subset(self, body, {"ok": False})
                    self.assertIn("description", body)
        self.assertEqual(_FakeLocalBotApi.calls, [])

    def test_fetch_owner_only_and_bad_json(self):
        status, _ = self._request("POST", "/fetch-probe", body={
            "chat_id": 999, "url": "https://93.184.216.34/f.bin"})
        self.assertEqual(status, 403)
        status, body = self._request("POST", "/fetch-send",
                                     raw=b"{not json",
                                     headers={"Content-Type":
                                              "application/json"})
        self.assertEqual(status, 400)
        assert_subset(self, body, {"ok": False})


class TestGatewayUploadResumeDedupeCancel(GatewayBase):
    def test_upload_resume_duplicate_chunk_and_send_dedupe(self):
        up = FX["upload"]
        uid, total = up["upload_id"], up["total"]
        status, body = self._request("POST", "/upload-init", body={
            "chat_id": OWNER, "upload_id": uid, "total": total,
            "filename": up["filename"]})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "offset": 0,
                                   "total": total, "resumed": False})
        chunk = up["chunks"][0].encode()
        status, body = self._request(
            "POST", "/upload-chunk", raw=chunk,
            headers={"X-Upload-Id": uid, "X-Offset": "0"})
        assert_subset(self, body, {"ok": True, "offset": len(chunk)})
        # Resume: re-init reports the server-side offset.
        status, body = self._request("POST", "/upload-init", body={
            "chat_id": OWNER, "upload_id": uid, "total": total,
            "filename": up["filename"]})
        assert_subset(self, body, {"ok": True, "offset": len(chunk),
                                   "resumed": True})
        status, body = self._request("GET", f"/upload-status/{uid}")
        assert_subset(self, body, {"ok": True, "offset": len(chunk),
                                   "state": "uploading"})
        # Duplicate chunk: acked only when the bytes match.
        status, body = self._request(
            "POST", "/upload-chunk", raw=chunk,
            headers={"X-Upload-Id": uid, "X-Offset": "0"})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "duplicate_chunk": True,
                                   "offset": len(chunk)})
        status, _ = self._request(
            "POST", "/upload-chunk", raw=b"XXXXX",
            headers={"X-Upload-Id": uid, "X-Offset": "0"})
        self.assertEqual(status, 409)
        # Gap offset refused.
        status, _ = self._request(
            "POST", "/upload-chunk", raw=b"zz",
            headers={"X-Upload-Id": uid, "X-Offset": "7"})
        self.assertEqual(status, 409)
        status, body = self._request(
            "POST", "/upload-chunk", raw=up["chunks"][1].encode(),
            headers={"X-Upload-Id": uid, "X-Offset": str(len(chunk))})
        assert_subset(self, body, {"ok": True, "offset": total})
        status, body = self._request("POST", "/upload-send", body={
            "chat_id": OWNER, "upload_id": uid})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "bytes": total,
                                   "via_bot": "file"})
        message_id = body["message_id"]
        sends = [c for c in _FakeLocalBotApi.calls
                 if c["method"] == "sendDocument"]
        self.assertEqual(len(sends), 1)
        self.assertIn(b"0123456789", sends[0]["body"])
        # Dedupe: same upload sent again returns the same message.
        status, body = self._request("POST", "/upload-send", body={
            "chat_id": OWNER, "upload_id": uid})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "duplicate": True,
                                   "message_id": message_id})
        sends = [c for c in _FakeLocalBotApi.calls
                 if c["method"] == "sendDocument"]
        self.assertEqual(len(sends), 1)

    def test_upload_validation(self):
        status, _ = self._request("POST", "/upload-init", body={
            "chat_id": 999, "upload_id": "x1", "total": 1})
        self.assertEqual(status, 403)
        status, _ = self._request("POST", "/upload-init", body={
            "chat_id": OWNER, "upload_id": "../bad", "total": 1})
        self.assertEqual(status, 400)
        status, _ = self._request("POST", "/upload-init", body={
            "chat_id": OWNER, "upload_id": "x2",
            "total": 2000 * 1000 * 1000 + 1})
        self.assertEqual(status, 413)
        status, _ = self._request("GET", "/upload-status/unknown-id")
        self.assertEqual(status, 404)

    def test_cancel_before_upload_send(self):
        uid = "contract-up-cancel"
        self._request("POST", "/upload-init", body={
            "chat_id": OWNER, "upload_id": uid, "total": 4,
            "filename": "c.bin"})
        self._request("POST", "/upload-chunk", raw=b"abcd",
                      headers={"X-Upload-Id": uid, "X-Offset": "0"})
        status, body = self._request("POST", "/fetch-cancel", body={
            "operation_id": "upload:" + uid})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "cancel_requested": True})
        status, body = self._request(
            "GET", "/fetch-progress/upload:" + uid)
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "cancel_requested": True})
        status, body = self._request("POST", "/upload-send", body={
            "chat_id": OWNER, "upload_id": uid})
        self.assertEqual(status, 499)
        status, body = self._request("GET", f"/upload-status/{uid}")
        assert_subset(self, body, {"ok": True, "state": "cancelled"})
        self.assertEqual([c for c in _FakeLocalBotApi.calls
                          if c["method"] == "sendDocument"], [])
        status, _ = self._request("POST", "/fetch-cancel", body={
            "operation_id": "../bad"})
        self.assertEqual(status, 400)


class TestGatewayFetchDedupeSplitSchema(GatewayBase):
    def test_sent_spool_dedupe_and_split_result_schema(self):
        # Seed a retained "sent" spool entry (the durable spool format is
        # part of the gateway contract: it survives gateway restarts).
        # A split send's result schema (parts/message_ids) is pinned
        # here; producing real >2GB parts is not feasible black-box.
        url = "https://93.184.216.34/big.bin"
        now = time.time()
        meta = {"operation_id": "contract-seed", "chat_id": str(OWNER),
                "url_sha256": hashlib.sha256(url.encode()).hexdigest(),
                "state": "sent", "created_at": now, "finished_at": now,
                "expires_at": now + 600, "bytes": 10, "total": 10,
                "filename": "big.bin",
                "ctype": "application/octet-stream", "caption": "c",
                "etag": None, "last_modified": None, "message_id": 72,
                "message_ids": [71, 72], "parts": 2,
                "sent_as": "document"}
        with open(os.path.join(self.spool, "contract-seed.bin"),
                  "wb") as fh:
            fh.write(b"0123456789")
        with open(os.path.join(self.spool, "contract-seed.json"),
                  "w", encoding="utf-8") as fh:
            json.dump(meta, fh)
        status, body = self._request("POST", "/fetch-send", body={
            "chat_id": OWNER, "url": url, "caption": "c",
            "operation_id": "contract-other-op", "split": True})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "duplicate": True,
                                   "from_spool": True, "parts": 2,
                                   "message_ids": [71, 72],
                                   "message_id": 72, "bytes": 10,
                                   "via_bot": "file"})
        self.assertEqual(_FakeLocalBotApi.calls, [])
        # New caption = legitimate new send, from spool, no re-download.
        status, body = self._request("POST", "/fetch-send", body={
            "chat_id": OWNER, "url": url, "caption": "new",
            "operation_id": "contract-new-caption"})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "from_spool": True,
                                   "bytes": 10})
        self.assertFalse(body.get("duplicate"))
        sends = [c for c in _FakeLocalBotApi.calls
                 if c["method"] == "sendDocument"]
        self.assertEqual(len(sends), 1)
        self.assertIn(b"0123456789", sends[0]["body"])


if __name__ == "__main__":
    unittest.main()
