"""v3.9.40: brief network resets must not become >=60s outages.

Daily ~04:43 Tehran "Connection is back" notices (errors=2) came from
the old linear 5/10/15...s poll backoff plus long-poll timeouts
stretching a brief reset past the recovery-notice threshold. Transient
errors now retry 1/2/4/8/15/30, 409 retries 10/20/30, 429 keeps
retry_after, and only a real >=5 min outage notifies (v3.9.42).
"""
import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location(
    "tg", ROOT / "connectors/telegram/bin/telegram.py")
tg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tg)
SRC = (ROOT / "connectors/telegram/bin/telegram.py").read_text()


class T(unittest.TestCase):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.47")

    def test_transient_backoff_fast_and_bounded(self):
        for code in (None, 500, 502, 503):
            seq = [tg._poll_error_backoff(n, code) for n in range(1, 10)]
            self.assertEqual(seq, [1, 2, 4, 8, 15, 30, 30, 30, 30], code)

    def test_conflict_backoff_slower_bounded(self):
        seq = [tg._poll_error_backoff(n, 409) for n in range(1, 7)]
        self.assertEqual(seq, [10, 20, 30, 30, 30, 30])

    def test_rate_limit_keeps_retry_after(self):
        self.assertEqual(tg._poll_error_backoff(1, 429, 17), 17)
        self.assertEqual(tg._poll_error_backoff(5, 429, 90), 90)
        # No usable retry_after: bounded transient schedule, never 0/None.
        self.assertEqual(tg._poll_error_backoff(1, 429, None), 1)
        self.assertEqual(tg._poll_error_backoff(1, 429, 0), 1)

    def test_brief_reset_two_errors_stays_under_notice_threshold(self):
        # Observed pattern: errors=2. Backoff total is now 1+2=3s; even
        # adding two full 25s long-poll waits stays far under the
        # 5-minute important-notice threshold.
        total = sum(tg._poll_error_backoff(n, None) for n in (1, 2))
        self.assertEqual(total, 3)
        self.assertLess(total + 2 * 25, tg.RECOVERY_NOTICE_MIN_SECONDS)

    def test_real_outage_notice_not_hidden(self):
        self.assertEqual(tg.RECOVERY_NOTICE_MIN_SECONDS, 300)
        self.assertIn("outage_s >= RECOVERY_NOTICE_MIN_SECONDS", SRC)
        self.assertIn('"Connection is back (outage:', SRC)

    def test_error_kinds_secret_free(self):
        self.assertEqual(tg._poll_error_kind(None), "network")
        self.assertEqual(tg._poll_error_kind(502), "server")
        self.assertEqual(tg._poll_error_kind(409), "conflict")
        self.assertEqual(tg._poll_error_kind(429), "rate_limited")
        self.assertEqual(tg._poll_error_kind(400), "other")

    def test_recovery_log_diagnostics(self):
        for field in ("duration_s=round(outage_s, 1)",
                      "error_codes=list(outage_error_codes)",
                      "last_error_code=outage_last_error_code",
                      "error_kinds=list(outage_error_kinds)"):
            self.assertIn(field, SRC)
        # Logged for every recovery, not only >=5 min ones: the log call
        # precedes the notice-threshold check.
        self.assertLess(SRC.index('log_event("outage_recovered"'),
                        SRC.index("outage_s >= RECOVERY_NOTICE_MIN_SECONDS"))

    def test_old_linear_backoff_gone_and_fatal_unchanged(self):
        self.assertNotIn("min(60, 5 * errors)", SRC)
        self.assertIn("if code in (401, 404):", SRC)
        self.assertIn("CONFLICT_PERMANENT_SECONDS = 300", SRC)
        self.assertIn('fatal_kind = "max-errors"', SRC)


if __name__ == "__main__":
    unittest.main()
