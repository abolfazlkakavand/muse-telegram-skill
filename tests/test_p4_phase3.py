"""Phase 3 of the v3.6.0 review-fix plan: skill relay-call security +
Notte lifecycle (rows 30, 25, 2, 31, 32, 33, 6, 41, 42)."""
import io
import json
import os
import sys
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from test_telegram import tg, msg
from test_watch import W

SECRET = "a-very-long-phase3-secret-123"


class _Handler(BaseHTTPRequestHandler):
    seen = []          # (method, path, authorization)
    mode = "ok"        # ok | redirect | drop-once | gone
    closed_sessions = set()
    redirect_to = None
    drops_left = 0

    def log_message(self, *a):
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        _Handler.seen.append(
            (self.command, self.path, self.headers.get("Authorization")))
        if _Handler.mode == "drop-once" and _Handler.drops_left:
            _Handler.drops_left -= 1
            self.connection.close()
            return
        if _Handler.mode == "redirect":
            self.send_response(302)
            self.send_header("Location", _Handler.redirect_to)
            self.end_headers()
            return
        if self.command == "POST" and self.path.endswith("/close"):
            _Handler.closed_sessions.add(self.path.split("/")[2])
        if self.command == "GET" and self.path.startswith("/sessions/") \
                and self.path.split("/")[2] in _Handler.closed_sessions:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "no such session"}')
            return
        if _Handler.mode == "gone" and self.path.startswith("/sessions/"):
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "no such session"}')
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok": true}')

    do_GET = _handle
    do_POST = _handle


class RelayServerCase(W):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever,
                         daemon=True).start()
        _Handler.seen.clear()
        _Handler.closed_sessions.clear()
        _Handler.mode = "ok"
        _Handler.drops_left = 0

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _add_relay(self, name="سرور", port=None):
        self.run_cli("server-browser", "relay-add", "--name", name,
                     "--url", f"http://127.0.0.1:{port or self.port}")
        with mock.patch("sys.stdin", io.StringIO(SECRET)):
            self.run_cli("server-browser", "set-secret", "--relay", name)


class TestRow30HostBoundary(RelayServerCase):
    def test_paths_that_escape_the_host_are_refused(self):
        self._add_relay()
        for path in ("8082/steal", "//evil.example/x",
                     "https://evil.example/x", "/\\evil", "health",
                     "/hea lth", ""):
            code, _, err = self.run_cli(
                "server-browser", "call", "--method", "GET",
                "--path", path)
            self.assertNotEqual(code, 0, path)
        # Nothing reached the relay, let alone another host.
        self.assertEqual(_Handler.seen, [])

    def test_redirect_is_refused_and_secret_not_carried(self):
        other = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=other.serve_forever, daemon=True).start()
        try:
            self._add_relay()
            _Handler.mode = "redirect"
            _Handler.redirect_to = (
                f"http://127.0.0.1:{other.server_address[1]}/steal")
            code, _, err = self.run_cli(
                "server-browser", "call", "--method", "GET",
                "--path", "/health")
            self.assertNotEqual(code, 0)
            # Only the first hop was hit; the redirect target never saw
            # a request (and never the Bearer secret).
            self.assertEqual([p for _, p, _ in _Handler.seen], ["/health"])
        finally:
            other.shutdown()
            other.server_close()


class TestRow25PostNotRetried(RelayServerCase):
    def test_dropped_post_runs_exactly_once(self):
        self._add_relay()
        _Handler.mode = "drop-once"
        _Handler.drops_left = 1
        code, _, _ = self.run_cli(
            "server-browser", "call", "--method", "POST",
            "--path", "/sessions", "--data", '{"url": "https://example.com"}')
        self.assertNotEqual(code, 0)
        posts = [1 for m, p, _ in _Handler.seen if m == "POST"]
        self.assertEqual(len(posts), 1)

    def test_dropped_get_is_retried_once(self):
        self._add_relay()
        _Handler.mode = "drop-once"
        _Handler.drops_left = 1
        code, res, _ = self.run_cli(
            "server-browser", "call", "--method", "GET",
            "--path", "/health")
        self.assertEqual(code, 0)
        gets = [1 for m, p, _ in _Handler.seen if m == "GET"]
        self.assertEqual(len(gets), 2)


class TestRow31PendingSecret(W):
    def test_pending_secret_is_picked_up_by_first_relay_add(self):
        with mock.patch("sys.stdin", io.StringIO(SECRET)):
            code, res, _ = self.run_cli("server-browser", "set-secret")
        self.assertEqual((code, res["secret_set"]), (0, True))
        code, res, _ = self.run_cli(
            "server-browser", "relay-add", "--name", "سرور",
            "--url", "https://browser.example.com:2053")
        self.assertEqual(code, 0)
        self.assertTrue(res["relays"][0]["secret_set"])
        # The pending copy is cleared, not duplicated.
        self.assertIsNone(tg.load_state()["server_browser"]["secret"])
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertTrue(res["secret_set"])

    def test_pending_secret_not_handed_to_a_second_relay(self):
        self.run_cli("server-browser", "relay-add", "--name", "یک",
                     "--url", "https://browser1.example.com")
        # A stale legacy secret in state must not leak to relay two.
        sb = dict(tg.load_state()["server_browser"], secret=SECRET)
        self.put_state(server_browser=sb)
        code, res, _ = self.run_cli(
            "server-browser", "relay-add", "--name", "دوم",
            "--url", "https://browser2.example.com")
        self.assertEqual(code, 0)
        by_name = {r["name"]: r for r in res["relays"]}
        self.assertFalse(by_name["دوم"]["secret_set"])


class TestRow32UrlCredentials(W):
    def test_relay_add_rejects_embedded_password(self):
        code, _, err = self.run_cli(
            "server-browser", "relay-add", "--name", "سرور",
            "--url", "https://user:pw123@browser.example.com:2053")
        self.assertEqual(code, 2)
        code, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual(res["relays"], [])

    def test_public_outputs_strip_stored_credentials(self):
        st = {"config": {"relays": [{
            "name": "سرور",
            "relay_url": "https://user:pw123@browser.example.com:2053",
            "secret": SECRET}]},
            "server_browser": tg._blank_server_browser()}
        pub = tg._public_relays(st)
        self.assertEqual(pub[0]["relay_url"],
                         "https://browser.example.com:2053")
        self.assertNotIn("pw123", json.dumps(pub))
        self.assertEqual(
            tg._strip_url_userinfo("https://u:p@h.example:1/x"),
            "https://h.example:1/x")


class TestRow33RelayRemoveClosesSession(RelayServerCase):
    def test_remove_closes_the_live_session_on_that_relay(self):
        self._add_relay()
        self.run_cli("server-browser", "set", "--session-id", "s-9",
                     "--token", "tok", "--relay", "سرور")
        code, res, _ = self.run_cli(
            "server-browser", "relay-remove", "--name", "سرور")
        self.assertEqual(code, 0)
        self.assertTrue(res["session_closed"])
        self.assertIn(("POST", "/sessions/s-9/close",
                       "Bearer " + SECRET), _Handler.seen)
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])

    def test_remove_without_session_reports_none(self):
        self._add_relay()
        code, res, _ = self.run_cli(
            "server-browser", "relay-remove", "--name", "سرور")
        self.assertEqual(code, 0)
        self.assertIsNone(res["session_closed"])
        self.assertEqual(_Handler.seen, [])


class TestRow6StatusHidesToken(W):
    def test_status_and_set_never_print_the_token(self):
        code, res, _ = self.run_cli(
            "server-browser", "set", "--session-id", "s-1",
            "--token", "webapp-token-xyz", "--url", "https://example.com")
        self.assertEqual(code, 0)
        self.assertNotIn("webapp-token-xyz", json.dumps(res))
        self.assertNotIn("token", res["server_browser"])
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertEqual(code, 0)
        self.assertNotIn("webapp-token-xyz", json.dumps(res))
        # The token itself stays in state for /openmebrowser.
        self.assertEqual(tg.load_state()["server_browser"]["token"],
                         "webapp-token-xyz")


class TestRow42OpenmebrowserLiveness(RelayServerCase):
    def setUp(self):
        super().setUp()
        self.pair()
        self._add_relay()
        self.run_cli("server-browser", "set", "--session-id", "s-1",
                     "--token", "tok", "--url", "https://example.com",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "server")

    def _tap(self):
        self.fake.updates.append(msg(10, 111, "/openmebrowser"))
        return self.watch()

    def _texts(self):
        return [s.get("text") or "" for s in self.fake.sent]

    def test_dead_session_gets_no_button_and_record_cleared(self):
        _Handler.mode = "gone"
        code, res, _ = self._tap()
        self.assertEqual(code, 0)
        self.assertTrue(any(m == "GET" and p == "/sessions/s-1"
                            for m, p, _ in _Handler.seen))
        self.assertFalse(any("/app/?s=s-1" in t for t in self._texts()))
        self.assertTrue(any("باز نیست" in t for t in self._texts()))
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])

    def test_live_session_still_opens(self):
        code, res, _ = self._tap()
        self.assertEqual(code, 0)
        self.assertTrue(any("/app/?s=s-1&t=tok" in t
                            for t in self._texts()))


class TestRow2NotteLiveCloseClearsRecord(RelayServerCase):
    def test_close_wakes_muse_and_keeps_records_until_verified(self):
        # Row 79 supersedes the row-2 behaviour: /closemebrowser on
        # a Notte-live session must not clear records or claim
        # closed — it wakes Muse to stop the cloud session via the
        # Notte API and verify. (The record-clearing then happens in
        # the agent flow, after verification.)
        self.pair()
        self._add_relay()
        self.run_cli("server-browser", "set", "--session-id", "s-1",
                     "--token", "tok", "--url", "https://example.com",
                     "--chat-id", "111")
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us",
                     "--viewer-url", "https://viewer.example.com/s/abc",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "live")
        self.fake.updates.append(msg(10, 111, "/closemebrowser"))
        code, res, _ = self.watch()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "messages")
        self.assertEqual(res["messages"][0]["owner_command"],
                         "closemebrowser_notte")
        st = tg.load_state()
        # Multi-browser: the legacy server-slot record migrated to
        # Notte's own slot; both records stay until Muse verifies.
        self.assertEqual(st["notte_live_browser"]["session_id"], "s-1")
        self.assertIsNone(st["server_browser"]["session_id"])
        self.assertEqual(st["notte_browser"]["session_id"], "n-1")
        texts = [s.get("text") or "" for s in self.fake.sent]
        self.assertTrue(any("دارم مرورگر Notte رو می‌بندم" in t
                            for t in texts))
        self.assertFalse(any("بسته شد" in t for t in texts))


class TestRow41NotteStatusFiltered(unittest.TestCase):
    def test_status_prints_only_the_viewer_fields(self):
        path = os.path.expanduser(
            "~/workspace/custom-connectors/custom.notte/bin/notte.py")
        if not os.path.exists(path):
            self.skipTest("notte.py helper not present")
        stub = types.ModuleType("dynamic_credentials")
        stub.add_surrogate_to_request = lambda *a, **k: None
        stub.read_json_response = lambda resp: {}
        full = {"session_id": "n-1", "status": "active",
                "viewer_url": "https://viewer.example.com/s/abc",
                "cdp_url": "wss://cdp.example/secret",
                "playwright_url": "wss://pw.example/secret",
                "web_bot_auth": "auth-secret"}
        with mock.patch.dict(sys.modules,
                             {"dynamic_credentials": stub}):
            import importlib.util
            spec = importlib.util.spec_from_file_location("notte_helper",
                                                          path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
        out = io.StringIO()
        with mock.patch.object(mod, "call", return_value=full), \
                mock.patch.object(sys, "argv",
                                  ["notte.py", "status", "n-1"]), \
                mock.patch("sys.stdout", out):
            mod.main()
        printed = out.getvalue()
        data = json.loads(printed)
        self.assertEqual(data, {"session_id": "n-1", "status": "active",
                                "viewer_url":
                                "https://viewer.example.com/s/abc"})
        for leaked in ("cdp_url", "playwright_url", "web_bot_auth",
                       "secret"):
            self.assertNotIn(leaked, printed)


if __name__ == "__main__":
    unittest.main()
