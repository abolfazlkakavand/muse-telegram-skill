"""Contract: browser relay HTTP schema (health/auth/panel/downloads).

Runs the real relay subprocess with no Chrome. Skips (does not fail)
when node or the relay's ws dependency is unavailable — CI runs the
Python suite before `npm ci`, and the relay's own node suite covers it
there; locally after npm ci this pins the schema black-box.
"""
import http.client
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest

try:
    from .harness import SKILL, VERSION_RE, assert_subset, fixture
except ImportError:
    from harness import SKILL, VERSION_RE, assert_subset, fixture

FX = fixture("relay_schema.json")
RELAY = os.path.join(SKILL, "server-relay")
SECRET = "contract-relay-secret-0123456789"


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class TestRelaySchema(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        node = shutil.which("node")
        if not node:
            raise unittest.SkipTest("node not available")
        if not os.path.isdir(os.path.join(RELAY, "node_modules", "ws")):
            raise unittest.SkipTest(
                "relay dependencies not installed (npm ci); "
                "relay node suite covers schema in CI")
        cls.tmp = tempfile.mkdtemp(prefix="contract-relay-")
        cls.port = _free_port()
        env = dict(os.environ, RELAY_HOST="127.0.0.1",
                   RELAY_PORT=str(cls.port), RELAY_SECRET=SECRET,
                   CHROME_BIN="definitely-not-a-real-browser",
                   CHROME_PROFILE=os.path.join(cls.tmp, "profile"))
        override = os.environ.get("CONTRACT_RELAY_CMD")
        cmd = override.split() if override else [node, "server.js"]
        cls.proc = subprocess.Popen(cmd, cwd=RELAY, env=env,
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
        cls.proc.terminate()
        raise RuntimeError("relay did not come up")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def _request(cls, method, path, body=None, auth=True):
        conn = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10)
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if auth is True:
            headers["Authorization"] = "Bearer " + SECRET
        elif isinstance(auth, str):
            headers["Authorization"] = "Bearer " + auth
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        try:
            return resp.status, json.loads(payload)
        except ValueError:
            return resp.status, None

    def test_health_schema(self):
        status, body = self._request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        for key in FX["health_keys"]:
            self.assertIn(key, body)
        for key in FX["health_absent_keys"]:
            self.assertNotIn(key, body)
        assert_subset(self, body, {"ok": True, "chrome": False,
                                   "chrome_mode": "unknown"})
        self.assertRegex(body["version"], VERSION_RE)
        self.assertIsInstance(body["uptime_seconds"], int)
        self.assertNotIn(SECRET, json.dumps(body))

    def test_fixture_cases(self):
        for case in FX["cases"]:
            with self.subTest(case=case["name"]):
                status, body = self._request(
                    case["method"], case["path"], body=case.get("json"),
                    auth=case.get("auth", True))
                if "status" in case:
                    self.assertEqual(status, case["status"], body)
                else:
                    self.assertIn(status, case["status_in"], body)
                if "body_subset" in case:
                    assert_subset(self, body, case["body_subset"])
                for key in case.get("body_keys", []):
                    self.assertIn(key, body)

    def test_session_create_chrome_unavailable_schema(self):
        status, body = self._request("POST", "/sessions", body={
            "url": "http://93.184.216.34/"})
        self.assertEqual(status, 503)
        assert_subset(self, body, {"error": "chrome_unavailable"})

    def test_session_create_bad_cdp_url_type(self):
        status, body = self._request("POST", "/sessions", body={
            "cdp_url": 123})
        self.assertEqual(status, 400)
        self.assertIn("error", body)

    def test_panel_snapshot_push_schema(self):
        status, body = self._request("POST", "/panel/snapshot", body={
            "owner_id": 111, "snapshot": {"version": "x"}})
        self.assertEqual(status, 200)
        assert_subset(self, body, {"ok": True, "panel": True})
        self.assertRegex(body["version"], VERSION_RE)
        status, body = self._request("POST", "/panel/snapshot", body={
            "snapshot": {}})
        self.assertEqual(status, 400)
        self.assertIn("error", body)


if __name__ == "__main__":
    unittest.main()
