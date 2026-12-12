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
        self.assertEqual(len(names), 15)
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
    """Per-alarm Telegram choice: app-only is the default; only an
    explicit «بله» (telegram_delivery true) sends the reminder to
    Telegram too. The two self-scheduled wakes keep their own delivery
    rules (steps 4/5) and get no appended step.
    """

    def _add_daily_wake(self, text, base):
        with mock.patch.object(tg.time, "time", return_value=base):
            code, res, _ = self.run_cli(
                "schedule", "add", "--daily", "10:05", "--wake", text, "--confirm")
        self.assertEqual(code, 0)
        return res["schedule"]["id"]

    def test_unset_flag_gets_no_telegram_send_step(self):
        # Default is app-only: a schedule whose flag was never set fires
        # in the main chat only — no Telegram-send step is appended.
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        self._add_daily_wake("Remind me to call mom", base)
        with mock.patch.object(tg.time, "time", return_value=base + 310):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "scheduled"))
        self.assertEqual(res["text"], "Remind me to call mom")
        self.assertEqual(res["chat_id"], 111)
        self.assertFalse(res["telegram_delivery"])
        self.assertNotIn("send --chat-id", res["next"])

    def test_telegram_yes_gets_the_send_step(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        sid = self._add_daily_wake("Remind me to call mom", base)
        code, res, _ = self.run_cli(
            "schedule", "set-telegram", "--id", sid, "--value", "yes")
        self.assertEqual(code, 0)
        self.assertTrue(res["telegram_delivery"])
        with mock.patch.object(tg.time, "time", return_value=base + 310):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "scheduled"))
        self.assertTrue(res["telegram_delivery"])
        # The code-appended send step names the exact chat and command.
        self.assertIn("send --chat-id 111", res["next"])
        self.assertIn('--text "<reminder>"', res["next"])
        self.assertIn("--confirm", res["next"])

    def test_telegram_no_gets_no_send_step(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        sid = self._add_daily_wake("Remind me to call mom", base)
        code, res, _ = self.run_cli(
            "schedule", "set-telegram", "--id", sid, "--value", "no")
        self.assertEqual(code, 0)
        self.assertFalse(res["telegram_delivery"])
        with mock.patch.object(tg.time, "time", return_value=base + 310):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "scheduled"))
        self.assertFalse(res["telegram_delivery"])
        self.assertNotIn("send --chat-id", res["next"])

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
    def test_skill_states_app_only_default_for_wake_reminders(self):
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "..", "connectors", "telegram", "SKILL.md")
        with open(path, encoding="utf-8") as fh:
            skill = fh.read()
        rule = re.search(r"(?m)^3\. Carry out the scheduled task.*$", skill).group(0)
        self.assertIn("send --chat-id", rule)
        self.assertIn("telegram_delivery", rule)
        self.assertIn("APP-ONLY", rule)
        # The /alarms section is honest about Muse-app crons.
        self.assertIn("the skill cannot rewrite crons it did not create", skill)


class TestTelegramDeliveryFlag(W):
    """The `tg:` question stores the owner's choice on the schedule."""

    def _add_future_wake(self, text="Remind me to call mom"):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        code, res, _ = self.run_cli(
            "schedule", "add", "--at", "2026-12-20T10:05", "--wake", text,
            "--confirm")
        self.assertEqual(code, 0)
        return res["schedule"]["id"]

    def _flag(self, sid):
        sc = next(s for s in tg.load_state()["schedules"] if s["id"] == sid)
        return sc.get("telegram_delivery")

    def test_schedule_add_leaves_flag_unset(self):
        sid = self._add_future_wake()
        self.assertIsNone(self._flag(sid))

    def test_set_telegram_yes_no_and_unknown_id(self):
        sid = self._add_future_wake()
        code, res, _ = self.run_cli(
            "schedule", "set-telegram", "--id", sid, "--value", "yes")
        self.assertEqual(code, 0)
        self.assertTrue(res["telegram_delivery"])
        self.assertTrue(self._flag(sid))
        code, res, _ = self.run_cli(
            "schedule", "set-telegram", "--id", sid, "--value", "no")
        self.assertEqual(code, 0)
        self.assertFalse(res["telegram_delivery"])
        self.assertFalse(self._flag(sid))
        code, _, _ = self.run_cli(
            "schedule", "set-telegram", "--id", "deadbeef", "--value", "yes")
        self.assertEqual(code, 2)
        code, _, _ = self.run_cli(
            "schedule", "set-telegram", "--id", sid, "--value", "maybe")
        self.assertEqual(code, 2)

    def test_tg_yes_tap_sets_flag_and_confirms(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        self.fake.updates.append(
            cb_update(10, 111, f"tg:{sid}:yes", sender=111, message_id=50,
                      cb_id="cq-tg-yes"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertTrue(self._flag(sid))
        self.assertTrue(any("در تلگرام هم فرستاده می‌شود" in (m.get("text") or "")
                            for m in self.fake.sent))
        edits = [b for m, b, _ in self.fake.calls if m == "editMessageReplyMarkup"]
        self.assertTrue(any(e["message_id"] == 50 for e in edits))

    def test_tg_no_tap_sets_flag_false(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        self.fake.updates.append(
            cb_update(10, 111, f"tg:{sid}:no", sender=111, message_id=50,
                      cb_id="cq-tg-no"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertFalse(self._flag(sid))
        self.assertTrue(any("فقط در اپ فرستاده می‌شود" in (m.get("text") or "")
                            for m in self.fake.sent))

    def test_tg_tap_by_non_owner_is_ignored(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        self.fake.updates.append(
            cb_update(10, 111, f"tg:{sid}:yes", sender=999, message_id=50,
                      cb_id="cq-tg-stranger"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIsNone(self._flag(sid))
        self.assertFalse(any("در تلگرام هم فرستاده می‌شود" in (m.get("text") or "")
                             for m in self.fake.sent))

    def test_tg_tap_for_unknown_schedule_is_ignored(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        self.fake.updates.append(
            cb_update(10, 111, "tg:deadbeef:yes", sender=111, message_id=50,
                      cb_id="cq-tg-gone"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIsNone(self._flag(sid))


class TestSkillAlarmDetailToggle(W):
    """The /alarms detail view for skill alarms: a toggle button flips
    telegram_delivery with zero tokens, a delete button removes it, and
    a change button asks the owner for the new time (see
    TestSkillAlarmEdit)."""

    def _add_future_wake(self, text="Remind me to call mom"):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        code, res, _ = self.run_cli(
            "schedule", "add", "--at", "2026-12-20T10:05", "--wake", text,
            "--confirm")
        self.assertEqual(code, 0)
        return res["schedule"]["id"]

    def _flag(self, sid):
        sc = next(s for s in tg.load_state()["schedules"] if s["id"] == sid)
        return sc.get("telegram_delivery")

    def _detail_keyboard(self, sid, value):
        label = "📩 تلگرام هم" if value else "📵 فقط اپ"
        return [[{"text": label, "callback_data": f"tgf:{sid}"}],
                [{"text": "❌ حذف", "callback_data": f"sa_del:{sid}"}],
                [{"text": "✏️ تغییر", "callback_data": f"sa_edit:{sid}"}]]

    def test_skill_alarm_tap_is_delivered_with_the_schedule_id(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        kb = [[{"text": "🔔 یادآوری", "callback_data": f"sa:{sid}"}]]
        self.fake.updates.append(
            cb_update(10, 111, f"sa:{sid}", buttons=kb, cb_id="cq-sa"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["callback"]["data"], f"sa:{sid}")

    def test_detail_view_send_has_toggle_delete_and_change_buttons(self):
        sid = self._add_future_wake()
        # The agent sends the detail with the toggle (current choice:
        # unset -> app-only) on row 1, delete on row 2, change on row 3.
        code, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "detail",
            "--button", f"📵 فقط اپ|cb:tgf:{sid}",
            "--button", f"❌ حذف|cb:sa_del:{sid}",
            "--button", f"✏️ تغییر|cb:sa_edit:{sid}",
            "--confirm")
        self.assertEqual(code, 0)
        kb = self.fake.sent[-1]["reply_markup"]["inline_keyboard"]
        self.assertEqual(len(kb), 3)
        self.assertEqual(kb[0][0]["callback_data"], f"tgf:{sid}")
        self.assertEqual(kb[0][0]["text"], "📵 فقط اپ")
        self.assertEqual(kb[1][0]["callback_data"], f"sa_del:{sid}")
        self.assertEqual(kb[2][0]["callback_data"], f"sa_edit:{sid}")
        self.assertEqual(kb[2][0]["text"], "✏️ تغییر")

    def test_toggle_flips_unset_to_true_and_updates_the_button(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        self.assertIsNone(self._flag(sid))
        kb = self._detail_keyboard(sid, False)
        self.fake.updates.append(
            cb_update(10, 111, f"tgf:{sid}", sender=111, message_id=50,
                      buttons=kb, cb_id="cq-tgf"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertTrue(self._flag(sid))
        # The detail button flips to the new state in place.
        edits = [b for m, b, _ in self.fake.calls if m == "editMessageReplyMarkup"]
        self.assertTrue(any(e["message_id"] == 50 for e in edits))
        flipped = [e for e in edits if e["message_id"] == 50][0]
        self.assertEqual(flipped["reply_markup"]["inline_keyboard"][0][0]["text"],
                         "📩 تلگرام هم")
        self.assertEqual(flipped["reply_markup"]["inline_keyboard"][0][0]["callback_data"],
                         f"tgf:{sid}")
        # The delete button survives the edit.
        self.assertEqual(flipped["reply_markup"]["inline_keyboard"][1][0]["callback_data"],
                         f"sa_del:{sid}")
        self.assertTrue(any("در تلگرام هم فرستاده می‌شود" in (m.get("text") or "")
                            for m in self.fake.sent))

    def test_toggle_flips_true_back_to_false(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        self.run_cli("schedule", "set-telegram", "--id", sid, "--value", "yes")
        self.assertTrue(self._flag(sid))
        kb = self._detail_keyboard(sid, True)
        self.fake.updates.append(
            cb_update(10, 111, f"tgf:{sid}", sender=111, message_id=50,
                      buttons=kb, cb_id="cq-tgf2"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertFalse(self._flag(sid))
        edits = [b for m, b, _ in self.fake.calls if m == "editMessageReplyMarkup"]
        flipped = [e for e in edits if e["message_id"] == 50][0]
        self.assertEqual(flipped["reply_markup"]["inline_keyboard"][0][0]["text"],
                         "📵 فقط اپ")
        self.assertTrue(any("فقط در اپ فرستاده می‌شود" in (m.get("text") or "")
                            for m in self.fake.sent))

    def test_toggle_by_non_owner_is_ignored(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        kb = self._detail_keyboard(sid, False)
        self.fake.updates.append(
            cb_update(10, 111, f"tgf:{sid}", sender=999, message_id=50,
                      buttons=kb, cb_id="cq-tgf-stranger"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIsNone(self._flag(sid))
        self.assertFalse(any("در تلگرام هم فرستاده می‌شود" in (m.get("text") or "")
                             for m in self.fake.sent))

    def test_toggle_for_unknown_schedule_is_ignored(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        kb = self._detail_keyboard("deadbeef", False)
        self.fake.updates.append(
            cb_update(10, 111, "tgf:deadbeef", sender=111, message_id=50,
                      buttons=kb, cb_id="cq-tgf-gone"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIsNone(self._flag(sid))

    def test_delete_tap_is_delivered_with_the_schedule_id(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        kb = self._detail_keyboard(sid, False)
        self.fake.updates.append(
            cb_update(10, 111, f"sa_del:{sid}", buttons=kb, cb_id="cq-sa-del"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["callback"]["data"], f"sa_del:{sid}")


class TestSkillAlarmEdit(W):
    """The «تغییر» button on a skill alarm's detail view: the tap is
    delivered to the agent (which asks «تغییراتت را بنویس»), the watchman
    records the pending edit, and the owner's next message is tagged as
    the change. Applying the change removes the old alarm and adds a new
    one; the Telegram question is asked again for the new alarm (its flag
    starts unset, i.e. app-only)."""

    def _add_future_wake(self, text="Remind me to call mom"):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        code, res, _ = self.run_cli(
            "schedule", "add", "--at", "2026-12-20T10:05", "--wake", text,
            "--confirm")
        self.assertEqual(code, 0)
        return res["schedule"]["id"]

    def _detail_keyboard(self, sid, value):
        label = "📩 تلگرام هم" if value else "📵 فقط اپ"
        return [[{"text": label, "callback_data": f"tgf:{sid}"}],
                [{"text": "❌ حذف", "callback_data": f"sa_del:{sid}"}],
                [{"text": "✏️ تغییر", "callback_data": f"sa_edit:{sid}"}]]

    def _pending(self):
        return tg.load_state().get("alarm_edit_pending")

    def _tap_change(self, sid, sender=111, cb_id="cq-sa-edit"):
        from test_c1_callbacks_menu import cb_update
        kb = self._detail_keyboard(sid, False)
        self.fake.updates.append(
            cb_update(10, 111, f"sa_edit:{sid}", sender=sender,
                      buttons=kb, cb_id=cb_id))
        return self.watch()

    def test_detail_view_send_has_change_button(self):
        sid = self._add_future_wake()
        code, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "detail",
            "--button", f"📵 فقط اپ|cb:tgf:{sid}",
            "--button", f"❌ حذف|cb:sa_del:{sid}",
            "--button", f"✏️ تغییر|cb:sa_edit:{sid}",
            "--confirm")
        self.assertEqual(code, 0)
        kb = self.fake.sent[-1]["reply_markup"]["inline_keyboard"]
        self.assertEqual(len(kb), 3)
        self.assertEqual(kb[2][0]["callback_data"], f"sa_edit:{sid}")
        self.assertEqual(kb[2][0]["text"], "✏️ تغییر")

    def test_change_tap_is_delivered_and_records_the_pending_edit(self):
        sid = self._add_future_wake()
        code, res, _ = self._tap_change(sid)
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["callback"]["data"], f"sa_edit:{sid}")
        pending = self._pending()
        self.assertEqual(pending["schedule_id"], sid)
        self.assertEqual(pending["chat_id"], 111)
        self.assertIsInstance(pending["since"], float)

    def test_next_message_is_tagged_as_the_change(self):
        sid = self._add_future_wake()
        self._tap_change(sid)
        self.fake.updates.append(msg(11, 111, "ساعت ۹ صبح"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        m = res["messages"][0]
        self.assertEqual(m["text"], "ساعت ۹ صبح")
        self.assertEqual(m["owner_command"], "alarm_edit")
        self.assertEqual(m["alarm_edit"],
                         {"schedule_id": sid, "text": "ساعت ۹ صبح"})
        # The wait is consumed: the following message is ordinary.
        self.assertIsNone(self._pending())
        self.fake.updates.append(msg(12, 111, "سلام"))
        _, res, _ = self.watch()
        self.assertNotIn("alarm_edit", res["messages"][0])

    def test_applying_the_change_replaces_the_alarm(self):
        sid = self._add_future_wake()
        self._tap_change(sid)
        self.fake.updates.append(msg(11, 111, "ساعت ۹ صبح"))
        code, res, _ = self.watch()
        self.assertEqual(res["messages"][0]["owner_command"], "alarm_edit")
        # The agent applies the change: remove the old alarm, add a new
        # one with the new time, then ask the Telegram question again.
        code, res, _ = self.run_cli("schedule", "remove", "--id", sid)
        self.assertEqual(code, 0)
        code, res, _ = self.run_cli(
            "schedule", "add", "--at", "2026-12-21T09:00", "--wake",
            "Remind me to call mom", "--confirm")
        self.assertEqual(code, 0)
        new = res["schedule"]
        self.assertNotEqual(new["id"], sid)
        self.assertEqual(new["next_run_local"], "2026-12-21T09:00")
        self.assertEqual(new["kind"], "once")
        # The new alarm starts with no Telegram flag: app-only by
        # default until the owner taps «بله» on the question.
        self.assertIsNone(new.get("telegram_delivery"))
        _, res, _ = self.run_cli("schedule", "list")
        self.assertEqual([s["id"] for s in res["schedules"]], [new["id"]])

    def test_unparseable_change_keeps_the_alarm(self):
        sid = self._add_future_wake()
        self._tap_change(sid)
        self.fake.updates.append(msg(11, 111, "عوضش کن"))
        code, res, _ = self.watch()
        self.assertEqual(res["messages"][0]["owner_command"], "alarm_edit")
        # The agent asks once for the missing piece; the alarm itself
        # is NOT deleted until the change is understood.
        self.assertEqual([s["id"] for s in tg.load_state()["schedules"]], [sid])

    def test_change_tap_by_non_owner_is_ignored(self):
        sid = self._add_future_wake()
        code, res, _ = self._tap_change(sid, sender=999, cb_id="cq-sa-edit-x")
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self._pending())

    def test_change_tap_for_unknown_schedule_is_ignored(self):
        sid = self._add_future_wake()
        from test_c1_callbacks_menu import cb_update
        kb = self._detail_keyboard("deadbeef", False)
        self.fake.updates.append(
            cb_update(10, 111, "sa_edit:deadbeef", buttons=kb,
                      cb_id="cq-sa-edit-gone"))
        code, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self._pending())
        self.assertEqual([s["id"] for s in tg.load_state()["schedules"]], [sid])

    def test_pending_edit_expires_after_ten_minutes(self):
        sid = self._add_future_wake()
        self.put_state(alarm_edit_pending={
            "schedule_id": sid, "chat_id": 111,
            "since": tg.time.time() - 700})
        self.fake.updates.append(msg(11, 111, "ساعت ۹ صبح"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        m = res["messages"][0]
        self.assertNotIn("alarm_edit", m)
        self.assertNotEqual(m.get("owner_command"), "alarm_edit")
        self.assertIsNone(self._pending())

    def test_set_edit_pending_cli_rearms_the_wait(self):
        sid = self._add_future_wake()
        code, res, _ = self.run_cli("schedule", "set-edit-pending", "--id", sid)
        self.assertEqual(code, 0)
        self.assertEqual(res["id"], sid)
        self.assertEqual(res["chat_id"], 111)
        pending = self._pending()
        self.assertEqual(pending["schedule_id"], sid)
        code, _, err = self.run_cli("schedule", "set-edit-pending", "--id", "deadbeef")
        self.assertEqual(code, 2)
        self.assertIn("not found", err["error"])

    def test_remove_clears_a_pending_edit(self):
        sid = self._add_future_wake()
        self._tap_change(sid)
        self.assertIsNotNone(self._pending())
        code, res, _ = self.run_cli("schedule", "remove", "--id", sid)
        self.assertEqual(code, 0)
        self.assertIsNone(self._pending())

    def test_toggle_flip_keeps_the_change_button(self):
        from test_c1_callbacks_menu import cb_update
        sid = self._add_future_wake()
        kb = self._detail_keyboard(sid, False)
        self.fake.updates.append(
            cb_update(10, 111, f"tgf:{sid}", sender=111, message_id=50,
                      buttons=kb, cb_id="cq-tgf-edit"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        edits = [b for m, b, _ in self.fake.calls if m == "editMessageReplyMarkup"]
        flipped = [e for e in edits if e["message_id"] == 50][0]
        self.assertEqual(len(flipped["reply_markup"]["inline_keyboard"]), 3)
        self.assertEqual(flipped["reply_markup"]["inline_keyboard"][2][0]["callback_data"],
                         f"sa_edit:{sid}")


class TestSkillAlarmDetailDocs(unittest.TestCase):
    def test_skill_states_the_detail_toggle(self):
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "..", "connectors", "telegram", "SKILL.md")
        with open(path, encoding="utf-8") as fh:
            skill = fh.read()
        self.assertIn("Skill-alarm detail", skill)
        self.assertIn("sa:<schedule-id>", skill)
        self.assertIn("sa_del:<schedule-id>", skill)
        self.assertIn("tgf:<schedule-id>", skill)
        self.assertIn("📩 تلگرام هم", skill)
        self.assertIn("📵 فقط اپ", skill)

    def test_skill_states_the_detail_change_flow(self):
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "..", "connectors", "telegram", "SKILL.md")
        with open(path, encoding="utf-8") as fh:
            skill = fh.read()
        self.assertIn("Changing a skill alarm", skill)
        self.assertIn("sa_edit:<schedule-id>", skill)
        self.assertIn("تغییراتت را بنویس", skill)
        self.assertIn("owner_command: alarm_edit", skill)
        self.assertIn("schedule set-edit-pending", skill)
        self.assertIn("schedule remove --id <schedule-id>", skill)
        # The old "no change button" claim is gone.
        self.assertNotIn("There is no «تغییر» button for skill alarms", skill)


class TestTelegramDeliveryDocs(unittest.TestCase):
    def test_skill_asks_the_telegram_question_after_creating_an_alarm(self):
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "..", "connectors", "telegram", "SKILL.md")
        with open(path, encoding="utf-8") as fh:
            skill = fh.read()
        self.assertIn("می‌خواهی این آلارم در تلگرام هم فرستاده شود؟", skill)
        self.assertIn("بله، در تلگرام هم فرستاده شود|cb:tg:<schedule-id>:yes", skill)
        self.assertIn("خیر، فقط در اپ فرستاده شود|cb:tg:<schedule-id>:no", skill)
        self.assertIn("DEFAULT IS APP-ONLY", skill)
        # /alarms shows the choice per skill schedule.
        self.assertIn("📩 تلگرام هم", skill)
        self.assertIn("📵 فقط اپ", skill)
        self.assertIn("schedule list", skill)


if __name__ == "__main__":
    import unittest
    unittest.main()
