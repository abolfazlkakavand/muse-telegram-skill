"""v3.9.47: main bot must be as fast as file bot in dual-bot installs.

Field evidence 2026-12-15: file greeting ack 1.8-3.8s, main greeting
ack 31s then redelivered at 66s. Causes: (1) a 120s foreground hot
hold for one bot blocks the other bot's wake in the shared side-chat
queue; (2) main session handled=63 snoozed to 72 still carried
should_rotate=true on plain greetings; (3) every main watch restart
ran panel/update housekeeping before its first getUpdates.
"""
import json
import os
import pathlib
import unittest

from test_telegram import tg, msg
from test_watch import W

ROOT = pathlib.Path(__file__).parents[1]
SRC = (ROOT / "connectors/telegram/bin/telegram.py").read_text()
SKILL = (ROOT / "connectors/telegram/SKILL.md").read_text()
OWNER = 111


class TestMainFastPath(W):
    def _configure_file_bot(self):
        d = pathlib.Path(tg._bot_state_dir("file"))
        d.mkdir(parents=True, exist_ok=True)
        (d / "state.json").write_text(json.dumps(
            {"allowed_chats": [OWNER], "owners": [OWNER]}))

    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.47")
        self.assertIn("3.9.47", tg.RELEASE_NOTES_FA)

    def test_dual_bot_plain_no_foreground_hold(self):
        self.pair()
        self._configure_file_bot()
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        self.assertIn("PLAIN dual-bot fast path", res["next"])
        self.assertIn("background watch", res["next"])
        self.assertIn("END TURN", res["next"])
        self.assertIn("No foreground hot hold", res["next"])
        self.assertNotIn("foreground watch 120s", res["next"])

    def test_single_bot_plain_keeps_hot_hold(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        _, res, _ = self.watch()
        self.assertIn("PLAIN fast path", res["next"])
        self.assertIn("foreground watch 120s", res["next"])

    def test_snoozed_rotation_plain_greeting_no_should_rotate(self):
        self.pair()
        self._configure_file_bot()
        with tg.state_lock():
            st = tg.load_state()
            st["session"] = {"id": "t", "handled": 63}
            st["rotation_prompt"] = {
                "state": "snoozed", "remind_at_handled": 72,
                "memory_mode": None, "prompt_id": None,
                "warned_at_handled": None}
            tg.save_state(st)
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        _, res, _ = self.watch()
        self.assertNotIn("should_rotate", res["session"])
        self.assertNotIn("should_warn", res["session"])
        self.assertNotIn("read_references", res)
        self.assertIn("PLAIN dual-bot fast path", res["next"])

    def test_housekeeping_seeded_so_first_poll_first(self):
        self.assertIn('housekeeping_at = {"polls": _hk0', SRC)
        self.assertIn('"panel": _hk0', SRC)

    def test_skill_dual_bot_rule(self):
        self.assertIn("Dual-bot installs never hot-hold", SKILL)
        self.assertIn("background watches for BOTH bots", SKILL)


if __name__ == "__main__":
    unittest.main()
