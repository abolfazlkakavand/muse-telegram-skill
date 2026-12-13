"""Phase 4 live browser on the owner's own server: install text, web_app
button support, web_app_data messages, server_browser state and CLI, the
relay client, and the SKILL.md live-mode rules."""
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


class TestInstallText(W):
    def test_mode_2_names_server_and_domain(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn(
            "۲. مرورگر سرور (اگه سرور داری) نیاز به سرور و دامنه: "
            "زنده‌ست و خودت مستقیم کنترلش می‌کنی؛ من هم می‌تونم کمک کنم.",
            skill)
        self.assertIn(
            "۱. مرورگر میوز (پیش‌فرض) رایگان: تو دستور می‌دی، من انجام می‌دم "
            "و بعد هر قدم عکس صفحه رو برات از تلگرام می‌فرستم.",
            skill)


class TestWebAppButton(W):
    def test_web_app_button_builds(self):
        kb = tg._buttons(
            ["🌐 مرورگر سرور|web_app:https://browser.example.com/app/?s=abc&t=tok"])
        btn = kb["inline_keyboard"][0][0]
        self.assertEqual(btn["text"], "🌐 مرورگر سرور")
        self.assertEqual(btn["web_app"],
                         {"url": "https://browser.example.com/app/?s=abc&t=tok"})
        self.assertNotIn("callback_data", btn)
        self.assertNotIn("url", btn)

    def test_web_app_button_rejects_http(self):
        with self.assertRaises(tg.CliError):
            tg._buttons(["X|web_app:http://browser.example.com/app/"])

    def test_web_app_button_rejects_overlong_url(self):
        with self.assertRaises(tg.CliError):
            tg._buttons(["X|web_app:https://" + "a" * 1000 + ".example.com/"])

    def test_web_app_button_in_a_row_with_a_callback(self):
        kb = tg._buttons(None, ["A|web_app:https://browser.example.com/app/ ; B|cb:brwmode:shot"])
        row = kb["inline_keyboard"][0]
        self.assertEqual(row[0]["web_app"],
                         {"url": "https://browser.example.com/app/"})
        self.assertEqual(row[1]["callback_data"], "brwmode:shot")


class TestWebAppData(W):
    def test_web_app_data_arrives_as_a_message(self):
        self.pair()
        self.fake.updates.append(msg(
            10, 111, "",
            web_app_data={"data": "control:muse",
                          "button_text": "برگردان به میوز"}))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        m = res["messages"][0]
        self.assertEqual(m["text"], "control:muse")
        self.assertEqual(m["web_app_data"], "control:muse")
        self.assertNotIn("unsupported", m)
        self.assertTrue(m["from_owner"])

    def test_web_app_data_without_data_never_wakes(self):
        # An empty web_app_data (no data) is an unsupported message: the
        # watchman counts it and never wakes the agent.
        self.pair()
        self.fake.updates.append(msg(10, 111, "", web_app_data={}))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")

    def test_web_app_data_from_an_unpaired_chat_is_ignored(self):
        self.fake.updates.append(msg(
            10, 999, "", web_app_data={"data": "control:muse"}))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")


class TestServerBrowserState(W):
    def test_old_state_without_server_browser_key_gets_blank(self):
        with tg.state_lock():
            st = tg.load_state()
            st.pop("server_browser", None)
            tg.save_state(st)
        st = tg.load_state()
        self.assertEqual(st["server_browser"], tg._blank_server_browser())
        self.assertIsNone(st["server_browser"]["session_id"])
        self.assertIsNone(st["server_browser"]["secret"])

    def test_malformed_server_browser_fields_are_reset(self):
        raw = tg._blank_state()
        raw["server_browser"] = {"session_id": 7, "token": ["x"],
                                 "url": 5, "title": {}, "control": "someone",
                                 "opened_at": "soon", "chat_id": "111",
                                 "secret": 123}
        issues = []
        st = tg._normalize_state(raw, issues)
        self.assertEqual(st["server_browser"], tg._blank_server_browser())
        for key in ("session_id", "token", "url", "control", "chat_id",
                    "secret"):
            self.assertIn(f"server_browser.{key}", issues)

    def test_valid_server_browser_state_survives_normalize(self):
        raw = tg._blank_state()
        raw["server_browser"] = {"session_id": "s-1", "token": "tok",
                                 "url": "https://example.com",
                                 "title": "Example", "control": "user",
                                 "opened_at": 1700000000, "chat_id": 111,
                                 "secret": "s3cr3t-value-long-enough"}
        st = tg._normalize_state(raw, [])
        sb = st["server_browser"]
        self.assertEqual(sb["session_id"], "s-1")
        self.assertEqual(sb["control"], "user")
        self.assertEqual(sb["secret"], "s3cr3t-value-long-enough")


class TestRelayUrlConfig(W):
    def test_set_accepts_https(self):
        code, res, _ = self.run_cli("config", "set", "relay_url",
                                    "https://browser.example.com")
        self.assertEqual(code, 0)
        self.assertEqual(res["config"]["relay_url"],
                         "https://browser.example.com")

    def test_set_rejects_plain_http_on_a_public_host(self):
        code, _, err = self.run_cli("config", "set", "relay_url",
                                    "http://browser.example.com")
        self.assertEqual(code, 2)
        self.assertIn("relay_url must be an https URL", err["error"])

    def test_set_accepts_loopback_http_for_local_tests(self):
        code, res, _ = self.run_cli("config", "set", "relay_url",
                                    "http://127.0.0.1:3000")
        self.assertEqual(code, 0)
        self.assertEqual(res["config"]["relay_url"], "http://127.0.0.1:3000")

    def test_set_with_empty_value_clears_it(self):
        self.run_cli("config", "set", "relay_url", "https://browser.example.com")
        code, res, _ = self.run_cli("config", "set", "relay_url", "")
        self.assertEqual(code, 0)
        self.assertIsNone(res["config"]["relay_url"])


class TestServerBrowserCli(W):
    def test_status_set_clear_round_trip(self):
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertEqual((code, res["open"], res["secret_set"]),
                         (0, False, False))
        code, res, _ = self.run_cli(
            "server-browser", "set", "--session-id", "s-1",
            "--token", "tok", "--url", "https://example.com",
            "--title", "Example", "--control", "muse", "--chat-id", "111")
        self.assertEqual(code, 0)
        self.assertEqual(res["server_browser"]["session_id"], "s-1")
        self.assertEqual(res["server_browser"]["control"], "muse")
        self.assertIsNotNone(res["server_browser"]["opened_at"])
        code, res, _ = self.run_cli("server-browser", "status")
        # Row 83: no relay configured, so the record is unverified —
        # recorded, but never claimed open/live.
        self.assertEqual((code, res["open"], res["recorded"],
                          res["live"], res["verified"]),
                         (0, False, True, None, False))
        code, res, _ = self.run_cli("server-browser", "clear")
        self.assertEqual(code, 0)
        self.assertEqual(res["server_browser"]["session_id"], None)
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertEqual((code, res["open"]), (0, False))

    def test_set_without_session_id_is_a_usage_error(self):
        code, _, err = self.run_cli("server-browser", "set",
                                    "--url", "https://example.com")
        self.assertEqual(code, 2)
        self.assertIn("server-browser set needs --session-id", err["error"])

    def test_set_secret_from_stdin_is_stored_but_never_printed(self):
        with mock.patch("sys.stdin", io.StringIO("a-very-long-test-secret-123")):
            code, res, _ = self.run_cli("server-browser", "set-secret")
        self.assertEqual((code, res["secret_set"]), (0, True))
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertTrue(res["secret_set"])
        self.assertNotIn("secret", res["server_browser"])
        self.assertNotIn("a-very-long-test-secret-123", json.dumps(res))

    def test_set_secret_too_short_is_rejected(self):
        with mock.patch("sys.stdin", io.StringIO("short")):
            code, _, err = self.run_cli("server-browser", "set-secret")
        self.assertEqual(code, 2)
        self.assertIn("at least 16 characters", err["error"])

    def test_clear_keeps_the_stored_secret(self):
        with mock.patch("sys.stdin", io.StringIO("a-very-long-test-secret-123")):
            self.run_cli("server-browser", "set-secret")
        self.run_cli("server-browser", "set", "--session-id", "s-1")
        self.run_cli("server-browser", "clear")
        _, res, _ = self.run_cli("server-browser", "status")
        self.assertTrue(res["secret_set"])


class _RelayHandler(BaseHTTPRequestHandler):
    seen = []
    seen_ua = []
    seen_conn = []
    closed_sessions = set()  # ids closed via POST .../close (GET then 404s, like the real relay)
    fail_count = 0  # drop this many upcoming requests without answering
    truncate_once = 0  # truncate this many big-body responses mid-body

    def log_message(self, *a):
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        _RelayHandler.seen.append(
            (self.command, self.path,
             self.headers.get("Authorization"), body))
        _RelayHandler.seen_ua.append(self.headers.get("User-Agent"))
        _RelayHandler.seen_conn.append(self.headers.get("Connection"))
        if _RelayHandler.fail_count > 0:
            _RelayHandler.fail_count -= 1
            self.close_connection = True
            return
        if self.headers.get("Authorization") != "Bearer test-secret-123456":
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "unauthorized"}')
            return
        if self.path.endswith("/screenshot-big"):
            # A ~67 KB screenshot body. On a truncating run, claim
            # 70000 bytes, send 30000, then drop the connection: the
            # client must retry and get the full body on the next try.
            full = json.dumps({"ok": True, "data": "x" * 67000}).encode()
            if _RelayHandler.truncate_once > 0:
                _RelayHandler.truncate_once -= 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "70000")
                self.end_headers()
                self.wfile.write(full[:30000])
                self.wfile.flush()
                self.close_connection = True
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(full)))
            self.end_headers()
            self.wfile.write(full)
            return
        if self.path.endswith("/refresh-token"):
            sid = self.path.split("/")[2]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(
                {"session_id": sid, "token": "fresh-token-789",
                 "app_url": (f"http://127.0.0.1:{self.server.server_address[1]}"
                             f"/app/?s={sid}&t=fresh-token-789")}).encode())
            return
        if self.command == "POST" and self.path.endswith("/close"):
            _RelayHandler.closed_sessions.add(self.path.split("/")[2])
        if self.command == "GET" and self.path.startswith("/sessions/") \
                and self.path.split("/")[2] in _RelayHandler.closed_sessions:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "session not found"}')
            return
        if "/sessions/gone/" in self.path:
            # A session the relay no longer knows (e.g. it restarted).
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "session not found"}')
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(
            {"ok": True, "method": self.command, "path": self.path,
             "echo": json.loads(body) if body else None}).encode())

    do_GET = _handle
    do_POST = _handle


class TestRelayCall(W):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _RelayHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        _RelayHandler.seen.clear()
        _RelayHandler.closed_sessions.clear()
        _RelayHandler.seen_ua.clear()
        _RelayHandler.seen_conn.clear()
        _RelayHandler.fail_count = 0
        _RelayHandler.truncate_once = 0

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        _RelayHandler.fail_count = 0
        _RelayHandler.truncate_once = 0
        super().tearDown()

    def _configure(self, secret="test-secret-123456", scheme="http"):
        self.run_cli("config", "set", "relay_url",
                     f"{scheme}://127.0.0.1:{self.port}")
        with mock.patch("sys.stdin", io.StringIO(secret)):
            self.run_cli("server-browser", "set-secret")

    def test_call_reaches_the_relay_with_the_bearer_secret(self):
        self._configure()
        code, res, _ = self.run_cli(
            "server-browser", "call", "--method", "POST", "--path", "/sessions",
            "--data", '{"url": "https://example.com"}')
        self.assertEqual(code, 0)
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["response"]["echo"],
                         {"url": "https://example.com"})
        method, path, auth, _ = _RelayHandler.seen[0]
        self.assertEqual((method, path), ("POST", "/sessions"))
        self.assertEqual(auth, "Bearer test-secret-123456")
        # The relay sits behind Cloudflare, which refuses the default
        # Python-urllib user agent (error 1010), so the client must
        # identify as a browser.
        self.assertTrue(_RelayHandler.seen_ua[0].startswith("Mozilla/5.0"))

    def test_call_without_relay_url_is_a_usage_error(self):
        code, _, err = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 2)
        self.assertIn("no relay configured", err["error"])

    def test_call_without_secret_is_a_usage_error(self):
        self.run_cli("config", "set", "relay_url",
                     f"http://127.0.0.1:{self.port}")
        code, _, err = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 2)
        self.assertIn("no relay secret stored", err["error"])

    def test_call_with_a_wrong_secret_reports_the_relay_401(self):
        self._configure(secret="wrong-secret-12345678")
        code, _, err = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 5)
        self.assertIn("HTTP 401", err["error"])

    def test_transient_connection_drop_is_retried_once(self):
        self._configure()
        _RelayHandler.fail_count = 1
        code, res, _ = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 0)
        self.assertEqual(res["status"], 200)
        self.assertEqual(len(_RelayHandler.seen), 2)

    def test_relay_call_does_not_send_connection_close(self):
        # Stock urllib forces "Connection: close"; the proxy/Cloudflare
        # chain in front of the relay tears the connection down
        # mid-response then, and a ~68 KB screenshot body arrives
        # truncated (IncompleteRead). Relay calls must not ask for
        # close, so the whole body arrives before the socket goes away.
        self._configure()
        code, res, _ = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 0)
        self.assertNotEqual(_RelayHandler.seen_conn[0], "close")

    def test_truncated_large_body_is_retried_once(self):
        # A response cut off mid-body raises IncompleteRead; a GET must
        # treat it like a dropped connection and retry once. (Row 25:
        # POSTs are never retried — they may already have run.)
        self._configure()
        _RelayHandler.truncate_once = 1
        code, res, _ = self.run_cli(
            "server-browser", "call", "--method", "GET",
            "--path", "/sessions/x/screenshot-big")
        self.assertEqual(code, 0)
        self.assertEqual(len(res["response"]["data"]), 67000)
        self.assertEqual(len(_RelayHandler.seen), 2)

    def test_persistent_connection_drop_fails_after_one_retry(self):
        self._configure()
        _RelayHandler.fail_count = 10
        code, _, err = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 5)
        self.assertIn("cannot reach", err["error"])
        self.assertEqual(len(_RelayHandler.seen), 2)

    def test_http_error_is_never_retried(self):
        self._configure(secret="wrong-secret-12345678")
        code, _, err = self.run_cli("server-browser", "call",
                                    "--method", "GET", "--path", "/health")
        self.assertEqual(code, 5)
        self.assertIn("HTTP 401", err["error"])
        self.assertEqual(len(_RelayHandler.seen), 1)

    def test_call_with_bad_json_is_a_usage_error(self):
        self._configure()
        code, _, err = self.run_cli("server-browser", "call",
                                    "--method", "POST", "--path", "/sessions",
                                    "--data", "{not json")
        self.assertEqual(code, 2)
        self.assertIn("must be valid JSON", err["error"])


class TestLiveModeDocs(W):
    def test_skill_has_the_live_mode_section(self):
        skill = read("connectors", "telegram", "SKILL.md")
        for needle in (
            "`/browser` live mode (own server)",
            "brwmode:shot",
            "brwmode:live",
            "server-browser call --relay <name> --method POST --path /sessions",
            "control_held_by_user",
            "Closing the WebApp does NOT close the session",
            "refresh-token",
            "server-browser call --relay <name> --method POST --path /sessions/<id>/close",
            "server-browser clear",
            "connectors/telegram/docs/server-browser-setup.md",
            "typing in the WebApp goes straight to the browser",
            "web_app_data",
        ):
            self.assertIn(needle, skill, needle)
        self.assertIn("control:muse", skill)

    def test_screenshots_section_points_at_the_live_section(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn("live mode, see '`/browser` live mode (own server)' above",
                      skill)
        self.assertNotIn("live mode, added later", skill)

    def test_setup_guide_covers_the_whole_install(self):
        guide = read("connectors", "telegram", "docs",
                     "server-browser-setup.md")
        for needle in (
            "google-chrome-stable_current_amd64.deb",
            "setup_22.x",
            "certbot",
            "nginx",
            "muse-browser-relay.service",
            "RELAY_SECRET",
            "openssl rand -hex 32",
            "/health",
            "server-browser set-secret",
            "config set relay_url",
            "8443",
            "Termius",
        ):
            self.assertIn(needle, guide, needle)

    def test_mode_choice_buttons_fit_the_callback_limit(self):
        for data in ("brwmode:live", "brwmode:shot"):
            self.assertLessEqual(len(data.encode("utf-8")), 64, data)
            kb = tg._buttons([f"X|cb:{data}"])
            self.assertEqual(kb["inline_keyboard"][0][0]["callback_data"], data)


class TestOpenmebrowserNative(W):
    """Native /openmebrowser: the watchman answers in-process (zero wake,
    zero tokens) with a WebApp button for the open live session."""

    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _RelayHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        _RelayHandler.seen.clear()
        _RelayHandler.closed_sessions.clear()
        _RelayHandler.seen_ua.clear()
        self.pair()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _configure(self, secret="test-secret-123456", scheme="http"):
        self.run_cli("config", "set", "relay_url",
                     f"{scheme}://127.0.0.1:{self.port}")
        with mock.patch("sys.stdin", io.StringIO(secret)):
            self.run_cli("server-browser", "set-secret")

    def _open_session(self, token="tok"):
        code, res, _ = self.run_cli(
            "server-browser", "set", "--session-id", "s-1",
            "--token", token, "--url", "https://example.com",
            "--title", "Example", "--control", "muse", "--chat-id", "111")
        self.assertEqual(code, 0)

    def _tap_openmebrowser(self):
        self.fake.updates.append(msg(10, 111, "/openmebrowser"))
        code, res, _ = self.watch()
        return code, res

    def _sent_button_url(self):
        for sent in self.fake.sent:
            markup = sent.get("reply_markup") or {}
            for row in markup.get("inline_keyboard") or []:
                for btn in row:
                    if "web_app" in btn:
                        return btn["web_app"]["url"]
        return None

    def test_open_session_with_fresh_token_sends_the_button_at_once(self):
        # https relay_url (like production): the real WebApp button.
        self._configure(scheme="https")
        self._open_session()
        # Row 42 liveness GET: stub it alive (fake relay is plain http
        # behind the https URL the WebApp button needs).
        with mock.patch.object(tg, "_relay_request",
                               return_value=(200, {"ok": True})):
            code, res = self._tap_openmebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")  # native: no wake
        self.assertEqual(
            self._sent_button_url(),
            f"https://127.0.0.1:{self.port}/app/?s=s-1&t=tok")
        self.assertFalse(any(p.endswith("/refresh-token")
                             for _, p, _, _ in _RelayHandler.seen))

    def test_stale_token_is_refreshed_before_the_button(self):
        import time as _time
        # http loopback relay_url: the refresh call works, but a WebApp
        # button needs https, so the fresh link goes as plain text.
        self._configure()
        self._open_session()
        sb = dict(tg.load_state()["server_browser"])
        sb["token_at"] = _time.time() - 7200  # 2h old: past the freshness line
        self.put_state(server_browser=sb)
        code, res = self._tap_openmebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertTrue(any(p.endswith("/refresh-token")
                            for _, p, _, _ in _RelayHandler.seen))
        self.assertIsNone(self._sent_button_url())
        self.assertTrue(any(
            f"/app/?s=s-1&t=fresh-token-789" in (s.get("text") or "")
            for s in self.fake.sent))
        self.assertEqual(tg.load_state()["server_browser"]["token"],
                         "fresh-token-789")

    def test_token_at_109_minutes_is_refreshed_before_the_button(self):
        # Row 34: the relay token lives 120 minutes and every button
        # must carry at least 60 minutes of life, so the freshness
        # line is 60 minutes — not the old 110.
        import time as _time
        self.assertEqual(tg.TOKEN_TTL_SECONDS, 120 * 60)
        self.assertEqual(tg.TOKEN_MIN_REMAINING_SECONDS, 60 * 60)
        self.assertEqual(tg.TOKEN_FRESH_SECONDS, 60 * 60)
        self._configure()
        self._open_session()
        sb = dict(tg.load_state()["server_browser"])
        sb["token_at"] = _time.time() - 109 * 60
        self.put_state(server_browser=sb)
        code, res = self._tap_openmebrowser()
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertTrue(any(p.endswith("/refresh-token")
                            for _, p, _, _ in _RelayHandler.seen))
        self.assertEqual(tg.load_state()["server_browser"]["token"],
                         "fresh-token-789")

    def test_token_at_59_minutes_is_reused(self):
        import time as _time
        self._configure()
        self._open_session()
        sb = dict(tg.load_state()["server_browser"])
        sb["token_at"] = _time.time() - 59 * 60
        self.put_state(server_browser=sb)
        code, res = self._tap_openmebrowser()
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertFalse(any(p.endswith("/refresh-token")
                             for _, p, _, _ in _RelayHandler.seen))
        self.assertEqual(tg.load_state()["server_browser"]["token"], "tok")

    def test_no_session_open_says_to_open_it_with_browser_first(self):
        self._configure()
        code, res = self._tap_openmebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self._sent_button_url())
        self.assertTrue(any("باز نیست" in (s.get("text") or "")
                            for s in self.fake.sent))

    def test_relay_not_configured_says_no_browser_open(self):
        # No session recorded at all: the honest line is that no
        # browser is open (multi-browser, 2026-12-12).
        code, res = self._tap_openmebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self._sent_button_url())
        self.assertTrue(any("مرورگری باز نیست" in (s.get("text") or "")
                            for s in self.fake.sent))

    def test_openmebrowser_in_a_group_is_ignored(self):
        self._configure()
        self._open_session()
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.fake.updates.append(msg(11, -100, "/openmebrowser", sender=111))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self._sent_button_url())

    def test_menu_includes_openmebrowser_only_when_relay_configured(self):
        code, res, _ = self.run_cli("setcommands")
        self.assertEqual((code, res["count"]), (0, 16))
        self.assertNotIn("openmebrowser", res["commands"])
        self.assertNotIn("closemebrowser", res["commands"])
        self.assertNotIn("panel", res["commands"])
        self._configure()
        code, res, _ = self.run_cli("setcommands")
        # A relay also earns /panel (stage 6): 19, not 18.
        self.assertEqual((code, res["count"]), (0, 19))
        self.assertIn("openmebrowser", res["commands"])
        self.assertIn("closemebrowser", res["commands"])
        self.assertIn("panel", res["commands"])
        set_calls = [b for m, b, _ in self.fake.calls
                     if m == "setMyCommands"]
        private = [b for b in set_calls
                   if b.get("scope", {}).get("type") == "all_private_chats"
                   and "language_code" not in b][-1]
        self.assertEqual(len(private["commands"]), 19)
        self.assertIn("openmebrowser", [c["command"]
                                    for c in private["commands"]])
        self.assertIn("closemebrowser", [c["command"]
                                     for c in private["commands"]])


class TestClosemebrowserNative(W):
    """Native /closemebrowser: the watchman answers in-process (zero wake,
    zero tokens), closes the relay session and clears the local state.
    The tap IS the order: no second confirmation."""

    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _RelayHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        _RelayHandler.seen.clear()
        _RelayHandler.closed_sessions.clear()
        _RelayHandler.seen_ua.clear()
        self.pair()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _configure(self, secret="test-secret-123456", scheme="http"):
        self.run_cli("config", "set", "relay_url",
                     f"{scheme}://127.0.0.1:{self.port}")
        with mock.patch("sys.stdin", io.StringIO(secret)):
            self.run_cli("server-browser", "set-secret")

    def _open_session(self, token="tok", sid="s-1"):
        code, res, _ = self.run_cli(
            "server-browser", "set", "--session-id", sid,
            "--token", token, "--url", "https://example.com",
            "--title", "Example", "--control", "muse", "--chat-id", "111")
        self.assertEqual(code, 0)

    def _tap_closemebrowser(self):
        self.fake.updates.append(msg(10, 111, "/closemebrowser"))
        code, res, _ = self.watch()
        return code, res

    def test_close_with_open_session_closes_the_relay_and_clears_state(self):
        self._configure()
        self._open_session()
        code, res = self._tap_closemebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")  # native: no wake
        self.assertTrue(any(m == "POST" and p == "/sessions/s-1/close"
                            for m, p, _, _ in _RelayHandler.seen))
        sb = tg.load_state()["server_browser"]
        self.assertIsNone(sb["session_id"])
        self.assertIsNone(sb["token"])
        self.assertEqual(sb["secret"], "test-secret-123456")
        self.assertTrue(any("بسته شد" in (s.get("text") or "")
                            for s in self.fake.sent))

    def test_close_with_no_session_open_says_nothing_to_close(self):
        self._configure()
        code, res = self._tap_closemebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertFalse(any("/close" in p for _, p, _, _ in _RelayHandler.seen))
        self.assertTrue(any("باز نیست" in (s.get("text") or "")
                            for s in self.fake.sent))

    def test_close_with_relay_not_configured_says_no_browser_open(self):
        code, res = self._tap_closemebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertFalse(any("/close" in p for _, p, _, _ in _RelayHandler.seen))
        self.assertTrue(any("مرورگری باز نیست" in (s.get("text") or "")
                            for s in self.fake.sent))

    def test_close_when_relay_says_404_clears_state_anyway(self):
        self._configure()
        self._open_session(sid="gone")
        code, res = self._tap_closemebrowser()
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertTrue(any(m == "POST" and p == "/sessions/gone/close"
                            for m, p, _, _ in _RelayHandler.seen))
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])
        self.assertTrue(any("بسته شد" in (s.get("text") or "")
                            for s in self.fake.sent))

    def test_close_clears_active_browser_pointer(self):
        # Row 53 repro: the server browser was closed, but the pointer
        # still said "server" — the next Notte open then asked about a
        # browser that was already gone.
        self._configure()
        self._open_session()
        self.run_cli("active-browser", "set", "--kind", "server")
        code, res = self._tap_closemebrowser()
        self.assertEqual(code, 0)
        self.assertIsNone(tg.load_state()["active_browser"]["kind"])
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])
        # The state no longer claims any browser is open.
        code, res, _ = self.run_cli("server-browser", "status")
        self.assertFalse(res["open"])
        code, res, _ = self.run_cli("active-browser", "status")
        self.assertIsNone(res["active_browser"]["kind"])

    def test_closemebrowser_in_a_group_is_ignored(self):
        self._configure()
        self._open_session()
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.fake.updates.append(msg(11, -100, "/closemebrowser", sender=111))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertFalse(any("/close" in p for _, p, _, _ in _RelayHandler.seen))
        self.assertEqual(tg.load_state()["server_browser"]["session_id"], "s-1")


class TestRow53ClearClearsActiveBrowser(W):
    """Row 53: clearing a browser session must clear the
    active-browser pointer when it points at that session — otherwise
    the next open flow still thinks the closed browser is open."""

    def _set_server_session(self):
        code, _, _ = self.run_cli(
            "server-browser", "set", "--session-id", "s-1",
            "--token", "tok", "--url", "https://example.com")
        self.assertEqual(code, 0)

    def _set_nofte_session(self):
        code, _, _ = self.run_cli(
            "notte-browser", "set", "--session-id", "n-1",
            "--country", "us", "--url", "https://example.com")
        self.assertEqual(code, 0)

    def _set_active(self, *args):
        code, _, _ = self.run_cli("active-browser", "set", *args)
        self.assertEqual(code, 0)

    def test_server_clear_clears_server_pointer(self):
        self._set_server_session()
        self._set_active("--kind", "server")
        code, _, _ = self.run_cli("server-browser", "clear")
        self.assertEqual(code, 0)
        self.assertIsNone(tg.load_state()["active_browser"]["kind"])
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])

    def test_server_clear_keeps_notte_live_pointer(self):
        # Multi-browser: Notte-live has its OWN relay slot, so
        # clearing the own-server session never touches Notte.
        self._set_server_session()
        self._set_nofte_session()
        self._set_active("--kind", "notte", "--notte-mode", "live")
        self.run_cli("server-browser", "clear")
        ab = tg.load_state()["active_browser"]
        self.assertEqual((ab["kind"], ab["notte_mode"]),
                         ("notte", "live"))
        self.assertEqual(tg.load_state()["notte_browser"]["session_id"],
                         "n-1")

    def test_server_clear_keeps_nofte_shot_pointer(self):
        # A Notte screenshots session does not run on the relay: it
        # stays open when the relay session is cleared.
        self._set_server_session()
        self._set_nofte_session()
        self._set_active("--kind", "notte", "--notte-mode", "shot")
        self.run_cli("server-browser", "clear")
        ab = tg.load_state()["active_browser"]
        self.assertEqual((ab["kind"], ab["notte_mode"]),
                         ("notte", "shot"))
        self.assertEqual(tg.load_state()["notte_browser"]["session_id"],
                         "n-1")

    def test_nofte_clear_clears_nofte_pointer(self):
        self._set_nofte_session()
        self._set_active("--kind", "notte", "--notte-mode", "shot")
        code, _, _ = self.run_cli("notte-browser", "clear")
        self.assertEqual(code, 0)
        self.assertIsNone(tg.load_state()["active_browser"]["kind"])
        self.assertIsNone(tg.load_state()["notte_browser"]["session_id"])

    def test_nofte_clear_keeps_server_pointer(self):
        self._set_server_session()
        self._set_nofte_session()
        self._set_active("--kind", "server")
        self.run_cli("notte-browser", "clear")
        self.assertEqual(tg.load_state()["active_browser"]["kind"],
                         "server")
        self.assertEqual(tg.load_state()["server_browser"]["session_id"],
                         "s-1")


class TestReadmeServerBrowser(W):
    """The README's live-browser section and the setup guide agree:
    two ways first, the port rule, the Cloudflare proxy dance, and the
    2053 direct-TLS path."""

    def test_readme_has_the_live_browser_section_with_two_ways(self):
        readme = read("README.md")
        self.assertIn("Live browser on your own server", readme)
        self.assertIn("Do it with Muse", readme)
        self.assertIn("Follow the steps below yourself", readme)
        # The Muse way comes first.
        self.assertLess(readme.index("Do it with Muse"),
                        readme.index("Follow the steps below yourself"))

    def test_readme_states_the_port_rule(self):
        readme = read("README.md")
        for needle in ("443 is preferred", "8443 or 2053",
                       "7443 does NOT work",
                       "443, 2053, 2083, 2087, 2096, 8443",
                       "Xray already owns 443"):
            self.assertIn(needle, readme, needle)

    def test_readme_covers_the_cloudflare_dance_and_full_not_strict(self):
        readme = read("README.md")
        for needle in ("DNS only", "Proxied", "certbot",
                       "do NOT switch the zone to **Full (strict)**",
                       "WebSockets: On"):
            self.assertIn(needle, readme, needle)

    def test_readme_covers_the_whole_install(self):
        readme = read("README.md")
        for needle in ("more than 1 GB RAM free",
                       "google-chrome-stable_current_amd64.deb",
                       "setup_22.x", "/etc/ssl/browser-relay",
                       "openssl rand -hex 32",
                       "muse-browser-relay.service",
                       "RELAY_SECRET", "config set relay_url",
                       "server-browser set-secret",
                       "server-browser call --method GET --path /health"):
            self.assertIn(needle, readme, needle)

    def test_guide_agrees_with_the_readme(self):
        guide = read("connectors", "telegram", "docs",
                     "server-browser-setup.md")
        for needle in ("2053", "/etc/ssl/browser-relay",
                       "renewal-hooks/deploy",
                       "do NOT switch the zone to",
                       "Full (strict)", "Xray",
                       "443, 2053, 2083, 2087, 2096, 8443",
                       "DNS only", "error 1010", "_relay_opener",
                       "RELAY_HOST=0.0.0.0"):
            self.assertIn(needle, guide, needle)


if __name__ == "__main__":
    unittest.main()
