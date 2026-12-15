"""v3.9.42: every disconnect/connect notice explains itself.

Update notices carry the version transition and a short tidy
changelog; manual/auto/crash/network/409/webhook/token/Muse-restart
notices carry a plain cause, version/PID, downtime on reconnect and
what recovery did. Unknown causes stay unknown.
"""
import importlib.util
import os
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location(
    "tg", ROOT / "connectors/telegram/bin/telegram.py")
tg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tg)


class T(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = os.environ.get("TELEGRAM_SKILL_HOME")
        os.environ["TELEGRAM_SKILL_HOME"] = self.tmp.name
        tg.BOT_NAME = "main"
        self.t = 1_800_000_000.0

    def tearDown(self):
        if self.old is None:
            os.environ.pop("TELEGRAM_SKILL_HOME", None)
        else:
            os.environ["TELEGRAM_SKILL_HOME"] = self.old
        self.tmp.cleanup()

    def n(self, event, reason, dt=0, **kw):
        return tg._side_chat_notice(event, reason, at=self.t + dt, **kw)

    def test_version_and_bundled_notes(self):
        self.assertEqual(tg.VERSION, "3.9.50")
        self.assertIn(tg.VERSION, tg.RELEASE_NOTES_FA)
        self.assertTrue(2 <= len(tg.RELEASE_NOTES_FA[tg.VERSION]) <= 4)

    def test_update_pair_transition_downtime_changelog_both_bots(self):
        for bot, pid in (("main", 13810), ("file", 9534)):
            down = self.n("stopped", "update", bot=bot, pid=pid,
                          from_version="3.9.40", to_version="3.9.50")
            self.assertIn("به‌روزرسانی اسکیل از نسخه ⁦3.9.40⁩ "
                          "به نسخه ⁦3.9.50⁩", down["text"])
            self.assertIn("نسخه فعلی: ⁦3.9.40⁩", down["text"])
            self.assertNotIn("تغییرات این نسخه", down["text"])
            up = self.n("started", "update", 2, bot=bot, pid=pid,
                        from_version="3.9.40", to_version="3.9.50")
            self.assertIn("نسخه فعلی: ⁦3.9.50⁩", up["text"])
            self.assertIn("مدت قطعی: ⁦2⁩ ثانیه", up["text"])
            self.assertIn("بازیابی: نسخهٔ جدید اجرا شد", up["text"])
            self.assertIn("📋 تغییرات این نسخه:", up["text"])
            self.assertIn("• واچمن هم‌زمان با جواب دوباره شروع می‌شود", up["text"])
            self.assertEqual(up["from_version"], "3.9.40")
            self.assertEqual(up["to_version"], "3.9.50")
            self.assertTrue(up["changes"])
        pend = tg._pending_side_notices()
        self.assertEqual([(x["bot"], x["event"]) for x in pend],
                         [("main", "stopped"), ("main", "started"),
                          ("file", "stopped"), ("file", "started")])
        # Queue metadata survives for side-chat + Telegram relay.
        self.assertEqual(pend[-1]["changes"], up["changes"])

    def test_update_changelog_from_release_notes_sanitized_capped(self):
        notes = ("# Release\n- **Fast** [recovery](https://x.example)\n"
                 "- Fast recovery\n- " + "x" * 300 + "\n"
                 "- third\n- fourth\n- fifth\n")
        up = self.n("started", "update", pid=1,
                    from_version="3.9.40", to_version="9.9.9",
                    changes=notes)
        self.assertIn("• Fast recovery", up["text"])
        self.assertNotIn("https://", up["text"])
        self.assertNotIn("**", up["text"])
        self.assertLessEqual(len(up["changes"]), 4)
        self.assertLess(len(up["text"]), 1200)

    def test_update_unknown_changelog_honest_fallback(self):
        up = self.n("started", "update", pid=1,
                    from_version="1.0.0", to_version="1.0.1")
        self.assertIn("جزئیات تغییرات این نسخه در یادداشت انتشار "
                      "ثبت نشده است", up["text"])

    def test_manual_owner_stop_and_reconnect(self):
        down = self.n("stopped", "manual", pid=1)
        self.assertIn("دلیل: با دستور دستی متوقف شد", down["text"])
        up = self.n("started", "manual", 95, pid=2, gap_s=95)
        self.assertIn("مدت قطعی: ⁦1⁩ دقیقه و ⁦35⁩ ثانیه", up["text"])
        self.assertIn("بازیابی: اتصال برگشت", up["text"])
        stop = self.n("stopped", "owner-stop", 200, pid=2)
        self.assertIn("/stop", stop["text"])
        self.assertIn("خاموش می‌ماند", stop["text"])

    def test_auto_unknown_and_claude_restart(self):
        down = self.n("stopped", "unexpected-gap", pid=1)
        self.assertIn("علت دقیق در لاگ ثبت نشده است", down["text"])
        up = self.n("recovered", "hook-recovery", 42, pid=2, gap_s=42)
        self.assertIn("نگهبان خودکار", up["text"])
        self.assertIn("مدت قطعی: ⁦42⁩ ثانیه", up["text"])
        down = self.n("stopped", "muse-restart", 1000, pid=2)
        self.assertIn("محیط Muse ری‌استارت شد", down["text"])
        up = self.n("recovered", "muse-restart", 1042, pid=3, gap_s=42)
        self.assertIn("نگهبان خودکار واچمن را دوباره راه انداخت",
                      up["text"])

    def test_failure_causes_distinguished(self):
        cases = [
            ("telegram error 409: Conflict lasted >2 minutes",
             "برنامهٔ دیگری هم‌زمان"),
            ("telegram error 409: a webhook is active",
             "webhook روی ربات فعال است"),
            ("telegram error 401 Unauthorized", "توکن ربات معتبر نیست"),
            ("network timeout", "ارتباط با تلگرام قطع شده"),
            ("RuntimeError: boom", "خطای داخلی"),
        ]
        for i, (detail, expected) in enumerate(cases):
            # Fresh state per case: coalescing must not hide the text.
            with tempfile.TemporaryDirectory() as tmp:
                os.environ["TELEGRAM_SKILL_HOME"] = tmp
                notice = self.n("failed", "failure", pid=10 + i,
                                detail=detail, force=True)
                self.assertIn(expected, notice["text"], detail)
                self.assertIn("نسخه فعلی: ⁦3.9.50⁩", notice["text"])
                self.assertIn("وضعیت:", notice["text"])
        os.environ["TELEGRAM_SKILL_HOME"] = self.tmp.name

    def test_duration_format(self):
        self.assertEqual(tg._format_duration_fa(2), "⁦2⁩ ثانیه")
        self.assertEqual(tg._format_duration_fa(95),
                         "⁦1⁩ دقیقه و ⁦35⁩ ثانیه")
        self.assertEqual(tg._format_duration_fa(3661),
                         "⁦1⁩ ساعت و ⁦1⁩ دقیقه")
        self.assertIsNone(tg._format_duration_fa("x"))


if __name__ == "__main__":
    unittest.main()
