"""v3.9.42: important-only notices + stale-health root fix.

Incident: an environment restart killed both watchmen; the hook
respawned them (gaps 134/152s, journal pair coalesced), then forced
"sustained >2 min" failure notices for both bots from the DEAD
processes' stale health.error_since before the new processes had
completed a first poll, mislabelling the cause as network.

Owner rule now: manual/update immediate; transient network /
self-heal / environment <5 min journal+daily only; sustained >=5 min
exactly one important disconnect and its recovery only if that
disconnect was sent; «Connection is back» only >=5 min (or important
disconnect sent), coalesced. Health is pid-scoped and reset at spawn.
"""
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

ROOT = pathlib.Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location(
    "tg", ROOT / "connectors/telegram/bin/telegram.py")
tg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tg)
SRC = (ROOT / "connectors/telegram/bin/telegram.py").read_text()


class T(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = os.environ.get("TELEGRAM_SKILL_HOME")
        os.environ["TELEGRAM_SKILL_HOME"] = self.tmp.name
        tg.BOT_NAME = "main"
        self.t = 1_800_000_000.0
        self.write_state("main", timezone="Asia/Tehran")

    def tearDown(self):
        if self.old is None:
            os.environ.pop("TELEGRAM_SKILL_HOME", None)
        else:
            os.environ["TELEGRAM_SKILL_HOME"] = self.old
        self.tmp.cleanup()

    def write_state(self, bot, timezone=None):
        d = pathlib.Path(tg._bot_state_dir(bot))
        d.mkdir(parents=True, exist_ok=True)
        st = {"allowed_chats": [111], "owners": [111],
              "config": {"timezone": timezone}, "delivered": {},
              "session": {"rotating_until": 0}}
        (d / "state.json").write_text(json.dumps(st))
        return d

    def n(self, event, reason, dt=0, **kw):
        return tg._side_chat_notice(event, reason, at=self.t + dt, **kw)

    def pend(self):
        return [(x["bot"], x["event"]) for x in tg._pending_side_notices()]

    def test_version_and_notes(self):
        self.assertEqual(tg.VERSION, "3.9.52")
        self.assertIn("3.9.52", tg.RELEASE_NOTES_FA)
        self.assertEqual(tg.NOTICE_IMPORTANT_SECONDS, 300)
        self.assertEqual(tg.RECOVERY_NOTICE_MIN_SECONDS, 300)
        self.assertEqual(tg.CONFLICT_PERMANENT_SECONDS, 300)

    def test_manual_update_immediate_transient_silent(self):
        self.assertTrue(self.n("stopped", "manual", pid=1)["immediate"])
        self.assertTrue(self.n("started", "manual", 10, pid=2)["immediate"])
        self.assertTrue(self.n("stopped", "update", 20, pid=2,
                               from_version="3.9.41",
                               to_version="3.9.42")["immediate"])
        self.assertTrue(self.n("started", "update", 30, pid=3,
                               from_version="3.9.41",
                               to_version="3.9.42")["immediate"])
        # Transient network/crash/409/environment: journal only.
        for i, (ev, rs, kw) in enumerate([
                ("failed", "failure", {"detail": "network timeout"}),
                ("failed", "failure", {"detail": "RuntimeError: boom"}),
                ("failed", "failure",
                 {"detail": "telegram error 409: Conflict"}),
                ("stopped", "unexpected-gap", {"gap_s": 152}),
                ("stopped", "muse-restart", {"gap_s": 134}),
                ("recovered", "hook-recovery", {"gap_s": 152})]):
            self.assertTrue(self.n(ev, rs, 100 + i * 10, pid=9,
                                   **kw)["suppressed"], (ev, rs, kw))
        self.assertEqual(len(self.pend()), 4)  # manual+update pairs only

    def test_threshold_boundary_299_vs_300(self):
        self.assertTrue(self.n("stopped", "unexpected-gap", pid=1,
                               gap_s=299)["suppressed"])
        self.assertTrue(self.n("recovered", "hook-recovery", 10, pid=2,
                               gap_s=299)["suppressed"])
        self.assertEqual(self.pend(), [])
        self.assertTrue(self.n("stopped", "unexpected-gap", 400, pid=2,
                               gap_s=300)["immediate"])
        self.assertTrue(self.n("recovered", "hook-recovery", 410, pid=3,
                               gap_s=300)["immediate"])
        self.assertEqual(self.pend(),
                         [("main", "stopped"), ("main", "recovered")])

    def test_recovery_only_if_important_disconnect_sent(self):
        # Recovery alone never interrupts.
        self.assertTrue(self.n("recovered", "hook-recovery", pid=2,
                               gap_s=60)["suppressed"])
        # Sustained failure announced once; force cannot re-announce.
        self.assertTrue(self.n("failed", "failure", 400, pid=2,
                               detail="network timeout",
                               force=True)["immediate"])
        self.assertTrue(self.n("failed", "failure", 430, pid=2,
                               detail="network timeout",
                               force=True)["suppressed"])
        # Its recovery pairs exactly once.
        self.assertTrue(self.n("recovered", "hook-recovery", 500,
                               pid=3)["immediate"])
        self.assertTrue(self.n("recovered", "hook-recovery", 510,
                               pid=3)["suppressed"])
        self.assertEqual(self.pend(),
                         [("main", "failed"), ("main", "recovered")])

    def test_permanent_webhook_credential_immediate(self):
        self.assertTrue(self.n(
            "failed", "failure",
            detail="telegram error 409: a webhook is active")["immediate"])
        self.assertTrue(self.n(
            "failed", "failure", 400, bot="file",
            detail="telegram error 401 Unauthorized")["immediate"])

    def test_stale_health_restart_scenario_both_bots(self):
        """Exact incident: dead processes left error_since long ago;
        hook respawns both (new pids, gaps <5 min); the next hook tick
        must NOT force sustained failures from stale health."""
        self.write_state("file")
        now = datetime(2026, 12, 15, 2, 2, 36,
                       tzinfo=timezone.utc).timestamp()
        for bot, old_pid, gap in (("main", 900, 134), ("file", 901, 152)):
            d = pathlib.Path(tg._bot_state_dir(bot))
            (d / "health.json").write_text(json.dumps({
                "pid": old_pid, "process_started_at": now - 86400,
                "updated_at": now - gap, "consecutive_errors": 7,
                "error_since": now - 7200, "retrying": True,
                "last_error": "network timeout", "error_code": None}))
            hb = d / "watchman.heartbeat"
            hb.write_text("")
            os.utime(hb, (now - gap, now - gap))
        with mock.patch.object(tg, "_spawn_watchman",
                               side_effect=[(1272, "started"),
                                            (1721, "started")]):
            r = tg.decide_hook(now, False)
        self.assertEqual((r["action"], r["reason"]),
                         ("silent", "watchman-recovered"))
        self.assertEqual(self.pend(), [])
        journal = tg._load_restart_journal()
        self.assertEqual([(x["bot"], x["event"], x["immediate"])
                          for x in journal],
                         [("main", "stopped", False),
                          ("main", "recovered", False),
                          ("file", "stopped", False),
                          ("file", "recovered", False)])
        # Next ticks: new pids alive, stale health still on disk
        # (new process has not polled yet) -> still no forced spam.
        with mock.patch.object(tg, "_watch_pid_in",
                               side_effect=lambda sdir, bot:
                               1272 if bot == "main" else 1721):
            for dt in (30, 120, 600):
                r = tg.decide_hook(now + dt, False)
                self.assertEqual(r["action"], "silent", dt)
        self.assertEqual(self.pend(), [])

    def test_current_process_sustained_error_forces_once_accurate(self):
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        d = pathlib.Path(tg._bot_state_dir("main"))
        # Current pid, first current error 6 min ago, fresh health.
        (d / "health.json").write_text(json.dumps({
            "pid": 4242, "process_started_at": now - 3600,
            "updated_at": now - 10, "consecutive_errors": 12,
            "error_since": now - 360, "retrying": True,
            "last_error": "telegram error 409: Conflict",
            "error_code": 409}))
        with mock.patch.object(tg, "_watch_pid_in", return_value=4242):
            r = tg.decide_hook(now, False)
            self.assertEqual((r["action"], r["reason"]),
                             ("wake", "watchman-notices"))
            # Repeat tick inside the hour: coalesced, no second notice.
            tg.decide_hook(now + 60, False)
        pend = tg._pending_side_notices()
        self.assertEqual(len(pend), 1)
        self.assertEqual(pend[0]["event"], "failed")
        # Accurate cause: 409 conflict, not generic network.
        self.assertIn("برنامهٔ دیگری هم‌زمان", pend[0]["text"])
        self.assertNotIn("ارتباط با تلگرام قطع شده", pend[0]["text"])

    def test_current_process_error_under_5min_silent(self):
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        d = pathlib.Path(tg._bot_state_dir("main"))
        (d / "health.json").write_text(json.dumps({
            "pid": 4242, "process_started_at": now - 3600,
            "updated_at": now - 5, "consecutive_errors": 3,
            "error_since": now - 299, "retrying": True,
            "last_error": "network timeout", "error_code": None}))
        with mock.patch.object(tg, "_watch_pid_in", return_value=4242):
            r = tg.decide_hook(now, False)
        self.assertEqual(r["action"], "silent")
        self.assertEqual(self.pend(), [])

    def test_health_reset_at_spawn_and_no_stale_carryover(self):
        tg._write_json_file(tg.spath("health.json"), {
            "pid": 111, "consecutive_errors": 9,
            "error_since": self.t - 7200, "retrying": True,
            "last_error": "network timeout", "last_ok": "earlier"})
        tg._reset_health_for_process()
        h = tg._read_json_file(tg.spath("health.json"), {})
        self.assertEqual(h["pid"], os.getpid())
        self.assertEqual(h["consecutive_errors"], 0)
        self.assertIsNone(h["error_since"])
        self.assertFalse(h["retrying"])
        self.assertEqual(h["last_ok"], "earlier")
        # _health never inherits a previous error_since.
        tg._write_json_file(tg.spath("health.json"), {
            "pid": 111, "error_since": self.t - 7200})
        tg._health(False, "boom", 1, retrying=True)
        h = tg._read_json_file(tg.spath("health.json"), {})
        self.assertIsNone(h["error_since"])
        self.assertEqual(h["pid"], os.getpid())
        # Spawn path really resets before the first poll.
        self.assertIn("_reset_health_for_process()", SRC)

    def test_sustained_down_forces_once_then_recovery_pairs(self):
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        d = pathlib.Path(tg._bot_state_dir("main"))
        hb = d / "watchman.heartbeat"
        hb.write_text("")
        os.utime(hb, (now - 400, now - 400))  # down 400s already
        with mock.patch.object(tg, "_spawn_watchman",
                               return_value=(None, "failed")):
            r = tg.decide_hook(now, False)
        self.assertEqual((r["action"], r["reason"]),
                         ("wake", "watchman-notices"))
        pend = tg._pending_side_notices()
        self.assertEqual([(x["bot"], x["event"]) for x in pend],
                         [("main", "stopped")])
        # Unknown cause stays unknown, never labelled network.
        self.assertIn("علت دقیق در لاگ ثبت نشده است", pend[0]["text"])
        self.assertNotIn("ارتباط با تلگرام قطع شده", pend[0]["text"])
        # Recovery after the important disconnect pairs immediately.
        with mock.patch.object(tg, "_spawn_watchman",
                               return_value=(555, "started")):
            tg.decide_hook(now + 3600, False)
        self.assertEqual(self.pend(),
                         [("main", "stopped"), ("main", "recovered")])

    def test_connection_is_back_gate_in_source(self):
        self.assertIn("outage_s >= RECOVERY_NOTICE_MIN_SECONDS", SRC)
        self.assertIn("_important_disconnect_pending(BOT_NAME)", SRC)
        self.assertNotIn("قطعی بیش از ۲ دقیقه", SRC)
        self.assertNotIn("now - float(_since) >= 120", SRC)


if __name__ == "__main__":
    unittest.main()
