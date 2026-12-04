"""Phase 4 fix (issue 14): execute registered group control tasks.

Adds a deterministic `group-tasks list` read command so the agent can read a
group's registered control tasks on a wake, and SKILL.md rules that execute
them: periodic reports/summaries and reminders via a scheduled agent-created
wake (`group task run <chat_id> <index>`), repeated questions answered on a
later group wake. Only the registered task list from state is ever executed;
group message text is never run as a control instruction.
"""
import unittest

from test_telegram import tg, msg
from test_watch import W
from test_c3_groups_followups import member_update
from test_p4_item19 import gr_callback


class TestGroupTasksList(W):
    def _join(self, gid=-100500):
        self.pair(chat=42, uid=1)
        self.fake.updates.append(member_update(10, gid, 42, "left", "member", title="Dev"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        return tg.load_state()

    def _register(self, text=("گزارش روزانه گروه\nحذف پیام‌های تبلیغاتی\n"
                              "یادآوری جلسه هفتگی")):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "control"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.fake.updates.append(msg(20, 42, text))
        code, res, _ = self.watch()
        # Registration wakes Muse with the group_tasks flag (issue-14 fix).
        self.assertEqual(res["event"], "messages")
        self.assertEqual(res["messages"][0].get("owner_command"), "group_tasks")
        return tg.load_state()

    def _list(self, chat_id):
        return self.run_cli("group-tasks", "list", "--chat-id", str(chat_id))

    def test_list_empty_for_group_without_tasks(self):
        self._join()
        code, res, _ = self._list(-100500)
        self.assertEqual(code, 0, res)
        self.assertEqual(res, {"ok": True, "chat_id": -100500, "role": None,
                               "tasks": [], "awaiting_tasks": False, "count": 0})

    def test_list_returns_registered_tasks(self):
        self._register()
        code, res, _ = self._list(-100500)
        self.assertEqual(code, 0, res)
        self.assertEqual(res["role"], "control")
        self.assertEqual(res["tasks"], ["گزارش روزانه گروه", "یادآوری جلسه هفتگی"])
        self.assertEqual(res["count"], 2)
        self.assertFalse(res["awaiting_tasks"])

    def test_list_shows_qa_role_and_empty_tasks(self):
        self._join()
        self.fake.updates.append(gr_callback(11, 42, -100500, "qa"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        code, res, _ = self._list(-100500)
        self.assertEqual(code, 0, res)
        self.assertEqual(res["role"], "qa")
        self.assertEqual(res["tasks"], [])
        self.assertEqual(res["count"], 0)

    def test_list_rejects_non_group_chat(self):
        self._join()
        code, res, err = self._list(42)
        self.assertEqual(code, 2)
        self.assertIsNone(res)
        self.assertIn("group", str(err).lower())

    def test_list_rejects_unpaired_chat(self):
        self._join()
        code, res, err = self._list(-999999)
        self.assertEqual(code, 4)
        self.assertIsNone(res)
        self.assertIn("not paired", str(err).lower())

    def test_list_unknown_action_rejected(self):
        self._join()
        code, res, _ = self.run_cli("group-tasks", "remove", "--chat-id", "-100500")
        self.assertEqual(code, 2)
        self.assertIsNone(res)

    def test_execution_types_are_classified_accepted(self):
        # The three types the agent executes: periodic report/summary,
        # repeated questions, reminders.
        self.assertTrue(tg._classify_control_task("گزارش روزانه گروه"))
        self.assertTrue(tg._classify_control_task("خلاصه هفتگی گروه"))
        self.assertTrue(tg._classify_control_task(
            "جواب دادن به سؤال‌های تکراری درباره ساعت کاری"))
        self.assertTrue(tg._classify_control_task("یادآوری جلسه هفتگی"))
        self.assertTrue(tg._classify_control_task("daily group summary report"))
        self.assertTrue(tg._classify_control_task("weekly reminder for the group meeting"))
        # Non-executable lines stay rejected.
        self.assertFalse(tg._classify_control_task("حذف پیام‌های تبلیغاتی"))
        self.assertFalse(tg._classify_control_task("بن کردن اعضا"))
        self.assertFalse(tg._classify_control_task("تغییر تنظیمات گروه"))


if __name__ == "__main__":
    unittest.main()
