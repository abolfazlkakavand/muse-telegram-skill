"""Phase 4 item 3: "not now" means snooze to handled+10, warning repeats
exactly at the remind count."""
from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update
from test_p4_item1 import _rot_buttons


class TestNotNow(W):
    def _set_handled(self, n):
        self.put_state(session={"id": "s", "started": "", "handled": n,
                                "rotating_until": 0})

    def test_later_tap_warns_again_exactly_at_60_not_59(self):
        self.pair()
        self._set_handled(50)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "warned")
        self.assertEqual(code, 0)
        pid = res["prompt_id"]
        self.fake.updates.append(cb_update(
            10, 111, f"rot:later:{pid}", buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["remind_at_handled"], 60)
        # 59 messages: no warning yet
        self._set_handled(58)
        self.fake.updates.append(msg(11, 111, "hi"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_warn", False))
        # 60 messages: the warning comes again, exactly here
        self._set_handled(59)
        self.fake.updates.append(msg(12, 111, "hi"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])

    def test_no_answer_means_not_now(self):
        self.pair()
        self._set_handled(50)
        self.run_cli("session", "set-rotation-prompt", "--state", "warned")
        # The owner sends an ordinary message instead of answering.
        self.fake.updates.append(msg(10, 111, "باشه"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        # The agent records the non-answer as "not now" before acking.
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "snoozed")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["state"], "snoozed")
        self.assertEqual(res["rotation_prompt"]["remind_at_handled"], 60)

    def test_rotate_begin_refused_while_snoozed(self):
        self.pair()
        self._set_handled(50)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "warned")
        self.assertEqual(code, 0)
        pid = res["prompt_id"]
        self.fake.updates.append(cb_update(
            10, 111, f"rot:later:{pid}", buttons=_rot_buttons(pid)))
        self.watch()
        code, _, err = self.run_cli("session", "rotate-begin")
        self.assertEqual(code, 3)
        self.assertIn("not confirmed", err["error"])
