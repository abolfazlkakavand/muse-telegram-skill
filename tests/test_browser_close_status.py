"""Rows 79+83 (owner live screenshots 2026-12-12): /closemebrowser
must not claim a Notte session closed while it still runs, and
browser "open" state has ONE source of truth — the relay (server)
or a Notte API check — never the local record alone. /browser
claimed «مرورگر سرور الان بازه و زنده‌ست» from a stale record
while /openmebrowser checked the relay and said «باز نیست»."""
import io
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from test_telegram import tg, msg, skill_docs_text
from test_watch import W

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
    if parts[-1:] == ("SKILL.md",):
        return skill_docs_text()
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


class _Relay(BaseHTTPRequestHandler):
    """A relay whose sessions really die on close (GET then 404s),
    unless `close_lies` is set — then GET keeps answering 200, the
    verification-failure case."""
    sessions = {}
    close_lies = False
    seen = []

    def log_message(self, *a):
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        _Relay.seen.append((self.command, self.path))
        parts = [p for p in self.path.split("/") if p]
        if self.command == "POST" and len(parts) == 3 \
                and parts[2] == "close":
            if not _Relay.close_lies:
                _Relay.sessions.pop(parts[1], None)
            return self._json(200, {"ok": True})
        if self.command == "GET" and len(parts) == 2:
            sess = _Relay.sessions.get(parts[1])
            if sess is None:
                return self._json(404, {"error": "session_not_found"})
            return self._json(200, sess)
        return self._json(200, {"ok": True})

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = _handle
    do_POST = _handle


class RelayCase(W):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Relay)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        _Relay.sessions = {}
        _Relay.close_lies = False
        _Relay.seen = []
        self.pair()
        self.run_cli("config", "set", "relay_url",
                     f"http://127.0.0.1:{self.port}")
        with mock.patch("sys.stdin",
                        io.StringIO("a-very-long-test-secret-123")):
            self.run_cli("server-browser", "set-secret")

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _record(self, sid="s-1"):
        self.run_cli("server-browser", "set", "--session-id", sid,
                     "--token", "tok", "--url", "https://example.com",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "server")

    def _texts(self):
        return [s.get("text") or "" for s in self.fake.sent]


class TestStatusSingleSourceOfTruth(RelayCase):
    def test_alive_session_is_open_live_verified(self):
        _Relay.sessions["s-1"] = {
            "session_id": "s-1", "url": "https://www.google.com/",
            "title": "Google", "control": "muse",
            "viewport_width": 1280, "viewport_height": 900}
        self._record()
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertEqual(code, 0)
        self.assertEqual((res["open"], res["live"], res["verified"],
                          res["stale_cleared"]),
                         (True, True, True, False))
        self.assertEqual(res["viewport"],
                         {"width": 1280, "height": 900})
        # The record is refreshed from the relay, not left stale.
        self.assertEqual(res["server_browser"]["url"],
                         "https://www.google.com/")
        self.assertEqual(res["server_browser"]["title"], "Google")

    def test_dead_record_is_cleared_and_not_open(self):
        # The owner's contradiction: record exists, relay says 404.
        # Status must clear it and say NOT open — the same answer
        # /openmebrowser gives.
        self._record()
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertEqual(code, 0)
        self.assertEqual((res["open"], res["live"], res["verified"],
                          res["stale_cleared"], res["recorded"]),
                         (False, False, True, True, False))
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])
        self.assertIsNone(tg.load_state()["active_browser"]["kind"])

    def test_unreachable_relay_is_unverified_never_open(self):
        self._record()
        self.server.shutdown()
        self.server.server_close()
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertEqual(code, 0)
        self.assertEqual((res["open"], res["recorded"], res["live"],
                          res["verified"]),
                         (False, True, None, False))
        # The record survives: unreachable is not proof of death.
        self.assertEqual(tg.load_state()["server_browser"]["session_id"],
                         "s-1")
        # tearDown shuts down again — make it a no-op-safe server.
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Relay)
        threading.Thread(target=self.server.serve_forever,
                         daemon=True).start()


class TestServerCloseVerified(RelayCase):
    def test_close_verified_gone_claims_closed(self):
        _Relay.sessions["s-1"] = {"session_id": "s-1"}
        self._record()
        self.fake.updates.append(msg(10, 111, "/closemebrowser"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])
        self.assertTrue(any("مرورگر سرور بسته شد ✅" in t
                            for t in self._texts()))
        # Close was verified with a GET after the POST.
        self.assertIn(("POST", "/sessions/s-1/close"), _Relay.seen)
        self.assertIn(("GET", "/sessions/s-1"), _Relay.seen)

    def test_close_that_does_not_die_is_not_claimed(self):
        _Relay.sessions["s-1"] = {"session_id": "s-1"}
        _Relay.close_lies = True
        self._record()
        self.fake.updates.append(msg(10, 111, "/closemebrowser"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(tg.load_state()["server_browser"]["session_id"],
                         "s-1")
        self.assertFalse(any("بسته شد ✅" in t for t in self._texts()))
        self.assertTrue(any("هنوز بازه" in t for t in self._texts()))


class TestNotteStatusHonesty(W):
    def test_recorded_notte_is_unverified(self):
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us", "--chat-id", "111")
        code, res, _ = self.run_cli("notte-browser", "status")
        self.assertEqual((res["recorded"], res["live"], res["verified"]),
                         (True, None, False))


class TestDocsCarryTheRules(unittest.TestCase):
    def test_skill_md_close_and_status_rules(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn("closemebrowser_notte", skill)
        self.assertIn("دارم مرورگر Notte رو می‌بندم", skill)
        self.assertIn("single source of truth", skill)
        self.assertIn("1280x900 viewport as the server browser", skill)
        self.assertNotIn("closes on its own idle timeout", skill)


if __name__ == "__main__":
    unittest.main()
