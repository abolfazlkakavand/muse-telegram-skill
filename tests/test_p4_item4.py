"""Phase 4 item 4: "remind me in 20 messages" means snooze to handled+20,
repeatable."""
from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update
from test_p4_item1 import _rot_buttons


class TestSnooze(W):
    def _set_handled(self, n):
        self.put_state(session={"id": "s", "started": "", "handled": n,
                                "rotating_until": 0})

    def _snooze_at(self, handled, uid=10):
        self._set_handled(handled)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "warned")
        self.assertEqual(code, 0)
        pid = res["prompt_id"]
        self.fake.updates.append(cb_update(
            uid, 111, f"rot:snooze:{pid}", buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        return tg.load_state()["rotation_prompt"]["remind_at_handled"]

    def test_snooze_at_50_warns_again_exactly_at_70_not_69(self):
        self.pair()
        self.assertEqual(self._snooze_at(50), 70)
        # 69 messages: no warning yet
        self._set_handled(68)
        self.fake.updates.append(msg(11, 111, "hi"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_warn", False))
        # 70 messages: the warning comes again, exactly here
        self._set_handled(69)
        self.fake.updates.append(msg(12, 111, "hi"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])

    def test_snooze_again_at_70_warns_at_90(self):
        self.pair()
        self.assertEqual(self._snooze_at(50), 70)
        # The warning fires again at 70; the owner snoozes once more.
        self.assertEqual(self._snooze_at(70, uid=11), 90)
        # 89 messages: no warning yet
        self._set_handled(88)
        self.fake.updates.append(msg(12, 111, "hi"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_warn", False))
        # 90 messages: the warning comes again
        self._set_handled(89)
        self.fake.updates.append(msg(13, 111, "hi"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])
