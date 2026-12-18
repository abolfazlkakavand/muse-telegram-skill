"""v3.9.58 accurate server label + stage2 watchman report/downtime."""
import unittest
from test_telegram import tg

class TestLabel(unittest.TestCase):
    def test_progress_labels_no_muse_prefix(self):
        for label in ("سرور فایل را دانلود می‌کند (۱٪، ۱ از ۸۴ مگابایت)",
                      "سرور فایل را ارسال می‌کند (۵۰٪)"):
            text = tg._status_text({"label": label, "started_at": 0,
                                    "state": "running"}, now=5)
            self.assertIn(label, text)
            self.assertNotIn("میوز داره", text)

class TestDaily(unittest.TestCase):
    def test_env_separate_from_real(self):
        events = [
            {"event": "stopped", "reason": "muse-restart", "bot": "main", "gap_s": 322},
            {"event": "started", "reason": "muse-restart", "bot": "main", "gap_s": 322},
            {"event": "stopped", "reason": "unexpected-gap", "bot": "file", "gap_s": 60},
        ]
        text = tg._daily_report_text("2026-12-16", events, None)
        self.assertIn("ری‌استارت محیط", text)
        self.assertIn("قطعی واقعی ثبت‌شده", text)
        self.assertIn("طولانی‌ترین قطعی واقعی", text)
        self.assertNotIn("322", text.replace("۳۲۲", "322"))
