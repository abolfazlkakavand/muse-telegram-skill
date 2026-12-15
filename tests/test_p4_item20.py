"""Phase 4 item 20: weekly and token usage alerts (usage record) + /used with tokens."""
import unittest

from test_telegram import Base, tg

R1 = "2026-12-06T06:06"
R2 = "2026-12-13T06:06"


class TestUsageRecord(Base):
    def _record(self, weekly, reset, token, left):
        code, res, _ = self.run_cli(
            "usage", "record",
            "--weekly-pct", str(weekly), "--weekly-reset", reset,
            "--token-pct", str(token), "--tokens-left", left)
        self.assertEqual(code, 0, res)
        return res

    def _usage(self):
        return tg.load_state()["usage"]

    def test_usage_defaults_and_normalize(self):
        blank = tg._blank_usage()
        self.assertEqual(blank, {"weekly_pct": None, "weekly_reset": None,
                                 "weekly_alerted": 0, "token_pct": None,
                                 "tokens_left": None, "token_alerted": 0,
                                 "weekly_exhausted": False, "checked_at": None})
        self.assertEqual(tg._normalize_state({})["usage"], blank)
        bad = tg._normalize_state({"usage": {
            "weekly_pct": 101, "weekly_reset": 5, "weekly_alerted": -1,
            "token_pct": "x", "tokens_left": 123, "token_alerted": 200,
            "weekly_exhausted": "yes"}})["usage"]
        self.assertEqual(bad, blank)
        good = tg._normalize_state({"usage": {
            "weekly_pct": 66, "weekly_reset": R1, "weekly_alerted": 60,
            "token_pct": 3, "tokens_left": "18B tokens left",
            "token_alerted": 0, "weekly_exhausted": True}})["usage"]
        self.assertEqual(good["weekly_pct"], 66)
        self.assertEqual(good["weekly_reset"], R1)
        self.assertEqual(good["weekly_alerted"], 60)
        self.assertTrue(good["weekly_exhausted"])

    def test_tokens_absent(self):
        self.assertTrue(tg._tokens_absent(None))
        self.assertTrue(tg._tokens_absent(""))
        self.assertTrue(tg._tokens_absent("0"))
        self.assertTrue(tg._tokens_absent("0 tokens left"))
        self.assertFalse(tg._tokens_absent("18B tokens left"))
        self.assertFalse(tg._tokens_absent("1B"))
        # The free text "0B tokens left" alone does not say "absent"
        # (it starts with "0B", not "0 "), so the percentage decides.
        self.assertFalse(tg._tokens_absent("0B tokens left"))
        self.assertTrue(tg._tokens_absent("0B tokens left", 100))
        self.assertTrue(tg._tokens_absent("18B tokens left", 100))
        self.assertFalse(tg._tokens_absent("0B tokens left", 50))

    def test_thresholds_one_by_one(self):
        for pct, key in ((20, "weekly_20"), (40, "weekly_40"),
                         (60, "weekly_60"), (80, "weekly_80"),
                         (95, "weekly_95")):
            res = self._record(pct, R1, 0, "18B tokens left")
            self.assertEqual(res["alerts"], [key])
        self.assertEqual(self._usage()["weekly_alerted"], 95)

    def test_jump_fires_only_latest(self):
        res = self._record(15, R1, 0, "18B tokens left")
        self.assertEqual(res["alerts"], [])
        res = self._record(45, R1, 0, "18B tokens left")
        self.assertEqual(res["alerts"], ["weekly_40"])

    def test_no_repeat_below_next_threshold(self):
        self.assertEqual(self._record(25, R1, 0, "18B")["alerts"],
                         ["weekly_20"])
        self.assertEqual(self._record(26, R1, 0, "18B")["alerts"], [])

    def test_first_record_fires_latest_crossed(self):
        res = self._record(66, R1, 0, "18B tokens left")
        self.assertEqual(res["alerts"], ["weekly_60"])

    def test_weekly_95_returns_usage_for_the_message(self):
        res = self._record(95, R1, 3, "18B tokens left")
        self.assertEqual(res["alerts"], ["weekly_95"])
        self.assertNotIn("usage", res)  # quiet output, no echo
        saved = tg.load_state()["usage"]
        self.assertEqual(saved["weekly_pct"], 95)
        self.assertEqual(saved["token_pct"], 3)
        self.assertEqual(saved["tokens_left"], "18B tokens left")
        self.assertEqual(saved["weekly_reset"], R1)

    def test_weekly_100_with_tokens(self):
        res = self._record(100, R1, 0, "18B tokens left")
        self.assertEqual(res["alerts"], ["weekly_100"])
        self.assertTrue(self._usage()["weekly_exhausted"])
        self.assertEqual(self._usage()["weekly_alerted"], 100)

    def test_weekly_100_no_tokens(self):
        res = self._record(100, R1, 0, "0 tokens left")
        self.assertEqual(res["alerts"], ["weekly_100_no_tokens"])
        self.assertTrue(self._usage()["weekly_exhausted"])

    def test_token_95_and_100(self):
        res = self._record(10, R1, 95, "18B tokens left")
        self.assertEqual(res["alerts"], ["token_95"])
        res = self._record(10, R1, 100, "0 tokens left")
        self.assertEqual(res["alerts"], ["token_100"])
        self.assertEqual(self._usage()["token_alerted"], 100)

    def test_weekly_and_token_together(self):
        res = self._record(80, R1, 95, "18B tokens left")
        self.assertEqual(res["alerts"], ["weekly_80", "token_95"])

    def test_both_exhausted_is_one_combined_alert(self):
        res = self._record(100, R1, 100, "0 tokens left")
        self.assertEqual(res["alerts"], ["both_exhausted"])
        self.assertTrue(self._usage()["weekly_exhausted"])

    def test_weekly_100_then_token_100_is_both_exhausted(self):
        res = self._record(100, R1, 50, "18B tokens left")
        self.assertEqual(res["alerts"], ["weekly_100"])
        self.assertTrue(self._usage()["weekly_exhausted"])
        res = self._record(100, R1, 100, "0B tokens left")
        self.assertEqual(res["alerts"], ["both_exhausted"])
        self.assertEqual(self._usage()["token_alerted"], 100)

    def test_reset_detection(self):
        self.assertEqual(self._record(80, R1, 0, "18B")["alerts"],
                         ["weekly_80"])
        res = self._record(10, R2, 0, "18B")
        self.assertEqual(res["alerts"], ["weekly_reset"])
        usage = self._usage()
        self.assertEqual(usage["weekly_alerted"], 0)
        self.assertFalse(usage["weekly_exhausted"])
        self.assertEqual(usage["weekly_reset"], R2)
        self.assertEqual(usage["weekly_pct"], 10)

    def test_reset_after_exhaustion(self):
        self.assertEqual(self._record(100, R1, 0, "18B")["alerts"],
                         ["weekly_100"])
        res = self._record(5, R2, 0, "18B")
        self.assertEqual(res["alerts"], ["weekly_reset_after_exhaustion"])
        self.assertFalse(self._usage()["weekly_exhausted"])

    def test_stale_100_dropped_on_reset(self):
        self.assertEqual(self._record(100, R1, 0, "18B")["alerts"],
                         ["weekly_100"])
        # The reset supersedes the pending 100% alert: only the reset
        # notice goes out, never the stale "quota exhausted" message.
        res = self._record(100, R2, 0, "18B")
        self.assertEqual(res["alerts"], ["weekly_reset_after_exhaustion"])

    def test_token_alerted_survives_reset(self):
        self.assertEqual(self._record(10, R1, 95, "18B")["alerts"],
                         ["token_95"])
        self.assertEqual(self._record(10, R2, 95, "18B")["alerts"],
                         ["weekly_reset"])
        self.assertEqual(self._record(10, R2, 96, "18B")["alerts"], [])
        self.assertEqual(self._record(10, R2, 100, "18B")["alerts"],
                         ["token_100"])

    def test_record_requires_args(self):
        code, _, err = self.run_cli("usage", "record",
                                    "--weekly-reset", R1,
                                    "--token-pct", "0",
                                    "--tokens-left", "18B")
        self.assertEqual(code, 2)
        self.assertIn("--weekly-pct", err["error"])
        code, _, err = self.run_cli("usage", "record",
                                    "--weekly-pct", "101",
                                    "--weekly-reset", R1,
                                    "--token-pct", "0",
                                    "--tokens-left", "18B")
        self.assertEqual(code, 2)
        self.assertIn("between 0 and 100", err["error"])
        code, _, err = self.run_cli("usage", "record",
                                    "--weekly-pct", "10",
                                    "--token-pct", "0",
                                    "--tokens-left", "18B")
        self.assertEqual(code, 2)
        self.assertIn("--weekly-reset", err["error"])
        code, _, err = self.run_cli("usage", "record",
                                    "--weekly-pct", "10",
                                    "--weekly-reset", R1,
                                    "--tokens-left", "18B")
        self.assertEqual(code, 2)
        self.assertIn("--token-pct", err["error"])
        code, _, err = self.run_cli("usage", "record",
                                    "--weekly-pct", "10",
                                    "--weekly-reset", R1,
                                    "--token-pct", "0")
        self.assertEqual(code, 2)
        self.assertIn("--tokens-left", err["error"])

    def test_record_persists_state(self):
        self._record(80, R1, 5, "18B tokens left")
        usage = self._usage()
        self.assertEqual(usage["weekly_pct"], 80)
        self.assertEqual(usage["weekly_reset"], R1)
        self.assertEqual(usage["token_pct"], 5)
        self.assertEqual(usage["tokens_left"], "18B tokens left")
        self.assertEqual(usage["weekly_alerted"], 80)


if __name__ == "__main__":
    unittest.main()
