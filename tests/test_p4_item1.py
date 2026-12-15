"""Phase 4 item 1: rotation warning.

Covers the rotation_prompt state field, should_warn in _deliver,
`session set-rotation-prompt`, and the rot: callbacks (later/snooze answered
with zero tokens by the watchman, change recorded and delivered to Muse).
"""
from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update


def _rot_buttons(pid):
    return [[{"text": "چت را تغییر بده", "callback_data": f"rot:change:{pid}"}],
            [{"text": "فعلاً قصد تغییر ندارم", "callback_data": f"rot:later:{pid}"}],
            [{"text": "۲۰ پیام دیگه یادآوری کن", "callback_data": f"rot:snooze:{pid}"}]]


class TestRotationWarning(W):
    def _set_handled(self, n):
        self.put_state(session={"id": "s", "started": "", "handled": n,
                                "rotating_until": 0})

    def _warned(self, handled=50):
        self._set_handled(handled)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "warned")
        self.assertEqual(code, 0)
        return res["prompt_id"]

    def test_blank_state_has_rotation_prompt_defaults(self):
        st = tg._blank_state()
        self.assertEqual(st["rotation_prompt"],
                         {"state": "none", "remind_at_handled": None,
                          "memory_mode": None, "prompt_id": None,
                          "warned_at_handled": None})
        self.assertEqual(st["version"], 4)

    def test_normalize_drops_bad_rotation_prompt(self):
        raw = tg._blank_state()
        raw["rotation_prompt"] = {"state": "bogus", "remind_at_handled": -1,
                                  "memory_mode": "everything",
                                  "prompt_id": 42}
        tg._write_json_file(tg.spath("state.json"), raw)
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"],
                         {"state": "none", "remind_at_handled": None,
                          "memory_mode": None, "prompt_id": None,
                          "warned_at_handled": None})
        raw["rotation_prompt"] = {"state": "snoozed", "remind_at_handled": 60,
                                  "memory_mode": "main", "prompt_id": "a1b2c3d4"}
        tg._write_json_file(tg.spath("state.json"), raw)
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "snoozed")
        self.assertEqual(st["rotation_prompt"]["remind_at_handled"], 60)
        self.assertEqual(st["rotation_prompt"]["memory_mode"], "main")
        self.assertEqual(st["rotation_prompt"]["prompt_id"], "a1b2c3d4")

    def test_should_warn_at_threshold(self):
        self.pair()
        self._set_handled(49)
        self.fake.updates.append(msg(10, 111, "hello"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        self.assertTrue(res["session"]["should_rotate"])
        self.assertTrue(res["session"]["should_warn"])

    def test_should_warn_false_below_threshold(self):
        self.pair()
        self._set_handled(38)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_rotate", False))
        self.assertFalse(res["session"].get("should_warn", False))

    def test_should_warn_false_while_warned(self):
        self.pair()
        self._warned(handled=50)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_rotate", False))
        self.assertFalse(res["session"].get("should_warn", False))

    def test_should_warn_false_for_new_command(self):
        self.pair()
        self._set_handled(49)
        self.fake.updates.append(msg(10, 111, "/new"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_rotate"])
        self.assertFalse(res["session"].get("should_warn", False))

    def test_should_warn_true_again_after_snooze_threshold(self):
        self.pair()
        self._set_handled(59)
        code, _, _ = self.run_cli("session", "set-rotation-prompt",
                                  "--state", "snoozed", "--remind-at-handled", "60")
        self.assertEqual(code, 0)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])

    def test_should_warn_false_before_snooze_threshold(self):
        self.pair()
        self._set_handled(55)
        code, _, _ = self.run_cli("session", "set-rotation-prompt",
                                  "--state", "snoozed", "--remind-at-handled", "60")
        self.assertEqual(code, 0)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_warn", False))

    def test_set_rotation_prompt_warned_returns_unique_prompt_id(self):
        self.pair()
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "warned")
        self.assertEqual(code, 0)
        pid = res["prompt_id"]
        self.assertEqual(len(pid), 8)
        int(pid, 16)
        self.assertEqual(res["rotation_prompt"]["state"], "warned")
        code2, res2, _ = self.run_cli("session", "set-rotation-prompt",
                                      "--state", "warned")
        self.assertEqual(code2, 0)
        self.assertNotEqual(res2["prompt_id"], pid)
        # rot:change:<prompt_id> must fit the 64-byte callback_data limit
        self.assertLessEqual(len(f"rot:change:{pid}".encode("utf-8")), 64)

    def test_set_rotation_prompt_snoozed_defaults_remind_to_handled_plus_10(self):
        self.pair()
        self._set_handled(50)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "snoozed")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["remind_at_handled"], 60)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "snoozed",
                                    "--remind-at-handled", "70")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["remind_at_handled"], 70)

    def test_set_rotation_prompt_requires_state(self):
        self.pair()
        code, _, err = self.run_cli("session", "set-rotation-prompt")
        self.assertEqual(code, 2)
        self.assertIn("--state", err["error"])

    def test_rot_later_tap_snoozes_with_zero_tokens(self):
        self.pair()
        pid = self._warned(handled=50)
        self.fake.updates.append(cb_update(
            10, 111, f"rot:later:{pid}", buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "snoozed")
        self.assertEqual(st["rotation_prompt"]["remind_at_handled"], 60)
        self.assertIsNone(st["rotation_prompt"]["prompt_id"])
        self.assertIn(tg.ROT_LATER_TEXT, [b.get("text") for b in self.fake.sent])
        kb = [b for meth, b, _ in self.fake.calls
              if meth == "editMessageReplyMarkup"]
        self.assertTrue(kb)
        ans = [b for meth, b, _ in self.fake.calls
               if meth == "answerCallbackQuery"]
        self.assertTrue(any(a["callback_query_id"] == "cq1" for a in ans))

    def test_rot_snooze_tap_snoozes_to_handled_plus_20(self):
        self.pair()
        pid = self._warned(handled=50)
        self.fake.updates.append(cb_update(
            10, 111, f"rot:snooze:{pid}", buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "snoozed")
        self.assertEqual(st["rotation_prompt"]["remind_at_handled"], 70)
        self.assertIn(tg.ROT_SNOOZE_TEXT, [b.get("text") for b in self.fake.sent])

    def test_stale_prompt_id_later_tap_still_snoozes(self):
        # 2026-12-12: a later/snooze tap on an older warning message must
        # snooze, not vanish while state stays "warned" forever.
        self.pair()
        pid = self._warned(handled=50)
        self.fake.updates.append(cb_update(
            10, 111, "rot:later:deadbeef", buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "snoozed")
        self.assertEqual(st["rotation_prompt"]["remind_at_handled"], 60)
        self.assertIn(tg.ROT_LATER_TEXT,
                      [b.get("text") for b in self.fake.sent])
        ans = [b for meth, b, _ in self.fake.calls
               if meth == "answerCallbackQuery"]
        self.assertTrue(any(a["callback_query_id"] == "cq1" for a in ans))

    def test_rot_change_tap_confirms_and_delivers_to_muse(self):
        self.pair()
        pid = self._warned(handled=50)
        self.fake.updates.append(cb_update(
            10, 111, f"rot:change:{pid}", buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["callback"]["data"],
                         f"rot:change:{pid}")
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "confirmed")
        self.assertIsNone(st["rotation_prompt"]["prompt_id"])
        kb = [b for meth, b, _ in self.fake.calls
              if meth == "editMessageReplyMarkup"]
        self.assertTrue(kb)

    def test_non_owner_rot_tap_is_rejected(self):
        self.pair()
        pid = self._warned(handled=50)
        self.fake.updates.append(cb_update(
            10, 111, f"rot:later:{pid}", sender=999, buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "warned")
        self.assertNotIn(tg.ROT_LATER_TEXT,
                         [b.get("text") for b in self.fake.sent])

    def test_group_rot_tap_is_rejected(self):
        self.pair(chat=-100, sender=42)
        pid = self._warned(handled=50)
        self.fake.updates.append(cb_update(
            10, -100, f"rot:later:{pid}", sender=42, buttons=_rot_buttons(pid)))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "warned")

    def test_rotate_end_resets_rotation_prompt(self):
        self.pair()
        self._warned(handled=50)
        code, _, _ = self.run_cli("session", "rotate-end")
        self.assertEqual(code, 0)
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"], tg._blank_rotation_prompt())
