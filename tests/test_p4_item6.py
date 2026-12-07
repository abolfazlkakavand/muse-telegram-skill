"""Phase 4 item 6: the two memory options — the main memory stays connected
in both, and the handoff follows the recorded memory_mode."""
from test_telegram import tg, msg
from test_watch import W


class TestMemoryOptions(W):
    def _answer(self, text, mode):
        self.fake.updates.append(msg(10, 111, text))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        code, res, _ = self.run_cli("session", "set-memory-choice",
                                    "--mode", mode, "--message-id", "10")
        self.assertEqual(code, 0)
        return res

    def _handoff(self):
        code, res, _ = self.run_cli("session", "handoff")
        self.assertEqual(code, 0)
        return res["message"]

    def test_handoff_summary_mode_includes_full_summary_and_main_memory(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt",
                     "--state", "asked_memory")
        self._answer("خلاصه کامل", "summary")
        text = self._handoff()
        self.assertIn("Full summary of the previous chat", text)
        self.assertIn("main Muse memory", text)
        self.assertIn("memory show", text)

    def test_handoff_main_mode_has_no_full_summary(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt",
                     "--state", "asked_memory")
        self._answer("حافظه اصلی", "main")
        text = self._handoff()
        self.assertIn("main Muse memory", text)
        self.assertNotIn("Full summary", text)

    def test_handoff_without_answer_defaults_to_main_memory(self):
        self.pair()
        text = self._handoff()
        self.assertIn("main Muse memory", text)
        self.assertNotIn("Full summary", text)

    def test_no_answer_flow_rotates_with_main_memory_default(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt",
                     "--state", "asked_memory")
        # The owner's next message is not an answer to the question.
        self.fake.updates.append(msg(10, 111, "سلام"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        code, res, _ = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "10",
                                    "--memory-mode", "main")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["state"], "confirmed")
        self.assertEqual(res["rotation_prompt"]["memory_mode"], "main")
        self.assertEqual(self.run_cli("session", "rotate-begin")[0], 0)
        text = self._handoff()
        self.assertIn("main Muse memory", text)
        self.assertNotIn("Full summary", text)
