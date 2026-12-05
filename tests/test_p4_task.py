"""Phase 4 /task: /task owner command recognition and the alarms message."""
from test_telegram import tg, msg
from test_watch import W


class TestTaskCommand(W):
    def test_task_wakes_muse_in_owner_private_chat(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "/task"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["owner_command"], "task")
        self.assertTrue(res["messages"][0]["from_owner"])
        self.assertFalse(res["session"]["should_rotate"])

    def test_task_is_ignored_in_groups_and_for_non_owners(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.fake.updates += [
            msg(10, -100, "/task", sender=111),              # owner in group -> blocked
            msg(11, -100, "/task", sender=999),              # non-owner in everyone group -> blocked
            msg(12, -100, "/muse /task", sender=999),        # still non-owner, no owner_command
        ]
        _, res, _ = self.watch()
        if res["event"] == "messages":
            self.assertFalse(any(m.get("owner_command") == "task" for m in res["messages"]))
            self.assertEqual([m["update_id"] for m in res["messages"]], [12])
        else:
            self.assertEqual(res["event"], "idle")

    def test_match_owner_cmd_recognises_task(self):
        self.assertEqual(tg._match_owner_cmd("/task", "museaimsr_bot"), ("task", None))
        self.assertEqual(tg._match_owner_cmd("/task@museaimsr_bot", "museaimsr_bot"),
                         ("task", None))
        self.assertEqual(tg._match_owner_cmd("/task@otherbot", "museaimsr_bot"),
                         (None, None))
        self.assertEqual(tg._match_owner_cmd("/task extra", "museaimsr_bot"),
                         (None, None))

    def test_bot_menu_includes_task(self):
        names = [c["command"] for c in tg.BOT_COMMANDS]
        self.assertIn("task", names)
        self.assertEqual(len(names), 12)
        self.assertEqual(len(set(names)), len(names))

    def test_edit_clear_buttons_removes_keyboard(self):
        self.pair()
        code, res, _ = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "7",
            "--text", "done", "--clear-buttons", "--confirm")
        self.assertEqual(code, 0)
        edit_calls = [b for m, b, _ in self.fake.calls if m == "editMessageText"]
        self.assertEqual(len(edit_calls), 1)
        self.assertEqual(edit_calls[0]["message_id"], 7)
        self.assertEqual(edit_calls[0]["reply_markup"], {"inline_keyboard": []})
        self.assertEqual(res["message_id"], 7)

    def test_edit_without_clear_buttons_sends_no_reply_markup(self):
        self.pair()
        code, res, _ = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "7",
            "--text", "done", "--confirm")
        self.assertEqual(code, 0)
        edit_calls = [b for m, b, _ in self.fake.calls if m == "editMessageText"]
        self.assertEqual(len(edit_calls), 1)
        self.assertEqual(edit_calls[0]["message_id"], 7)
        self.assertNotIn("reply_markup", edit_calls[0])

    def test_edit_rejects_empty_and_oversized_text(self):
        self.pair()
        code_empty, _, err_empty = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "7",
            "--text", "   ", "--confirm")
        self.assertEqual(code_empty, 2)
        self.assertIn("1-4000", err_empty["error"])
        code_long, _, err_long = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "7",
            "--text", "x" * 4001, "--confirm")
        self.assertEqual(code_long, 2)
        self.assertIn("1-4000", err_long["error"])

    def test_no_day_paging_callback_anywhere(self):
        import os
        here = os.path.dirname(os.path.abspath(__file__))
        root = os.path.join(here, "..")
        for rel in ("connectors/telegram/SKILL.md",
                    "connectors/telegram/bin/telegram.py"):
            with open(os.path.join(root, rel), encoding="utf-8") as fh:
                text = fh.read()
            self.assertNotIn("tasks_day", text, rel)
        with open(os.path.join(root, "connectors/telegram/SKILL.md"),
                  encoding="utf-8") as fh:
            self.assertNotIn("Day paging", fh.read())

    def test_cancel_callback_is_delivered_to_the_agent(self):
        from test_c1_callbacks_menu import cb_update
        self.pair()
        kb = [[{"text": "لغو", "callback_data": "cancel"}]]
        self.fake.updates.append(
            cb_update(10, 111, "cancel", buttons=kb, cb_id="cq-cancel"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], res["count"]), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["callback"]["data"], "cancel")
        self.assertEqual(m["callback"]["message_id"], 50)
        ans = [b for meth, b, _ in self.fake.calls if meth == "answerCallbackQuery"]
        self.assertTrue(any(a["callback_query_id"] == "cq-cancel" for a in ans))
