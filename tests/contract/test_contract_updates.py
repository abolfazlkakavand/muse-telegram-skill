"""Contract: Telegram update ordering + typing before processing."""
import copy
import time
import unittest

try:
    from .harness import ContractBase, assert_subset, fixture, paired_state
except ImportError:
    from harness import ContractBase, assert_subset, fixture, paired_state

FX = fixture("updates_ordering.json")


class TestUpdateOrdering(ContractBase):
    def test_batch_order_offset_and_stranger_ignored(self):
        self.write_state(paired_state(FX))
        self.set_scenario({"updates": FX["batch"]})
        code, out, _, proc = self.run_cli("watch", "--max-loops", "1")
        self.assertEqual(code, 0, proc.stderr)
        expect = FX["batch_expect"]
        assert_subset(self, out, {"ok": True, "event": expect["event"],
                                  "ack_ids": expect["ack_ids"]})
        self.assertEqual([m["text"] for m in out["messages"]],
                         expect["texts_in_order"])
        self.assertNotIn(expect["absent_text"], proc.stdout)
        st = self.read_state()
        self.assertEqual(st["offset"], expect["offset_after"])
        self.assertEqual(sorted(st["delivered"], key=int), ["10", "12"])

    def test_unacked_not_redelivered_inside_lease_then_ack_clears(self):
        self.write_state(paired_state(FX))
        self.set_scenario({"updates": [FX["owner_message"]]})
        code, out, _, _ = self.run_cli("watch", "--max-loops", "1")
        self.assertEqual((code, out["event"], out["ack_ids"]),
                         (0, "messages", [10]))
        # Same update still offered by Telegram (offset now past it):
        # the inbox lease prevents an immediate duplicate wake.
        code, out, _, _ = self.run_cli("watch", "--max-loops", "1")
        self.assertEqual((code, out["event"]), (0, "idle"))
        code, out, _, _ = self.run_cli("ack", "--ids", "10")
        self.assertEqual((code, out["acked"]), (0, 1))
        self.assertEqual(self.read_state()["delivered"], {})

    def test_typing_fired_before_processing_advances_offset(self):
        spec = FX["typing_before_processing"]
        st = paired_state(FX)
        st["bot_username"] = spec["state_bot_username"]
        self.write_state(st)
        self.set_scenario({"updates": [spec["update"]],
                           "delay": spec["delay"]})
        code, out, _, proc = self.run_cli("watch", "--max-loops", "1")
        self.assertEqual(code, 0, proc.stderr)
        typing = self.wait_fake_method("sendChatAction")
        self.assertTrue(typing, "typing was never sent")
        self.assertEqual(typing[0]["body"].get("chat_id"), 111)
        self.assertEqual(typing[0]["body"].get("action"), "typing")
        # Fired at raw receipt: durable offset had not yet advanced.
        self.assertEqual(typing[0]["state_offset"],
                         spec["expect_typing_state_offset"])
        methods = self.fake_methods()
        self.assertLess(methods.index("sendChatAction"),
                        methods.index(spec["expect_typing_before"]))
        self.assertEqual(self.read_state()["offset"],
                         spec["expect_offset_after"])

    def test_owner_message_gets_typing(self):
        self.write_state(paired_state(FX))
        self.set_scenario({"updates": [FX["owner_message"]]})
        code, out, _, _ = self.run_cli("watch", "--max-loops", "1")
        self.assertEqual((code, out["event"]), (0, "messages"))
        typing = self.wait_fake_method("sendChatAction")
        self.assertTrue(typing)
        self.assertEqual(typing[0]["body"].get("chat_id"), 111)

    def test_no_typing_cases(self):
        for case in FX["no_typing_cases"]:
            with self.subTest(case=case["name"]):
                st = paired_state(FX)
                if case.get("config_ack"):
                    st["config"] = {"ack": case["config_ack"]}
                self.write_state(st)
                self.set_scenario({"updates": [case["update"]]})
                code, _, _, proc = self.run_cli("watch", "--max-loops", "1")
                self.assertEqual(code, 0, proc.stderr)
                time.sleep(0.4)  # a forked typing child would land here
                self.assertNotIn("sendChatAction", self.fake_methods())


if __name__ == "__main__":
    unittest.main()
