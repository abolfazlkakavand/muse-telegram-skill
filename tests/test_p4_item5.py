"""Phase 4 item 5: the memory question — mem:* taps record the choice and
confirm the rotation."""
from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update


def _mem_buttons():
    return [[{"text": "یه خلاصه کامل از چت فعلی برای چت بعدی",
              "callback_data": "mem:summary"}],
            [{"text": "استفاده از حافظه اصلی Muse",
              "callback_data": "mem:main"}]]


class TestMemoryQuestion(W):
    def _asked_memory(self):
        code, _, _ = self.run_cli("session", "set-rotation-prompt",
                                  "--state", "asked_memory")
        self.assertEqual(code, 0)

    def _tap(self, data, uid=10, chat=111, sender=None):
        self.fake.updates.append(cb_update(
            uid, chat, data, sender=sender, buttons=_mem_buttons()))
        return self.watch()

    def test_mem_summary_tap_records_choice_and_confirms(self):
        self.pair()
        self._asked_memory()
        code, res, _ = self._tap("mem:summary")
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["callback"]["data"], "mem:summary")
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "confirmed")
        self.assertEqual(st["rotation_prompt"]["memory_mode"], "summary")
        kb = [b for meth, b, _ in self.fake.calls
              if meth == "editMessageReplyMarkup"]
        self.assertTrue(kb)
        self.assertEqual(self.run_cli("session", "rotate-begin")[0], 0)

    def test_mem_main_tap_records_choice_and_confirms(self):
        self.pair()
        self._asked_memory()
        code, res, _ = self._tap("mem:main")
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "confirmed")
        self.assertEqual(st["rotation_prompt"]["memory_mode"], "main")

    def test_mem_tap_rejected_when_no_question_was_asked(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt", "--state", "warned")
        code, res, _ = self._tap("mem:summary")
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "warned")
        self.assertIsNone(st["rotation_prompt"]["memory_mode"])

    def test_mem_tap_rejected_for_unknown_mode(self):
        self.pair()
        self._asked_memory()
        code, res, _ = self._tap("mem:bogus")
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "asked_memory")

    def test_mem_tap_rejected_for_non_owner(self):
        self.pair()
        self._asked_memory()
        code, res, _ = self._tap("mem:summary", sender=999)
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "asked_memory")

    def test_mem_tap_rejected_in_group(self):
        self.pair(chat=-100, sender=42)
        # No owner private chat exists in this setup, so the CLI gate for
        # asked_memory would fail closed; set the pending question directly
        # to test the tap handler itself.
        with tg.state_lock():
            st = tg.load_state()
            st["rotation_prompt"]["state"] = "asked_memory"
            tg.save_state(st)
        code, res, _ = self._tap("mem:summary", chat=-100, sender=42)
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "asked_memory")

    def test_second_mem_tap_is_rejected(self):
        self.pair()
        self._asked_memory()
        self._tap("mem:summary")
        code, res, _ = self._tap("mem:main", uid=11)
        self.assertEqual((code, res["event"]), (0, "idle"))
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["memory_mode"], "summary")
