"""Multi-browser simultaneous (owner order 2026-12-12 ~15:55/15:57):
all three browsers (Notte, own-server, Muse) can stay open at once
with no limit; opening one never closes another. /closemebrowser
lists ONLY the browsers actually open plus all-close; with one open
it closes directly, with none it says so honestly. /openmebrowser
asks which to enter when several are open."""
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


def cb_update(uid, chat, data, sender=None, message_id=50):
    if sender is None:
        sender = chat
    return {
        "update_id": uid,
        "callback_query": {
            "id": f"cq-{uid}",
            "from": {"id": sender, "first_name": "Ali"},
            "message": {
                "message_id": message_id,
                "chat": {"id": chat, "type": "private"},
                "date": 1700000000,
                "text": "choice",
            },
            "data": data,
        },
    }


class _Relay(BaseHTTPRequestHandler):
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


class MultiCase(W):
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
        self._uid = 10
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

    def _next(self):
        self._uid += 1
        return self._uid

    def _tap(self, text):
        self.fake.updates.append(msg(self._next(), 111, text))
        return self.watch()

    def _cb(self, data, sender=None):
        self.fake.updates.append(
            cb_update(self._next(), 111, data, sender=sender))
        return self.watch()

    def _texts(self):
        return [s.get("text") or "" for s in self.fake.sent]

    def _buttons(self):
        out = []
        for sent in self.fake.sent:
            markup = sent.get("reply_markup") or {}
            for row in markup.get("inline_keyboard") or []:
                out.extend(row)
        return out

    def _open_server(self, sid="s-1"):
        _Relay.sessions[sid] = {"session_id": sid}
        self.run_cli("server-browser", "set", "--session-id", sid,
                     "--token", "tok-s", "--url", "https://example.com",
                     "--chat-id", "111")

    def _open_notte_live(self, relay_sid="n-relay-1"):
        _Relay.sessions[relay_sid] = {"session_id": relay_sid}
        self.run_cli("server-browser", "set", "--slot", "notte",
                     "--session-id", relay_sid, "--token", "tok-n",
                     "--url", "https://example.org", "--chat-id", "111")
        self.run_cli("notte-browser", "set", "--session-id", "n-1",
                     "--country", "us", "--mode", "live",
                     "--viewer-url", "https://viewer.example.com/s/abc",
                     "--chat-id", "111")

    def _open_muse(self):
        self.run_cli("browser", "set", "--task-id", "task-1",
                     "--url", "https://example.net", "--chat-id", "111")

    def _open_all(self):
        self._open_server()
        self._open_notte_live()
        self._open_muse()


class TestCoexistence(MultiCase):
    def test_all_three_open_at_once_no_limit(self):
        self._open_all()
        st = tg.load_state()
        self.assertEqual(tg._open_browsers(st),
                         ["notte", "server", "muse"])
        self.assertEqual(st["server_browser"]["session_id"], "s-1")
        self.assertEqual(st["notte_live_browser"]["session_id"],
                         "n-relay-1")
        self.assertEqual(st["notte_browser"]["session_id"], "n-1")
        self.assertEqual(st["browser"]["task_id"], "task-1")
        code, res, _ = self.run_cli("active-browser", "status")
        self.assertEqual(res["open_browsers"],
                         ["notte", "server", "muse"])

    def test_opening_notte_does_not_overwrite_server(self):
        self._open_server()
        self._open_notte_live()
        st = tg.load_state()
        self.assertEqual(st["server_browser"]["session_id"], "s-1")
        self.assertEqual(st["notte_live_browser"]["session_id"],
                         "n-relay-1")

    def test_clearing_one_slot_keeps_the_others(self):
        self._open_all()
        self.run_cli("server-browser", "clear", "--slot", "notte")
        st = tg.load_state()
        self.assertIsNone(st["notte_live_browser"]["session_id"])
        self.assertEqual(st["server_browser"]["session_id"], "s-1")
        self.assertEqual(st["browser"]["task_id"], "task-1")
        self.run_cli("server-browser", "clear")
        st = tg.load_state()
        self.assertIsNone(st["server_browser"]["session_id"])
        self.assertEqual(st["notte_browser"]["session_id"], "n-1")
        self.assertEqual(st["browser"]["task_id"], "task-1")

    def test_legacy_notte_live_record_migrates_to_its_own_slot(self):
        # Pre-3.8.3: the Notte-live relay session lived in the
        # own-server slot. Loading must move it, freeing the server
        # slot, without losing the session or the relay secret.
        self.put_state(
            active_browser={"kind": "notte", "relay_name": None,
                            "notte_mode": "live"},
            notte_browser=dict(tg._blank_notte_browser(),
                               session_id="n-1", country="us"),
            server_browser=dict(tg._blank_server_browser(),
                                session_id="legacy-1", token="tok",
                                secret="a-very-long-test-secret-123"))
        st = tg.load_state()
        self.assertEqual(st["notte_live_browser"]["session_id"],
                         "legacy-1")
        self.assertIsNone(st["server_browser"]["session_id"])
        self.assertEqual(st["server_browser"]["secret"],
                         "a-very-long-test-secret-123")
        self.assertEqual(tg._open_browsers(st), ["notte"])


class TestCloseChoice(MultiCase):
    def test_close_lists_only_open_plus_all(self):
        self._open_server()
        self._open_muse()
        code, res, _ = self._tap("/closemebrowser")
        self.assertEqual((code, res["event"]), (0, "idle"))
        btns = [b for b in self._buttons()
                if (b.get("callback_data") or "").startswith("brwclose:")]
        datas = [b.get("callback_data") for b in btns]
        self.assertEqual(datas, ["brwclose:server", "brwclose:muse",
                                 "brwclose:all"])
        labels = [b.get("text") for b in btns]
        self.assertEqual(labels, ["🌐 مرورگر سرور", "📸 مرورگر میوز",
                                  "❌ همه مرورگرها بسته شوند"])
        # Nothing closed yet — the tap only asked.
        self.assertEqual(tg._open_browsers(tg.load_state()),
                         ["server", "muse"])

    def test_close_choice_tap_closes_only_that_one(self):
        self._open_all()
        self._tap("/closemebrowser")
        code, res, _ = self._cb("brwclose:server")
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertIsNone(st["server_browser"]["session_id"])
        self.assertEqual(st["notte_browser"]["session_id"], "n-1")
        self.assertEqual(st["browser"]["task_id"], "task-1")
        self.assertTrue(any("مرورگر سرور بسته شد ✅" in t
                            for t in self._texts()))
        self.assertIn(("POST", "/sessions/s-1/close"), _Relay.seen)
        self.assertIn(("GET", "/sessions/s-1"), _Relay.seen)

    def test_close_choice_notte_wakes_muse_keeps_others(self):
        self._open_all()
        self._tap("/closemebrowser")
        code, res, _ = self._cb("brwclose:notte")
        self.assertEqual((code, res["event"]), (0, "messages"))
        m = res["messages"][0]
        self.assertEqual(m["owner_command"], "closemebrowser_notte")
        self.assertEqual(m["notte_close"]["session_id"], "n-1")
        self.assertEqual(m["notte_close"]["relay_session_id"],
                         "n-relay-1")
        self.assertEqual(m["notte_close"]["also_close"], [])
        st = tg.load_state()
        self.assertEqual(st["server_browser"]["session_id"], "s-1")
        self.assertEqual(st["browser"]["task_id"], "task-1")
        self.assertFalse(any("بسته شد" in t for t in self._texts()))

    def test_all_close_reports_each_browser(self):
        self._open_server()
        self._open_muse()
        self._tap("/closemebrowser")
        code, res, _ = self._cb("brwclose:all")
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(tg._open_browsers(tg.load_state()), [])
        joined = "\n".join(self._texts())
        self.assertIn("🌐 مرورگر سرور بسته شد ✅", joined)
        self.assertIn("📸 مرورگر میوز از فهرست بازها برداشته شد ✅",
                      joined)

    def test_all_close_partial_failure_and_notte_wake(self):
        self._open_all()
        _Relay.close_lies = True
        self._tap("/closemebrowser")
        code, res, _ = self._cb("brwclose:all")
        self.assertEqual((code, res["event"]), (0, "messages"))
        m = res["messages"][0]
        self.assertEqual(m["owner_command"], "closemebrowser_notte")
        self.assertEqual(m["notte_close"]["also_close"],
                         ["server", "muse"])
        st = tg.load_state()
        # Server close was not verified: record kept, honestly said.
        self.assertEqual(st["server_browser"]["session_id"], "s-1")
        # Muse record cleared; Notte records kept for Muse's stop.
        self.assertIsNone(st["browser"]["task_id"])
        self.assertEqual(st["notte_browser"]["session_id"], "n-1")
        joined = "\n".join(self._texts())
        self.assertIn("هنوز بازه", joined)
        self.assertIn("📸 مرورگر میوز", joined)
        self.assertNotIn("مرورگر سرور بسته شد", joined)
        self.assertNotIn("مرورگر Notte بسته شد", joined)

    def test_none_open_close_is_honest(self):
        code, res, _ = self._tap("/closemebrowser")
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertTrue(any("مرورگری باز نیست" in t
                            for t in self._texts()))

    def test_single_muse_close_clears_record_directly(self):
        self._open_muse()
        code, res, _ = self._tap("/closemebrowser")
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertIsNone(tg.load_state()["browser"]["task_id"])
        self.assertTrue(any("از فهرست بازها برداشته شد" in t
                            for t in self._texts()))

    def test_stale_choice_and_non_owner_tap_do_nothing(self):
        self._open_server()
        self._open_muse()
        code, res, _ = self._cb("brwclose:notte")
        self.assertEqual(res["event"], "idle")
        self.assertEqual(tg._open_browsers(tg.load_state()),
                         ["server", "muse"])
        code, res, _ = self._cb("brwclose:server", sender=999)
        self.assertEqual(res["event"], "idle")
        self.assertEqual(tg.load_state()["server_browser"]["session_id"],
                         "s-1")

    def test_reserved_prefixes_cannot_be_agent_buttons(self):
        for data in ("brwclose:all", "brwopen:server"):
            code, _, err = self.run_cli(
                "send", "--chat-id", "111", "--text", "x",
                "--button", f"Tap|cb:{data}", "--confirm")
            self.assertEqual(code, 2, data)


class TestOpenChoice(MultiCase):
    def test_open_with_several_asks_which(self):
        self._open_all()
        code, res, _ = self._tap("/openmebrowser")
        self.assertEqual((code, res["event"]), (0, "idle"))
        datas = [b.get("callback_data") for b in self._buttons()
                 if (b.get("callback_data") or "").startswith("brwopen:")]
        self.assertEqual(datas, ["brwopen:notte", "brwopen:server",
                                 "brwopen:muse"])

    def test_open_choice_tap_sends_that_browser(self):
        self._open_server()
        self._open_notte_live()
        self._tap("/openmebrowser")
        code, res, _ = self._cb("brwopen:server")
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertIn("مرورگر سرور بازه", self._texts()[-1])
        self.assertNotIn("مرورگر Notte بازه", self._texts()[-1])

    def test_open_none_is_honest(self):
        code, res, _ = self._tap("/openmebrowser")
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertTrue(any("مرورگری باز نیست" in t
                            for t in self._texts()))


class TestDocsTruth(unittest.TestCase):
    def test_no_closes_when_other_opens_text_anywhere(self):
        for parts in (("connectors", "telegram", "SKILL.md"),
                      ("README.md",)):
            text = read(*parts)
            self.assertNotIn("با باز شدن Notte بسته", text)
            self.assertNotIn("Only ONE live session", text)

    def test_skill_carries_multi_browser_rules(self):
        skill = read("connectors", "telegram", "SKILL.md")
        self.assertIn("Several browsers at once", skill)
        self.assertIn("brwclose:", skill)
        self.assertIn("brwopen:", skill)
        self.assertIn("--slot notte", skill)
        self.assertIn("همه مرورگرها بسته شوند", skill)


if __name__ == "__main__":
    unittest.main()


class TestMenuGrouping(unittest.TestCase):
    FULL = ["start", "help", "status", "used", "task", "alarms",
            "browser", "openmebrowser", "closemebrowser", "panel",
            "new", "stop", "clear", "memory", "data", "chats",
            "events", "checkupdate", "pair"]

    def _relay_state(self):
        return {"config": {"relays": [{
            "name": "a", "relay_url": "https://x.example.com",
            "secret": "s"}]}}

    def test_full_menu_grouped_order_en_and_fa(self):
        st = self._relay_state()
        self.assertEqual(
            [c["command"] for c in tg._effective_bot_commands(st)],
            self.FULL)
        self.assertEqual(
            [c["command"] for c in tg._effective_bot_commands_fa(st)],
            self.FULL)

    def test_related_commands_adjacent(self):
        names = self.FULL
        self.assertEqual(names.index("stop") - names.index("new"), 1)
        self.assertEqual(
            [names.index(c) for c in
             ("browser", "openmebrowser", "closemebrowser", "panel")],
            [6, 7, 8, 9])

    def test_base_menu_without_relay_keeps_grouping(self):
        names = [c["command"]
                 for c in tg._effective_bot_commands({"config": {}})]
        self.assertEqual(names, [n for n in self.FULL if n not in
                                 ("openmebrowser", "closemebrowser",
                                  "panel")])

    def test_group_menu_minimal_and_fa_registered(self):
        plan = tg._menu_plan(self._relay_state())
        group = {(e["scope"]["type"], e.get("language_code")):
                 [c["command"] for c in e["commands"]] for e in plan}
        self.assertEqual(group[("all_group_chats", None)],
                         ["start", "status", "help", "pair"])
        self.assertEqual(group[("all_group_chats", "fa")],
                         ["start", "status", "help", "pair"])
        # Every scope carries a Persian (language_code fa) menu.
        self.assertEqual(
            sorted(k for k in group if k[1] == "fa"),
            [("all_group_chats", "fa"), ("all_private_chats", "fa"),
             ("default", "fa")])
