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
