"""Phase 4 browser with screenshots: state, /browser screening, CLI,
callbacks, shot files, and the SKILL.md rules (close rule, no-arg open,
passwords never through chat)."""
import os
import time
import unittest

from test_telegram import tg, msg, skill_docs_text
from test_watch import W
from test_c1_callbacks_menu import cb_update

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
    if parts[-1:] == ("SKILL.md",):
        return skill_docs_text()
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


class TestBrowserState(W):
    def test_old_state_without_browser_key_gets_blank_browser(self):
        with tg.state_lock():
            st = tg.load_state()
            st.pop("browser", None)
            tg.save_state(st)
        st = tg.load_state()
        self.assertEqual(st["browser"], tg._blank_browser())
        self.assertIsNone(st["browser"]["task_id"])

    def test_malformed_browser_fields_are_reset(self):
        raw = tg._blank_state()
        raw["browser"] = {"task_id": 123, "url": ["x"], "title": 5,
                          "opened_at": "soon", "last_shot_at": {},
                          "chat_id": "111"}
        issues = []
        st = tg._normalize_state(raw, issues)
        self.assertEqual(st["browser"], tg._blank_browser())
        self.assertIn("browser.task_id", issues)
        self.assertIn("browser.url", issues)
        self.assertIn("browser.chat_id", issues)

    def test_valid_browser_state_survives_normalize(self):
        raw = tg._blank_state()
        raw["browser"] = {"task_id": "task-1", "url": "https://example.com",
                          "title": "Example", "opened_at": 1700000000,
                          "last_shot_at": 1700000100, "chat_id": 111}
        st = tg._normalize_state(raw, [])
        self.assertEqual(st["browser"]["task_id"], "task-1")
        self.assertEqual(st["browser"]["url"], "https://example.com")
        self.assertEqual(st["browser"]["chat_id"], 111)


class TestBrowserCommand(W):
    def test_browser_wakes_muse_in_owner_private_chat_even_with_no_session(self):
        # The no-arg rule: /browser OPENS a session when none is open, so the
        # watchman must wake Muse even with a blank browser key — it must
        # never answer "no browser is open" by itself.
        self.pair()
        st = tg.load_state()
        self.assertIsNone(st["browser"]["task_id"])
        self.fake.updates.append(msg(10, 111, "/browser"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["owner_command"], "browser")
        self.assertTrue(res["messages"][0]["from_owner"])

    def test_browser_is_ignored_in_groups_and_for_non_owners(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.fake.updates += [
            msg(10, -100, "/browser", sender=111),              # owner in group -> blocked
            msg(11, -100, "/browser", sender=999),              # non-owner in everyone group -> blocked
            msg(12, -100, "/muse /browser", sender=999),        # still non-owner, no owner_command
        ]
        _, res, _ = self.watch()
        if res["event"] == "messages":
            self.assertFalse(any(m.get("owner_command") == "browser" for m in res["messages"]))
            self.assertEqual([m["update_id"] for m in res["messages"]], [12])
        else:
            self.assertEqual(res["event"], "idle")

    def test_match_owner_cmd_recognises_browser(self):
        self.assertEqual(tg._match_owner_cmd("/browser", "museaimsr_bot"), ("browser", None))
        self.assertEqual(tg._match_owner_cmd("/browser@museaimsr_bot", "museaimsr_bot"),
                         ("browser", None))
        self.assertEqual(tg._match_owner_cmd("/browser@otherbot", "museaimsr_bot"),
                         (None, None))
        # Only a bare /browser matches the command: "/browser close" arrives
        # as plain text for the agent to interpret, like any owner message.
        self.assertEqual(tg._match_owner_cmd("/browser close", "museaimsr_bot"),
                         (None, None))

    def test_bot_menu_includes_browser(self):
        names = [c["command"] for c in tg.BOT_COMMANDS]
        self.assertIn("browser", names)
        self.assertEqual(len(names), 16)
        self.assertEqual(len(set(names)), len(names))


class TestBrowserCli(W):
    def test_status_set_clear_round_trip(self):
        code, res, _ = self.run_cli("browser", "status")
        self.assertEqual((code, res["open"]), (0, False))
        self.assertIsNone(res["browser"]["task_id"])
        code, res, _ = self.run_cli("browser", "set", "--task-id", "task-9",
                                    "--url", "https://example.com",
                                    "--title", "Example", "--chat-id", "111")
        self.assertEqual(code, 0)
        self.assertEqual(res["browser"]["task_id"], "task-9")
        self.assertEqual(res["browser"]["url"], "https://example.com")
        self.assertEqual(res["browser"]["chat_id"], 111)
        self.assertIsNotNone(res["browser"]["opened_at"])
        code, res, _ = self.run_cli("browser", "status")
        self.assertEqual((code, res["open"], res["browser"]["task_id"]),
                         (0, True, "task-9"))
        code, res, _ = self.run_cli("browser", "clear")
        self.assertEqual(code, 0)
        self.assertEqual(res["browser"], tg._blank_browser())
        code, res, _ = self.run_cli("browser", "status")
        self.assertEqual((code, res["open"]), (0, False))

    def test_set_without_task_id_is_a_usage_error(self):
        code, _, err = self.run_cli("browser", "set", "--url", "https://example.com")
        self.assertEqual(code, 2)
        self.assertIn("browser set needs --task-id", err["error"])

    def test_set_keeps_opened_at_when_updating_the_same_session(self):
        self.run_cli("browser", "set", "--task-id", "task-9")
        _, first, _ = self.run_cli("browser", "status")
        opened = first["browser"]["opened_at"]
        self.run_cli("browser", "set", "--task-id", "task-9",
                     "--url", "https://example.com")
        _, second, _ = self.run_cli("browser", "status")
        self.assertEqual(second["browser"]["opened_at"], opened)
        self.assertEqual(second["browser"]["url"], "https://example.com")


class TestBrowserCallbacks(W):
    def test_brw_tap_is_delivered_to_the_agent(self):
        self.pair()
        kb = [[{"text": "آره، تازه باز کن", "callback_data": "brw:1"}]]
        self.fake.updates.append(
            cb_update(10, 111, "brw:1", buttons=kb, cb_id="cq-brw"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["callback"]["data"], "brw:1")

    def test_brw_tap_from_a_non_owner_is_rejected(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        kb = [[{"text": "X", "callback_data": "brw:1"}]]
        self.fake.updates.append(
            cb_update(10, -100, "brw:1", sender=999, buttons=kb, cb_id="cq-brw2"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")


class TestBrowserShots(W):
    def test_shots_folder_is_sendable_but_hidden_paths_are_not(self):
        shots = tg.browser_shots_dir()
        os.makedirs(shots, exist_ok=True)
        shot = os.path.join(shots, "shot-1.jpg")
        with open(shot, "wb") as fh:
            fh.write(b"\xff\xd8\xff" + b"x" * 100)
        self.assertEqual(tg.safe_file(shot, tg.PHOTO_MAX), os.path.realpath(shot))
        # The browser's raw snapshot path is hidden (.hatch-browser), so it
        # can never be sent directly — the copy step is required, not optional.
        hidden = os.path.join(self.ws, ".hatch-browser", "snapshots", "t",
                              "look.0.jpg")
        os.makedirs(os.path.dirname(hidden), exist_ok=True)
        with open(hidden, "wb") as fh:
            fh.write(b"\xff\xd8\xff" + b"x" * 100)
        with self.assertRaises(tg.CliError):
            tg.safe_file(hidden, tg.PHOTO_MAX)

    def test_prune_keeps_only_the_newest_twenty_shots(self):
        d = os.path.join(self.tmp, "shots")
        os.makedirs(d)
        now = time.time()
        for i in range(25):
            p = os.path.join(d, f"shot-{i:02d}.jpg")
            with open(p, "wb") as fh:
                fh.write(b"x")
            os.utime(p, (now + i, now + i))
        removed = tg._prune_browser_shots(d)
        self.assertEqual(removed, 5)
        remaining = sorted(os.listdir(d))
        self.assertEqual(len(remaining), 20)
        self.assertNotIn("shot-00.jpg", remaining)
        self.assertIn("shot-24.jpg", remaining)


class TestBrowserDocs(unittest.TestCase):
    def setUp(self):
        self.skill = read("connectors", "telegram", "SKILL.md")

    def test_browser_section_covers_no_arg_open_close_rule_and_passwords(self):
        for needle in (
                "Never just say no browser is open",
                "do NOT close the browser until the owner orders it",
                "run `browser clear`, and tell the owner it is closed",
                "do NOT ask for a password and do NOT accept one typed in chat",
                "Copy the latest shot to `~/workspace/browser-shots/`",
                "۱. مرورگر میوز (پیش‌فرض) رایگان",
                "۲. مرورگر سرور (اگه سرور داری) نیاز به سرور"):
            self.assertIn(needle, self.skill, needle)


if __name__ == "__main__":
    import unittest
    unittest.main()
