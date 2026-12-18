"""Contract: durable state — healthy / old / corrupt."""
import os
import stat
import unittest

try:
    from .harness import ContractBase, assert_subset, fixture
except ImportError:
    from harness import ContractBase, assert_subset, fixture

CASES = fixture("state_cases.json")["cases"]


class TestStateCases(ContractBase):
    def test_fixture_cases(self):
        for case in CASES:
            with self.subTest(case=case["name"]):
                # Fresh home per case: no leftover .bak from a prior case.
                for name in ("state.json", "state.json.bak"):
                    path = os.path.join(self.home, name)
                    if os.path.exists(path):
                        os.unlink(path)
                if "state_raw" in case:
                    self.write_state(case["state_raw"])
                elif case.get("state") is not None:
                    self.write_state(case["state"])
                if case.get("backup") is not None:
                    self.write_backup(case["backup"])
                self.assert_case(case)

    def test_old_state_upgraded_on_save_without_losing_pairing(self):
        # A command that saves state (ack) must persist the normalized
        # current-version shape and keep offset/pairing intact.
        self.write_state({"version": 3, "offset": 7,
                          "allowed_chats": [111], "owners": [111],
                          "done": [1]})
        code, out, _, proc = self.run_cli("ack", "--ids", "6")
        self.assertEqual(code, 0, proc.stderr)
        st = self.read_state()
        self.assertEqual(st["version"], 4)
        self.assertEqual(st["offset"], 7)
        self.assertEqual(st["allowed_chats"], [111])
        self.assertNotIn("done", st)
        for key in ("delivered", "config", "session", "owners"):
            self.assertIn(key, st)

    def test_save_keeps_previous_good_state_as_backup(self):
        self.write_state({"version": 4, "offset": 7,
                          "allowed_chats": [111], "owners": [111]})
        code, _, _, proc = self.run_cli("ack", "--ids", "6")
        self.assertEqual(code, 0, proc.stderr)
        bak = os.path.join(self.home, "state.json.bak")
        self.assertTrue(os.path.exists(bak))
        # Corrupt the main file: the backup just written must recover.
        self.write_state("{corrupt")
        code, out, _, proc = self.run_cli("chats")
        self.assertEqual(code, 0, proc.stderr)
        assert_subset(self, out, {"ok": True, "allowed_chats": [111]})

    def test_state_dir_and_file_permissions(self):
        self.write_state({"version": 4, "offset": 7,
                          "allowed_chats": [111], "owners": [111]})
        code, _, _, proc = self.run_cli("ack", "--ids", "6")
        self.assertEqual(code, 0, proc.stderr)
        self.assertEqual(stat.S_IMODE(os.stat(self.home).st_mode), 0o700)
        self.assertEqual(
            stat.S_IMODE(os.stat(
                os.path.join(self.home, "state.json")).st_mode), 0o600)

    def test_file_bot_state_is_separate(self):
        self.write_state({"version": 4, "offset": 5,
                          "allowed_chats": [111], "owners": [111]})
        self.write_state({"version": 4, "offset": 9,
                          "allowed_chats": [222], "owners": [222]},
                         bot="file")
        code, out, _, _ = self.run_cli("chats")
        self.assertEqual((code, out["allowed_chats"]), (0, [111]))
        code, out, _, _ = self.run_cli("--bot", "file", "chats")
        self.assertEqual((code, out["allowed_chats"]), (0, [222]))


if __name__ == "__main__":
    unittest.main()
