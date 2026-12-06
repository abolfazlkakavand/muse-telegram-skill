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

from test_telegram import tg, msg
from test_watch import W

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


class TestInstallText(W):
    def test_mode_2_names_server_and_domain(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn(
            "۲. مرورگر روی سرور خودت (اگه سرور داری) نیاز به سرور و دامنه: "
            "زنده‌ست و خودت مستقیم کنترلش می‌کنی؛ من هم می‌تونم کمک کنم.",
            skill)
        self.assertIn(
            "۱. مرورگر میوز (پیش‌فرض) رایگان: تو دستور می‌دی، من انجام می‌دم "
            "و بعد هر قدم عکس صفحه رو برات از تلگرام می‌فرستم.",
            skill)


if __name__ == "__main__":
    unittest.main()


class TestWebAppButton(W):
    def test_web_app_button_builds(self):
        kb = tg._buttons(
            ["🌐 مرورگر زنده|web_app:https://browser.example.com/app/?s=abc&t=tok"])
        btn = kb["inline_keyboard"][0][0]
        self.assertEqual(btn["text"], "🌐 مرورگر زنده")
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
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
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
        self.assertEqual((code, res["open"]), (0, True))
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

    def log_message(self, *a):
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        _RelayHandler.seen.append(
            (self.command, self.path,
             self.headers.get("Authorization"), body))
        if self.headers.get("Authorization") != "Bearer test-secret-123456":
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "unauthorized"}')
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

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _configure(self, secret="test-secret-123456"):
        self.run_cli("config", "set", "relay_url",
                     f"http://127.0.0.1:{self.port}")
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
            "server-browser call POST /sessions",
            "control_held_by_user",
            "Closing the WebApp does NOT close the session",
            "refresh-token",
            "server-browser call POST /sessions/<id>/close",
            "server-browser clear",
            "connectors/telegram/docs/server-browser-setup.md",
            "typing in the WebApp goes straight to the browser",
            "web_app_data",
        ):
            self.assertIn(needle, skill, needle)
        self.assertIn("control:muse", skill)

    def test_screenshots_section_points_at_the_live_section(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn("live mode, see '`/browser` live mode (own server)' below",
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
