"""Phase 4 /alarms: separate /alarms command and one-row button pairs."""
import os
import re
import unittest
from datetime import datetime
from unittest import mock
from zoneinfo import ZoneInfo

from test_telegram import tg, msg
from test_watch import W


class TestAlarmsCommand(W):
    def test_alarms_wakes_muse_in_owner_private_chat(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "/alarms"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["owner_command"], "alarms")
        self.assertTrue(res["messages"][0]["from_owner"])
        self.assertFalse(res["session"]["should_rotate"])

    def test_alarms_is_ignored_in_groups_and_for_non_owners(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.fake.updates += [
            msg(10, -100, "/alarms", sender=111),              # owner in group -> blocked
            msg(11, -100, "/alarms", sender=999),              # non-owner in everyone group -> blocked
            msg(12, -100, "/muse /alarms", sender=999),        # still non-owner, no owner_command
        ]
        _, res, _ = self.watch()
        if res["event"] == "messages":
            self.assertFalse(any(m.get("owner_command") == "alarms" for m in res["messages"]))
            self.assertEqual([m["update_id"] for m in res["messages"]], [12])
        else:
            self.assertEqual(res["event"], "idle")

    def test_match_owner_cmd_recognises_alarms(self):
        self.assertEqual(tg._match_owner_cmd("/alarms", "museaimsr_bot"), ("alarms", None))
        self.assertEqual(tg._match_owner_cmd("/alarms@museaimsr_bot", "museaimsr_bot"),
                         ("alarms", None))
        self.assertEqual(tg._match_owner_cmd("/alarms@otherbot", "museaimsr_bot"),
                         (None, None))
        self.assertEqual(tg._match_owner_cmd("/alarms extra", "museaimsr_bot"),
                         (None, None))

    def test_bot_menu_includes_alarms(self):
        names = [c["command"] for c in tg.BOT_COMMANDS]
        self.assertIn("alarms", names)
        self.assertEqual(len(names), 14)
        self.assertEqual(len(set(names)), len(names))


class TestButtonRows(W):
    def test_button_row_groups_two_buttons_in_one_row(self):
        kb = tg._buttons(
            None, ["❌ حذف|cb:alarm_del:abc ; ✏️ تغییر|cb:alarm_edit:abc"])
        self.assertEqual(kb, {"inline_keyboard": [[
            {"text": "❌ حذف", "callback_data": "alarm_del:abc"},
            {"text": "✏️ تغییر", "callback_data": "alarm_edit:abc"}]]})

    def test_buttons_mixes_single_rows_and_row_specs(self):
        kb = tg._buttons(["First|cb:one"], ["A|cb:a ; B|cb:b"])
        self.assertEqual(kb["inline_keyboard"][0],
                         [{"text": "First", "callback_data": "one"}])
        self.assertEqual(kb["inline_keyboard"][1], [
            {"text": "A", "callback_data": "a"},
            {"text": "B", "callback_data": "b"}])

    def test_button_row_rejects_more_than_eight_buttons(self):
        row = " ; ".join(f"B{i}|cb:b{i}" for i in range(9))
        with self.assertRaises(tg.CliError):
            tg._buttons(None, [row])

    def test_button_row_rejects_long_callback_and_empty_row(self):
        with self.assertRaises(tg.CliError):
            tg._buttons(None, ["X|cb:" + "ب" * 33])
        with self.assertRaises(tg.CliError):
            tg._buttons(None, [" ; "])
        with self.assertRaises(tg.CliError):
            tg._buttons(None, [])

    def test_button_row_allows_url_buttons(self):
        kb = tg._buttons(
            None, ["Docs|https://example.com ; Help|https://example.org"])
        self.assertEqual(kb["inline_keyboard"][0][0]["url"],
                         "https://example.com")
        self.assertEqual(kb["inline_keyboard"][0][1]["url"],
                         "https://example.org")

    def test_send_with_button_row_sends_one_row_and_previews_both(self):
        self.pair()
        code_prev, prev, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", "pick",
            "--button-row", "❌ حذف|cb:alarm_del:abc ; ✏️ تغییر|cb:alarm_edit:abc")
        self.assertEqual(code_prev, 3)
        self.assertEqual(prev["preview"]["buttons"], [
            {"label": "❌ حذف", "callback_data": "alarm_del:abc"},
            {"label": "✏️ تغییر", "callback_data": "alarm_edit:abc"},
        ])
        code_ok, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "pick",
            "--button-row", "❌ حذف|cb:alarm_del:abc ; ✏️ تغییر|cb:alarm_edit:abc",
            "--confirm")
        self.assertEqual(code_ok, 0)
        kb = self.fake.sent[-1]["reply_markup"]["inline_keyboard"]
        self.assertEqual(kb, [[
            {"text": "❌ حذف", "callback_data": "alarm_del:abc"},
            {"text": "✏️ تغییر", "callback_data": "alarm_edit:abc"}]])


class TestAlarmsFlow(W):
    def test_alarm_tap_then_detail_then_delete_tap(self):
        from test_c1_callbacks_menu import cb_update
        self.pair()
        kb = [[{"text": "💎 جمینای", "callback_data": "alarm:gemini"}]]
        self.fake.updates.append(
            cb_update(10, 111, "alarm:gemini", buttons=kb, cb_id="cq-alarm"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["callback"]["data"], "alarm:gemini")
        # The detail view: one row with delete left, change right.
        code_ok, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "detail",
            "--button-row", "❌ حذف|cb:alarm_del:gemini ; ✏️ تغییر|cb:alarm_edit:gemini",
            "--confirm")
        self.assertEqual(code_ok, 0)
        kb = self.fake.sent[-1]["reply_markup"]["inline_keyboard"]
        self.assertEqual(len(kb), 1)
        self.assertEqual([b["text"] for b in kb[0]], ["❌ حذف", "✏️ تغییر"])
        self.assertEqual([b["callback_data"] for b in kb[0]],
                         ["alarm_del:gemini", "alarm_edit:gemini"])
        # The delete tap arrives with the right data.
        kb2 = [[{"text": "❌ حذف", "callback_data": "alarm_del:gemini"},
                {"text": "✏️ تغییر", "callback_data": "alarm_edit:gemini"}]]
        self.fake.updates.append(
            cb_update(11, 111, "alarm_del:gemini", buttons=kb2, cb_id="cq-del"))
        code2, res2, _ = self.watch()
        self.assertEqual((code2, res2["event"], res2["count"]), (0, "messages", 1))
        self.assertEqual(res2["messages"][0]["callback"]["data"],
                         "alarm_del:gemini")


class TestWakeDeliversToTelegram(W):
    """Skill-created wake reminders must reach Telegram, not only the main chat.

    The watchman appends the exact Telegram-send step to the wake event's
    instruction (the code-constructed `next`), so the agent cannot forget it;
    SKILL.md step 3 states the same rule. The two self-scheduled wakes keep
    their own delivery rules (steps 4/5) and get no appended step.
    """

    def _add_daily_wake(self, text, base):
        with mock.patch.object(tg.time, "time", return_value=base):
            code, _, _ = self.run_cli(
                "schedule", "add", "--daily", "10:05", "--wake", text, "--confirm")
        self.assertEqual(code, 0)

    def test_wake_instruction_includes_telegram_send_step(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        self._add_daily_wake("Remind me to call mom", base)
        with mock.patch.object(tg.time, "time", return_value=base + 310):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "scheduled"))
        self.assertEqual(res["text"], "Remind me to call mom")
        self.assertEqual(res["chat_id"], 111)
        # The code-appended send step names the exact chat and command.
        self.assertIn("send --chat-id 111", res["next"])
        self.assertIn('--text "<reminder>"', res["next"])
        self.assertIn("--confirm", res["next"])

    def test_self_wakes_get_no_telegram_send_step(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        self._add_daily_wake("check weekly usage reset", base)
        self._add_daily_wake("group task run -100 0", base)
        with mock.patch.object(tg.time, "time", return_value=base + 310):
            _, res1, _ = self.watch(1)
            _, res2, _ = self.watch(1)
        for res in (res1, res2):
            self.assertEqual(res["event"], "scheduled")
            self.assertNotIn("send --chat-id", res["next"])
        self.assertEqual({res1["text"], res2["text"]},
                         {"check weekly usage reset", "group task run -100 0"})


class TestWakeTelegramRuleDocs(unittest.TestCase):
    def test_skill_states_wake_reminders_must_reach_telegram(self):
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "..", "connectors", "telegram", "SKILL.md")
        with open(path, encoding="utf-8") as fh:
            skill = fh.read()
        rule = re.search(r"(?m)^3\. Carry out the scheduled task.*$", skill).group(0)
        self.assertIn("send --chat-id", rule)
        self.assertIn("must reach Telegram", rule)
        # The /alarms section is honest about Muse-app crons.
        self.assertIn("the skill cannot rewrite crons it did not create", skill)


if __name__ == "__main__":
    import unittest
    unittest.main()
