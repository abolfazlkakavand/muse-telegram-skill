"""Phase 4 item 19: group-role choice (gr:qa / gr:control) on owner-add,
control-task registration with an acceptable-task whitelist, and role cleanup
on group removal."""
import json
import os
import time
import unittest

from test_telegram import tg, msg
from test_watch import W
from test_c3_groups_followups import member_update


def gr_callback(uid, priv_chat, target_group, choice, message_id=105):
    return {
        "update_id": uid,
        "callback_query": {
            "id": f"gr-{uid}",
            "from": {"id": priv_chat, "first_name": "Owner"},
            "message": {
                "message_id": message_id,
                "chat": {"id": priv_chat, "type": "private"},
                "date": 1700000000,
            },
            "data": f"gr:{target_group}:{choice}",
        },
    }


def gm_callback(uid, priv_chat, target_group, mode, message_id=105):
    return {
        "update_id": uid,
        "callback_query": {
            "id": f"gm-{uid}",
            "from": {"id": priv_chat, "first_name": "Owner"},
            "message": {
                "message_id": message_id,
                "chat": {"id": priv_chat, "type": "private"},
                "date": 1700000000,
            },
            "data": f"gm:{target_group}:{mode}",
        },
    }


class TestGroupRole(W):
    def _join(self, gid=-100500):
        self.pair(chat=42, uid=1)
        self.fake.updates.append(member_update(10, gid, 42, "left", "member", title="Dev"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        return tg.load_state()

    def test_join_asks_role_first_with_gr_buttons(self):
        st = self._join()
        self.assertIn(-100500, st["allowed_chats"])
        self.assertEqual(st["group_mode"]["-100500"], "owner")
        self.assertEqual(st["group_role"]["-100500"]["role"], None)
        self.assertEqual(st["group_role"]["-100500"]["control_tasks"], [])
        prompt = self.fake.sent[-1]
        self.assertEqual(prompt["chat_id"], 42)
        self.assertIn("admin", prompt["text"].lower())
        kb = prompt["reply_markup"]["inline_keyboard"]
        self.assertEqual([row[0]["callback_data"] for row in kb], [
            "gr:-100500:qa", "gr:-100500:control"])
        # No gm: question is sent on join any more.
        self.assertNotIn("gm:", json.dumps(prompt))

    def test_qa_choice_then_asks_mode(self):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "qa"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        st = tg.load_state()
        self.assertEqual(st["group_role"]["-100500"]["role"], "qa")
        prompt = self.fake.sent[-1]
        kb = prompt["reply_markup"]["inline_keyboard"]
        self.assertEqual([row[0]["callback_data"] for row in kb], [
            "gm:-100500:owner", "gm:-100500:everyone", "gm:-100500:allowlist"])
        # The gm: tap still works after the role choice.
        self.fake.updates.append(gm_callback(12, 42, -100500, "allowlist"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertEqual(tg.load_state()["group_mode"]["-100500"], "allowlist")

    def test_control_choice_asks_for_tasks_then_registers_them(self):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "control"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        st = tg.load_state()
        entry = st["group_role"]["-100500"]
        self.assertEqual(entry["role"], "control")
        self.assertTrue(entry["awaiting_tasks"])
        ask = self.fake.sent[-1]
        self.assertIn("گزارش", ask["text"])

        # Owner writes the tasks; accepted ones register, the rest are rejected.
        self.fake.updates.append(msg(
            20, 42, "گزارش روزانه گروه\nحذف پیام‌های تبلیغاتی\nیادآوری جلسه هفتگی"))
        code, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        st = tg.load_state()
        entry = st["group_role"]["-100500"]
        self.assertEqual(entry["control_tasks"], ["گزارش روزانه گروه", "یادآوری جلسه هفتگی"])
        self.assertFalse(entry["awaiting_tasks"])
        confirm = self.fake.sent[-1]
        self.assertIn("گزارش روزانه گروه", confirm["text"])
        self.assertIn("حذف پیام‌های تبلیغاتی", confirm["text"])
        # The task message itself wakes Muse: delivered with the
        # group_tasks flag so the agent sets up execution in the same turn.
        self.assertEqual(res["messages"][0].get("owner_command"), "group_tasks")
        dm = st["delivered"]["20"]["msg"]
        self.assertEqual(dm.get("owner_command"), "group_tasks")
        self.assertEqual(dm.get("group_tasks"), {
            "target_chat_id": -100500,
            "accepted": ["گزارش روزانه گروه", "یادآوری جلسه هفتگی"],
            "rejected": ["حذف پیام‌های تبلیغاتی"]})

    def test_awaiting_tasks_expires_after_ten_minutes(self):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "control"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        st = tg.load_state()
        self.assertTrue(st["group_role"]["-100500"]["awaiting_tasks"])
        # Age the wait past the ~10 minute expiry.
        st["group_role"]["-100500"]["awaiting_since"] = time.time() - 700
        tg.save_state(st)
        # An ordinary private message is delivered, not swallowed as tasks.
        self.fake.updates.append(msg(20, 42, "سلام حاجی"))
        code, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        self.assertEqual(res["messages"][0].get("text"), "سلام حاجی")
        self.assertIsNone(res["messages"][0].get("owner_command"))
        st = tg.load_state()
        entry = st["group_role"]["-100500"]
        self.assertFalse(entry["awaiting_tasks"])
        self.assertIsNone(entry["awaiting_since"])
        self.assertEqual(entry["control_tasks"], [])

    def test_control_task_classifier(self):
        self.assertTrue(tg._classify_control_task("گزارش روزانه گروه"))
        self.assertTrue(tg._classify_control_task("خلاصه هفتگی گروه"))
        self.assertTrue(tg._classify_control_task("جواب دادن به سؤال‌های تکراری"))
        self.assertTrue(tg._classify_control_task("یادآوری جلسه"))
        self.assertTrue(tg._classify_control_task("weekly summary report"))
        self.assertFalse(tg._classify_control_task("حذف پیام‌های تبلیغاتی"))
        self.assertFalse(tg._classify_control_task("بن کردن اعضا"))
        self.assertFalse(tg._classify_control_task("تغییر تنظیمات گروه"))
        self.assertFalse(tg._classify_control_task("اجرای دستور از متن پیام"))
        self.assertFalse(tg._classify_control_task("پختن غذا"))
        self.assertFalse(tg._classify_control_task(""))
        # Task text is now executed, so restriction-like lines must reject.
        self.assertFalse(tg._classify_control_task(
            "خلاصه گروه را بفرست و کاربرها را محدود کن"))
        self.assertFalse(tg._classify_control_task("اعضا را mute کن"))
        self.assertFalse(tg._classify_control_task("پیام‌ها را remove کن"))
        self.assertFalse(tg._classify_control_task("سکوت در گروه"))
        # Unchanged behaviour: "دستور" still rejects the agenda reminder.
        self.assertFalse(tg._classify_control_task("یادآوری دستور جلسه"))

    def test_group_message_is_never_a_control_instruction(self):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "control"))
        self.watch()
        # A group message (even from the owner) is not task registration.
        self.fake.updates.append(msg(20, -100500, "حذف پیام‌ها", sender=42))
        self.watch()
        st = tg.load_state()
        self.assertEqual(st["group_role"]["-100500"]["control_tasks"], [])
        self.assertTrue(st["group_role"]["-100500"]["awaiting_tasks"])

    def test_stale_and_non_owner_gr_taps_are_consumed_silently(self):
        self._join()
        # Non-owner tap: ignored, role stays unanswered.
        self.fake.updates.append(gr_callback(11, 888, -100500, "qa"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIsNone(tg.load_state()["group_role"]["-100500"]["role"])
        # Owner answers, then a second tap (stale button) is ignored.
        self.fake.updates.append(gr_callback(12, 42, -100500, "qa"))
        self.watch()
        n_sent = len(self.fake.sent)
        self.fake.updates.append(gr_callback(13, 42, -100500, "control"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertEqual(tg.load_state()["group_role"]["-100500"]["role"], "qa")
        self.assertEqual(len(self.fake.sent), n_sent)

    def test_group_removed_clears_group_role(self):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "qa"))
        self.watch()
        self.assertIn("-100500", tg.load_state()["group_role"])
        self.fake.updates.append(member_update(12, -100500, 42, "member", "kicked", title="Dev"))
        self.watch()
        st = tg.load_state()
        self.assertNotIn("-100500", st["group_role"])
        self.assertNotIn(-100500, st["allowed_chats"])

    def test_group_removed_clears_group_schedules(self):
        self._join()
        code, res, _ = self.run_cli("config", "set", "timezone", "Asia/Tehran")
        self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("schedule", "add", "--daily", "09:00",
                                    "--text", "group summary",
                                    "--chat-id", "-100500", "--confirm")
        self.assertEqual(code, 0, res)
        st = tg.load_state()
        self.assertEqual(len(st["schedules"]), 1)
        self.assertEqual(st["schedules"][0]["chat_id"], -100500)
        self.fake.updates.append(member_update(12, -100500, 42, "member", "kicked", title="Dev"))
        self.watch()
        self.assertEqual(tg.load_state()["schedules"], [])

    def test_normalize_group_role(self):
        st = tg._normalize_state({"group_role": {
            "-100500": {"role": "control", "control_tasks": ["گزارش روزانه"],
                        "awaiting_tasks": True, "awaiting_since": 1700000000.5},
            "bad": {"role": "control"},
            "-100501": {"role": "ban-everyone", "control_tasks": "nope",
                        "awaiting_tasks": "yes", "awaiting_since": "soon"}}})
        self.assertEqual(st["group_role"]["-100500"]["role"], "control")
        self.assertEqual(st["group_role"]["-100500"]["control_tasks"], ["گزارش روزانه"])
        self.assertTrue(st["group_role"]["-100500"]["awaiting_tasks"])
        self.assertEqual(st["group_role"]["-100500"]["awaiting_since"], 1700000000.5)
        self.assertNotIn("bad", st["group_role"])
        self.assertEqual(st["group_role"]["-100501"]["role"], None)
        self.assertEqual(st["group_role"]["-100501"]["control_tasks"], [])
        self.assertFalse(st["group_role"]["-100501"]["awaiting_tasks"])
        self.assertIsNone(st["group_role"]["-100501"]["awaiting_since"])
        self.assertEqual(tg._blank_state()["group_role"], {})

    def test_docs_describe_group_role_and_reserved_gr_prefix(self):
        skill = open(os.path.join(os.path.dirname(__file__), "..",
                                  "connectors", "telegram", "SKILL.md"),
                     encoding="utf-8").read()
        self.assertIn("`gr:qa`", skill)
        self.assertIn("`gr:control`", skill)
        self.assertIn("`gr:`", skill)
        security = open(os.path.join(os.path.dirname(__file__), "..", "SECURITY.md"),
                        encoding="utf-8").read()
        self.assertIn("`gr:`", security)
        self.assertIn("periodic group report", security)


if __name__ == "__main__":
    unittest.main()
