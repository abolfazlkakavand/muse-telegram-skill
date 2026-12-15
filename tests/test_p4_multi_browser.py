"""Phase 4 multi-browser: several own-server relays (config.relays with
migration of the legacy single relay), the active browser that
/openmebrowser and /closemebrowser route by, the Notte browser (country
resolver, screenshots session, viewer button), and the rename of
«مرورگر زنده» to «مرورگر سرور»."""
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


class TestLegacyMigration(W):
    def _legacy_state(self):
        self.put_state(
            config={"relay_url": "https://browser.example.com:2053"},
            server_browser=dict(
                tg._blank_server_browser(),
                secret="a-very-long-legacy-secret-123"))

    def test_legacy_single_relay_migrates_on_load(self):
        self._legacy_state()
        st = tg.load_state()
        relays = tg._relays(st)
        self.assertEqual(len(relays), 1)
        self.assertEqual(relays[0]["name"], "سرور خودت")
        self.assertEqual(relays[0]["relay_url"],
                         "https://browser.example.com:2053")
        self.assertEqual(relays[0]["secret"],
                         "a-very-long-legacy-secret-123")
        self.assertEqual(tg._resolve_relay(st)["name"], "سرور خودت")

    def test_relay_list_shows_the_migrated_relay_without_the_secret(self):
        self._legacy_state()
        code, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual(code, 0)
        self.assertEqual(res["relays"], [
            {"name": "سرور خودت",
             "relay_url": "https://browser.example.com:2053",
             "secret_set": True}])
        self.assertNotIn("a-very-long-legacy-secret-123", json.dumps(res))

    def test_config_show_never_prints_a_relay_secret(self):
        self._legacy_state()
        # Materialize the migration (relay-add copies the legacy secret
        # into the first relay), then config show must still hide it.
        self.run_cli("server-browser", "relay-add", "--name", "سرور دوم",
                     "--url", "https://browser2.example.com:2053")
        code, res, _ = self.run_cli("config", "show")
        self.assertEqual(code, 0)
        self.assertEqual(res["config"]["relays"], [
            {"name": "سرور خودت",
             "relay_url": "https://browser.example.com:2053"},
            {"name": "سرور دوم",
             "relay_url": "https://browser2.example.com:2053"}])
        self.assertNotIn("a-very-long-legacy-secret-123", json.dumps(res))

    def test_no_relay_at_all_means_no_relays(self):
        st = tg.load_state()
        self.assertEqual(tg._relays(st), [])
        with self.assertRaises(tg.CliError) as ctx:
            tg._resolve_relay(st)
        self.assertIn("no relay configured", str(ctx.exception))


class TestRelayCommands(W):
    def test_add_list_remove_round_trip(self):
        code, res, _ = self.run_cli(
            "server-browser", "relay-add", "--name", "سرور دوم",
            "--url", "https://browser2.example.com:2053")
        self.assertEqual(code, 0)
        self.assertEqual([r["name"] for r in res["relays"]], ["سرور دوم"])
        code, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual([r["name"] for r in res["relays"]], ["سرور دوم"])
        code, res, _ = self.run_cli(
            "server-browser", "relay-remove", "--name", "سرور دوم")
        self.assertEqual(code, 0)
        self.assertEqual(res["relays"], [])

    def test_add_rejects_a_duplicate_name_and_a_bad_url(self):
        self.run_cli("server-browser", "relay-add", "--name", "دوم",
                     "--url", "https://browser2.example.com")
        code, _, err = self.run_cli(
            "server-browser", "relay-add", "--name", "دوم",
            "--url", "https://browser3.example.com")
        self.assertEqual(code, 2)
        self.assertIn("already exists", err["error"])
        code, _, err = self.run_cli(
            "server-browser", "relay-add", "--name", "سوم",
            "--url", "http://browser.example.com")
        self.assertEqual(code, 2)
        self.assertIn("valid --url", err["error"])

    def test_remove_of_an_unknown_relay_is_an_error(self):
        code, _, err = self.run_cli(
            "server-browser", "relay-remove", "--name", "نیست")
        self.assertEqual(code, 2)
        self.assertIn("unknown relay", err["error"])

    def test_set_secret_per_relay(self):
        self.run_cli("server-browser", "relay-add", "--name", "یک",
                     "--url", "https://browser1.example.com")
        self.run_cli("server-browser", "relay-add", "--name", "دوم",
                     "--url", "https://browser2.example.com")
        with mock.patch("sys.stdin",
                        io.StringIO("a-very-long-second-secret-123")):
            code, res, _ = self.run_cli(
                "server-browser", "set-secret", "--relay", "دوم")
        self.assertEqual((code, res["secret_set"]), (0, True))
        _, res, _ = self.run_cli("server-browser", "status",
                                 "--relay", "دوم")
        self.assertTrue(res["secret_set"])
        self.assertEqual(res["relay"]["name"], "دوم")
        _, res, _ = self.run_cli("server-browser", "status")
        self.assertFalse(res["secret_set"])
        self.assertNotIn("a-very-long-second-secret-123", json.dumps(res))

    def test_set_records_the_relay_name_and_rejects_unknown_relays(self):
        self.run_cli("server-browser", "relay-add", "--name", "دوم",
                     "--url", "https://browser2.example.com")
        code, res, _ = self.run_cli(
            "server-browser", "set", "--session-id", "s-9", "--relay", "دوم")
        self.assertEqual(code, 0)
        self.assertEqual(res["server_browser"]["relay_name"], "دوم")
        code, _, err = self.run_cli(
            "server-browser", "set", "--session-id", "s-10",
            "--relay", "نیست")
        self.assertEqual(code, 2)
        self.assertIn("unknown relay", err["error"])

    def test_removing_the_sessions_relay_clears_the_session(self):
        self.run_cli("server-browser", "relay-add", "--name", "دوم",
                     "--url", "https://browser2.example.com")
        self.run_cli("server-browser", "set", "--session-id", "s-9",
                     "--relay", "دوم")
        self.run_cli("server-browser", "relay-remove", "--name", "دوم")
        st = tg.load_state()
        self.assertIsNone(st["server_browser"]["session_id"])

    def test_config_set_relay_url_is_rejected_for_relays(self):
        code, _, err = self.run_cli("config", "set", "relays", "[]")
        self.assertEqual(code, 2)
        self.assertIn("server-browser relay-add", err["error"])

    def test_config_set_relay_url_keeps_the_first_relay_in_step(self):
        self.run_cli("server-browser", "relay-add", "--name", "دوم",
                     "--url", "https://browser2.example.com")
        code, res, _ = self.run_cli(
            "config", "set", "relay_url", "https://browser3.example.com")
        self.assertEqual(code, 0)
        self.assertEqual(res["config"]["relay_url"],
                         "https://browser3.example.com")
        _, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual(res["relays"][0]["relay_url"],
                         "https://browser3.example.com")


class _RelayHandler(BaseHTTPRequestHandler):
    seen = []
    closed_sessions = set()

    def log_message(self, *a):
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        _RelayHandler.seen.append(
            (self.server.server_address[1],
             self.headers.get("Authorization"), self.path, body))
        if self.command == "POST" and self.path.endswith("/close"):
            _RelayHandler.closed_sessions.add(self.path.split("/")[2])
        if self.command == "GET" and self.path.startswith("/sessions/") \
                and self.path.split("/")[2] in _RelayHandler.closed_sessions:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error": "session not found"}')
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok": true}')

    do_GET = _handle
    do_POST = _handle


class TestRelaySelection(W):
    def setUp(self):
        super().setUp()
        self.servers = []
        self.ports = []
        for _ in range(2):
            server = ThreadingHTTPServer(("127.0.0.1", 0), _RelayHandler)
            self.servers.append(server)
            self.ports.append(server.server_address[1])
            threading.Thread(target=server.serve_forever,
                             daemon=True).start()
        _RelayHandler.seen.clear()
        _RelayHandler.closed_sessions.clear()

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        super().tearDown()

    def _add_relay(self, name, port, secret):
        self.run_cli("server-browser", "relay-add", "--name", name,
                     "--url", f"http://127.0.0.1:{port}")
        with mock.patch("sys.stdin", io.StringIO(secret)):
            self.run_cli("server-browser", "set-secret", "--relay", name)

    def test_call_with_relay_reaches_that_relay_with_its_secret(self):
        self._add_relay("یک", self.ports[0], "a-very-long-first-secret-1")
        self._add_relay("دو", self.ports[1], "a-very-long-second-secret-2")
        code, res, _ = self.run_cli(
            "server-browser", "call", "--relay", "دو",
            "--method", "GET", "--path", "/health")
        self.assertEqual(code, 0)
        self.assertEqual(len(_RelayHandler.seen), 1)
        port, auth, path, _ = _RelayHandler.seen[0]
        self.assertEqual(port, self.ports[1])
        self.assertEqual(auth, "Bearer a-very-long-second-secret-2")
        self.assertEqual(path, "/health")

    def test_call_without_relay_uses_the_first_relay(self):
        self._add_relay("یک", self.ports[0], "a-very-long-first-secret-1")
        self._add_relay("دو", self.ports[1], "a-very-long-second-secret-2")
        code, res, _ = self.run_cli(
            "server-browser", "call", "--method", "GET", "--path", "/health")
        self.assertEqual(code, 0)
        port, auth, _, _ = _RelayHandler.seen[0]
        self.assertEqual(port, self.ports[0])
        self.assertEqual(auth, "Bearer a-very-long-first-secret-1")

    def test_call_with_an_unknown_relay_is_an_error(self):
        code, _, err = self.run_cli(
            "server-browser", "call", "--relay", "نیست",
            "--method", "GET", "--path", "/health")
        self.assertEqual(code, 2)
        self.assertIn("unknown relay", err["error"])


class TestCountryResolver(unittest.TestCase):
    def test_persian_and_english_names(self):
        self.assertEqual(tg._resolve_country("آمریکا"), "us")
        self.assertEqual(tg._resolve_country("امریکا"), "us")
        self.assertEqual(tg._resolve_country("United States"), "us")
        self.assertEqual(tg._resolve_country("آلمان"), "de")
        self.assertEqual(tg._resolve_country("بریتانیا"), "gb")
        self.assertEqual(tg._resolve_country("انگلیس"), "gb")
        self.assertEqual(tg._resolve_country("ژاپن"), "jp")

    def test_zwnj_and_hamza_variants_match(self):
        # «کرهٔ جنوبی» (hamza above) and «کره جنوبی» (plain space) both work.
        self.assertEqual(tg._resolve_country("کرهٔ جنوبی"), "kr")
        self.assertEqual(tg._resolve_country("کره جنوبی"), "kr")

    def test_two_letter_code_is_accepted_directly(self):
        self.assertEqual(tg._resolve_country("us"), "us")
        self.assertEqual(tg._resolve_country("US"), "us")
        self.assertEqual(tg._resolve_country("jp"), "jp")

    def test_any_country_returns_none(self):
        self.assertIsNone(tg._resolve_country("هر کشور"))
        self.assertIsNone(tg._resolve_country("تصادفی"))
        self.assertIsNone(tg._resolve_country("any"))

    def test_unknown_country_raises(self):
        with self.assertRaises(ValueError):
            tg._resolve_country("ناموجود")

    def test_table_covers_about_forty_countries(self):
        with open(os.path.join(ROOT, "connectors", "telegram", "data",
                               "countries.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        codes = [c["code"] for c in data["countries"]]
        self.assertGreaterEqual(len(codes), 40)
        self.assertEqual(len(codes), len(set(codes)))
        for code in codes:
            self.assertEqual(len(code), 2)
            self.assertTrue(code.islower())


class TestCountryResolverCli(W):
    def test_resolve_country_cli(self):
        code, res, _ = self.run_cli(
            "notte-browser", "resolve-country", "آمریکا")
        self.assertEqual((code, res["code"]), (0, "us"))
        code, res, _ = self.run_cli(
            "notte-browser", "resolve-country", "هر کشور")
        self.assertEqual((code, res["code"]), (0, None))
        code, _, err = self.run_cli(
            "notte-browser", "resolve-country", "ناموجود")
        self.assertEqual(code, 2)
        self.assertIn("unknown country", err["error"])


class TestNotteBrowserCli(W):
    def test_status_set_clear_round_trip_without_the_viewer_url(self):
        code, res, _ = self.run_cli("notte-browser", "status")
        self.assertEqual((code, res["open"]), (0, False))
        code, res, _ = self.run_cli(
            "notte-browser", "set", "--session-id", "n-1",
            "--country", "us", "--url", "https://example.com",
            "--viewer-url", "https://viewer.example.com/s/abc",
            "--chat-id", "111")
        self.assertEqual(code, 0)
        self.assertEqual(res["notte_browser"]["session_id"], "n-1")
        self.assertEqual(res["notte_browser"]["country"], "us")
        self.assertNotIn("viewer_url", res["notte_browser"])
        self.assertNotIn("viewer.example.com", json.dumps(res))
        code, res, _ = self.run_cli("notte-browser", "status")
        self.assertEqual((code, res["open"]), (0, True))
        # The viewer URL stays in state for the native handler to use.
        self.assertEqual(
            tg.load_state()["notte_browser"]["viewer_url"],
            "https://viewer.example.com/s/abc")
        code, res, _ = self.run_cli("notte-browser", "clear")
        self.assertEqual(code, 0)
        self.assertIsNone(res["notte_browser"]["session_id"])
        code, res, _ = self.run_cli("notte-browser", "status")
        self.assertEqual((code, res["open"]), (0, False))

    def test_set_without_session_id_is_a_usage_error(self):
        code, _, err = self.run_cli("notte-browser", "set",
                                    "--country", "us")
        self.assertEqual(code, 2)
        self.assertIn("needs --session-id", err["error"])


class TestActiveBrowser(W):
    def test_set_status_round_trip(self):
        code, res, _ = self.run_cli("active-browser", "status")
        self.assertEqual(code, 0)
        self.assertIsNone(res["active_browser"]["kind"])
        code, res, _ = self.run_cli(
            "active-browser", "set", "--kind", "notte",
            "--notte-mode", "shot")
        self.assertEqual(code, 0)
        self.assertEqual(res["active_browser"],
                         {"kind": "notte", "relay_name": None,
                          "notte_mode": "shot"})
        code, res, _ = self.run_cli("active-browser", "status")
        self.assertEqual(res["active_browser"]["kind"], "notte")

    def test_set_rejects_an_unknown_relay_and_a_wrong_notte_mode(self):
        code, _, err = self.run_cli(
            "active-browser", "set", "--kind", "server",
            "--relay", "نیست")
        self.assertEqual(code, 2)
        self.assertIn("unknown relay", err["error"])
        code, _, err = self.run_cli(
            "active-browser", "set", "--kind", "server",
            "--notte-mode", "shot")
        self.assertEqual(code, 2)
        self.assertIn("--notte-mode only applies", err["error"])

    def test_menu_shows_openmebrowser_for_notte_alone(self):
        self.assertEqual(
            [c["command"] for c in tg._effective_bot_commands(
                {"config": {}})],
            [c["command"] for c in tg.BOT_COMMANDS])
        self.assertEqual(
            len(tg._effective_bot_commands(
                {"config": {"notte_configured": True}})), 18)
        self.assertIn(
            "openmebrowser",
            [c["command"] for c in tg._effective_bot_commands(
                {"config": {"notte_configured": True}})])


class TestNativeRouting(W):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _RelayHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        _RelayHandler.seen.clear()
        _RelayHandler.closed_sessions.clear()
        self.pair()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _tap(self, text):
        self._uid = getattr(self, "_uid", 10) + 1
        self.fake.updates.append(msg(self._uid, 111, text))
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

    def _sent_texts(self):
        return [s.get("text") or "" for s in self.fake.sent]

    def _configure_relay(self, scheme="https"):
        self.run_cli("config", "set", "relay_url",
                     f"{scheme}://127.0.0.1:{self.port}")
        with mock.patch("sys.stdin",
                        io.StringIO("a-very-long-test-secret-123")):
            self.run_cli("server-browser", "set-secret")

    def _open_relay_session(self):
        self.run_cli("server-browser", "set", "--session-id", "s-1",
                     "--token", "tok", "--url", "https://example.com",
                     "--title", "Example", "--control", "muse",
                     "--chat-id", "111")

    def test_muse_kind_says_there_is_no_web_app(self):
        self.run_cli("browser", "set", "--task-id", "task-1",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "muse")
        code, res = self._tap("/openmebrowser")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self._sent_button_url())
        self.assertTrue(any("وب‌اپ نداره" in t for t in self._sent_texts()))
        code, res = self._tap("/closemebrowser")
        self.assertEqual(code, 0)
        # Single open Muse browser closes directly: its record is
        # cleared and the line says so honestly.
        self.assertIsNone(tg.load_state()["browser"]["task_id"])
        self.assertTrue(any("از فهرست بازها برداشته شد" in t
                            for t in self._sent_texts()))

    def test_notte_shot_open_sends_the_viewer_button(self):
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us",
                     "--viewer-url", "https://viewer.example.com/s/abc",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "shot")
        code, res = self._tap("/openmebrowser")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertEqual(self._sent_button_url(),
                         "https://viewer.example.com/s/abc")
        self.assertTrue(any("مرورگر Notte بازه" in t
                            for t in self._sent_texts()))

    def test_notte_shot_open_without_a_session_says_it_is_not_open(self):
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "shot")
        code, res = self._tap("/openmebrowser")
        self.assertEqual(code, 0)
        self.assertIsNone(self._sent_button_url())
        self.assertTrue(any("تنظیم نشده" in t or "باز نیست" in t for t in self._sent_texts()))

    def test_notte_shot_close_wakes_muse_and_keeps_the_record(self):
        # Row 79: the watchman cannot stop a Notte session, so the
        # tap acks honestly, clears NOTHING, and wakes Muse with
        # the session to stop+verify. Claiming «بسته شد» here was
        # the owner's live bug.
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us",
                     "--viewer-url", "https://viewer.example.com/s/abc",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "shot")
        code, res = self._tap("/closemebrowser")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "messages")
        m = res["messages"][0]
        self.assertEqual(m["owner_command"], "closemebrowser_notte")
        self.assertEqual(m["notte_close"]["session_id"], "n-1")
        self.assertEqual(m["notte_close"]["mode"], "shot")
        self.assertNotIn("viewer", str(m["notte_close"]))
        self.assertEqual(tg.load_state()["notte_browser"]["session_id"],
                         "n-1")
        self.assertTrue(any("دارم مرورگر Notte رو می‌بندم" in t
                            for t in self._sent_texts()))
        self.assertFalse(any("بسته شد" in t for t in self._sent_texts()))

    def test_notte_shot_close_without_a_session_says_nothing_to_close(self):
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "shot")
        code, res = self._tap("/closemebrowser")
        self.assertEqual(code, 0)
        self.assertTrue(any("تنظیم نشده" in t or "چیزی برای بستن نیست" in t
                            for t in self._sent_texts()))

    def _sent_button_text(self):
        for sent in self.fake.sent:
            markup = sent.get("reply_markup") or {}
            for row in markup.get("inline_keyboard") or []:
                for btn in row:
                    if "web_app" in btn:
                        return btn.get("text")
        return None


    def _alive(self):
        # Row 42: /openmebrowser checks session liveness on the relay
        # before sending the button. The fake relay here is plain http
        # behind an https URL (for the WebApp button), so stub that one
        # GET as alive; everything else goes through for real.
        real = tg._relay_request
        def fake(st, method, path, **kw):
            if method == "GET" and path.startswith("/sessions/"):
                return 200, {"ok": True}
            return real(st, method, path, **kw)
        return mock.patch.object(tg, "_relay_request", fake)

    def test_server_open_sends_the_server_button(self):
        self._configure_relay()
        self._open_relay_session()
        self.run_cli("active-browser", "set", "--kind", "server")
        with self._alive():
            code, res = self._tap("/openmebrowser")
        self.assertEqual(code, 0)
        self.assertEqual(self._sent_button_text(), "🌐 مرورگر سرور")
        self.assertEqual(
            self._sent_button_url(),
            f"https://127.0.0.1:{self.port}/app/?s=s-1&t=tok")
        self.assertTrue(any("مرورگر سرور بازه" in t
                            for t in self._sent_texts()))

    def test_server_close_says_the_server_browser_is_closed(self):
        self._configure_relay(scheme="http")
        self._open_relay_session()
        self.run_cli("active-browser", "set", "--kind", "server")
        code, res = self._tap("/closemebrowser")
        self.assertEqual(code, 0)
        self.assertIsNone(tg.load_state()["server_browser"]["session_id"])
        self.assertTrue(any("مرورگر سرور بسته شد ✅" in t
                            for t in self._sent_texts()))

    def test_notte_live_open_sends_the_notte_button_not_the_server_one(self):
        # Row 37: the relay session IS the Notte session — same
        # session_id/token — but the button must name Notte, not the
        # own-server browser.
        self._configure_relay()
        self._open_relay_session()
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us",
                     "--viewer-url", "https://viewer.example.com/s/abc",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "live")
        with self._alive():
            code, res = self._tap("/openmebrowser")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertEqual(self._sent_button_text(), "☁️ مرورگر Notte")
        self.assertEqual(
            self._sent_button_url(),
            f"https://127.0.0.1:{self.port}/app/?s=s-1&t=tok")
        self.assertTrue(any("مرورگر Notte بازه" in t
                            for t in self._sent_texts()))
        self.assertFalse(any("مرورگر سرور" in t
                             for t in self._sent_texts()))

    def test_notte_live_open_without_a_session_says_notte_is_not_open(self):
        self._configure_relay()
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "live")
        code, res = self._tap("/openmebrowser")
        self.assertEqual(code, 0)
        self.assertIsNone(self._sent_button_url())
        self.assertTrue(any("مرورگری باز نیست" in t
                            for t in self._sent_texts()))

    def test_notte_live_close_wakes_muse_and_keeps_records(self):
        # Row 79 (live): same wake — the relay close alone does not
        # stop the cloud session, so neither record is cleared and
        # nothing claims closed until Muse stops+verifies via API.
        self._configure_relay(scheme="http")
        self._open_relay_session()
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us",
                     "--viewer-url", "https://viewer.example.com/s/abc",
                     "--chat-id", "111")
        self.run_cli("active-browser", "set", "--kind", "notte",
                     "--notte-mode", "live")
        code, res = self._tap("/closemebrowser")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "messages")
        m = res["messages"][0]
        self.assertEqual(m["owner_command"], "closemebrowser_notte")
        self.assertEqual(m["notte_close"]["session_id"], "n-1")
        self.assertEqual(m["notte_close"]["mode"], "live")
        self.assertEqual(m["notte_close"]["relay_session_id"], "s-1")
        st = tg.load_state()
        # Multi-browser: the Notte-live relay session lives in its
        # own slot; the own-server slot is untouched (empty here).
        self.assertEqual(st["notte_live_browser"]["session_id"], "s-1")
        self.assertIsNone(st["server_browser"]["session_id"])
        self.assertEqual(st["notte_browser"]["session_id"], "n-1")
        self.assertTrue(any("دارم مرورگر Notte رو می‌بندم" in t
                            for t in self._sent_texts()))
        self.assertFalse(any("بسته شد" in t for t in self._sent_texts()))


    def test_server_kind_uses_the_sessions_relay(self):
        # Two relays: the session lives on the second one, so the button
        # must carry the second relay's URL, not the default's.
        self._configure_relay()
        second = ThreadingHTTPServer(("127.0.0.1", 0), _RelayHandler)
        port2 = second.server_address[1]
        threading.Thread(target=second.serve_forever,
                         daemon=True).start()
        try:
            self.run_cli("server-browser", "relay-add", "--name", "دوم",
                         "--url", f"https://127.0.0.1:{port2}")
            with mock.patch("sys.stdin",
                            io.StringIO("a-very-long-second-secret-1")):
                self.run_cli("server-browser", "set-secret",
                             "--relay", "دوم")
            self.run_cli("server-browser", "set", "--session-id", "s-2",
                         "--token", "tok2", "--url", "https://example.com",
                         "--relay", "دوم")
            self.run_cli("active-browser", "set", "--kind", "server",
                         "--relay", "دوم")
            with self._alive():
                code, res = self._tap("/openmebrowser")
            self.assertEqual(code, 0)
            self.assertEqual(
                self._sent_button_url(),
                f"https://127.0.0.1:{port2}/app/?s=s-2&t=tok2")
        finally:
            second.shutdown()
            second.server_close()


class TestNotteLiveDurations(W):
    """Row 38: the Notte-live durations in the skill and the guide must
    be the ones Notte actually accepts (15/15, verified live) — never
    the 120/30 the old text asked for."""

    def test_skill_uses_the_verified_live_durations(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn("--max-duration 15 --idle-timeout 15", skill)
        self.assertNotIn("--max-duration 120", skill)
        self.assertNotIn("--idle-timeout 30", skill)
        self.assertIn("جلسه فقط ۱۵ دقیقه‌ست", skill)

    def test_notte_guide_uses_the_verified_live_durations(self):
        guide = read("connectors", "telegram", "docs",
                     "notte-browser-setup.md")
        self.assertIn("--max-duration 15", guide)
        self.assertIn("--idle-timeout 15", guide)
        self.assertNotIn("120 minutes", guide)
        self.assertNotIn("30-minute idle timeout", guide)


class TestRename(W):
    def test_old_live_browser_name_is_gone_from_user_facing_text(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertNotIn("مرورگر زنده", skill)
        self.assertIn("مرورگر سرور", skill)
        # The old name survives only as the recognised alias in the
        # live-mode "When" line — never as a button or label.
        self.assertNotIn("🌐 مرورگر روی سرور خودت", skill)
        code = read("connectors", "telegram", "bin", "telegram.py")
        self.assertNotIn("🌐 مرورگر زنده", code)
        self.assertNotIn("مرورگر روی سرور خودت", code)
        guide = read("connectors", "telegram", "docs",
                     "server-browser-setup.md")
        self.assertNotIn("مرورگر زنده", guide)
        self.assertNotIn("مرورگر روی سرور خودت", guide)

    def test_browser_picker_has_three_buttons_for_configured_providers(self):
        skill = read("connectors", "telegram", "SKILL.md")
        for needle in ("📸 مرورگر میوز", "🌐 مرورگر سرور",
                       "☁️ مرورگر Notte", "brwmode:shot", "brwmode:live",
                       "brwmode:notte", "brwmode:relay:",
                       "کشور مورد نظر برای مرورگر را انتخاب کنید",
                       "notte-browser resolve-country",
                       "connectors/telegram/docs/notte-browser-setup.md"):
            self.assertIn(needle, skill, needle)

    def test_install_text_has_three_browser_options(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn("🌐 مرورگر — سه حالت داری:", skill)
        self.assertIn("۳. مرورگر Notte (اگه کلید API داری)", skill)

    def test_notte_setup_doc_exists_and_covers_costs_and_limits(self):
        guide = read("connectors", "telegram", "docs",
                     "notte-browser-setup.md")
        for needle in ("console.notte.cc", "$10", "24 hours",
                       "idle timeout", "notte_configured", "viewer_url",
                       "cdp_url"):
            self.assertIn(needle, guide, needle)

    def test_server_setup_doc_covers_multi_relay(self):
        guide = read("connectors", "telegram", "docs",
                     "server-browser-setup.md")
        for needle in ("relay-add", "relay-list", "relay-remove",
                       "set-secret --relay", "More than one server"):
            self.assertIn(needle, guide, needle)


if __name__ == "__main__":
    unittest.main()
