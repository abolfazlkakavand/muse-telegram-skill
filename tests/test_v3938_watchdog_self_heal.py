import importlib.util, json, os, pathlib, tempfile, unittest
from datetime import datetime, timezone
from unittest import mock
ROOT = pathlib.Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location(
    "tg", ROOT / "connectors/telegram/bin/telegram.py")
tg = importlib.util.module_from_spec(spec); spec.loader.exec_module(tg)

class T(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = os.environ.get("TELEGRAM_SKILL_HOME")
        os.environ["TELEGRAM_SKILL_HOME"] = self.tmp.name
        tg.BOT_NAME = "main"
        self.write_state("main", timezone="Asia/Tehran")
    def tearDown(self):
        if self.old is None: os.environ.pop("TELEGRAM_SKILL_HOME", None)
        else: os.environ["TELEGRAM_SKILL_HOME"] = self.old
        self.tmp.cleanup()
    def write_state(self, bot, timezone=None, delivered=None):
        d = pathlib.Path(tg._bot_state_dir(bot)); d.mkdir(parents=True, exist_ok=True)
        st = {"allowed_chats": [111], "owners": [111],
              "config": {"timezone": timezone}, "delivered": delivered or {},
              "session": {"rotating_until": 0}}
        (d / "state.json").write_text(json.dumps(st))
        return d
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.42")
    def test_both_bots_recovered_short_gap_journal_only(self):
        # Environment restart, both respawned quickly (<5 min gap):
        # journal/daily only, no wake, no pending spam (v3.9.42).
        self.write_state("file")
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        with mock.patch.object(tg, "_spawn_watchman",
                               side_effect=[(101, "started"), (102, "started")]) as spawn:
            r = tg.decide_hook(now, False)
        self.assertEqual(spawn.call_count, 2)
        self.assertEqual((r["action"], r["reason"]), ("silent", "watchman-recovered"))
        self.assertEqual([(x["bot"], x["event"]) for x in tg._load_restart_journal()],
                         [("main", "stopped"), ("main", "recovered"),
                          ("file", "stopped"), ("file", "recovered")])
        self.assertTrue(all(not x["immediate"]
                            for x in tg._load_restart_journal()))
        self.assertEqual(tg._pending_side_notices(), [])
    def test_intentional_stop_never_revived(self):
        d = pathlib.Path(tg._bot_state_dir("main")); (d / "watchman.stopped").write_text("x")
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        with mock.patch.object(tg, "_spawn_watchman") as spawn:
            r = tg.decide_hook(now, False)
        spawn.assert_not_called(); self.assertEqual(r["reason"], "intentionally-stopped")
    def test_permanent_credential_retries_hourly_forever(self):
        d = pathlib.Path(tg._bot_state_dir("main"))
        (d / "health.json").write_text(json.dumps(
            {"last_error": "telegram error 401", "error_code": 401,
             "fatal_kind": "credential", "retrying": False}))
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        with mock.patch.object(tg, "_spawn_watchman", return_value=(None, "failed")) as spawn:
            r1 = tg.decide_hook(now, False)
            r2 = tg.decide_hook(now + 1800, False)
            r3 = tg.decide_hook(now + 3601, False)
        self.assertEqual(spawn.call_count, 2)
        # First failure queues one disconnect notice and wakes once;
        # the backoff retry inside the hour stays silent.
        self.assertEqual((r1["action"], r1["reason"]), ("wake", "watchman-notices"))
        # Unacked notice re-wakes at most every 10 minutes.
        self.assertEqual(r2["reason"], "watchman-notices")
        self.assertEqual(r2["details"]["backoff"], ["main"])
        self.assertNotIn("disable", json.dumps([r1, r2, r3]))
    def test_daily_report_previous_day_0900_tehran_once(self):
        # 2026-12-15 09:00 Asia/Tehran = 05:30 UTC.
        yesterday = datetime(2026, 12, 14, 10, 0, tzinfo=timezone.utc).timestamp()
        tg._record_restart_event("recovered", "hook-recovery", bot="main", pid=1, gap_s=42, at=yesterday)
        tg._record_restart_event("failed", "failure", bot="file", pid=2, detail="crash", at=yesterday + 60)
        before = datetime(2026, 12, 15, 5, 29, tzinfo=timezone.utc).timestamp()
        at9 = datetime(2026, 12, 15, 5, 30, tzinfo=timezone.utc).timestamp()
        with mock.patch.object(tg, "_watch_pid_in", return_value=123), \
             mock.patch.object(tg, "_send_watchman_notice", return_value=True) as send:
            self.assertEqual(tg.decide_hook(before, False)["reason"], "heartbeat-fresh")
            r = tg.decide_hook(at9, False)
            r2 = tg.decide_hook(at9 + 60, False)
        self.assertEqual((r["action"], r["reason"]), ("wake", "watchman-daily-report"))
        self.assertEqual(r["details"]["report_date"], "2026-12-14")
        self.assertEqual(r2["reason"], "heartbeat-fresh")
        send.assert_called_once()
        pend = tg._pending_side_notices(); self.assertEqual(len(pend), 1)
        self.assertIn("گزارش روزانهٔ واچمن — 2026-12-14", pend[0]["text"])
        self.assertIn("42", pend[0]["text"])
    def test_no_events_no_daily_wake(self):
        at9 = datetime(2026, 12, 15, 5, 30, tzinfo=timezone.utc).timestamp()
        with mock.patch.object(tg, "_watch_pid_in", return_value=123):
            r = tg.decide_hook(at9, False)
        self.assertEqual(r["reason"], "heartbeat-fresh")
        self.assertEqual(tg._pending_side_notices(), [])
    def test_legacy_routine_notices_suppressed(self):
        tg._queue_side_notice({"bot": "main", "event": "started", "reason": "restart",
                               "pid": 9, "version": tg.VERSION, "text": "old"})
        self.assertEqual(tg._pending_side_notices(), [])
    def test_hung_watchman_killed_and_respawned(self):
        d = pathlib.Path(tg._bot_state_dir("main"))
        now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc).timestamp()
        for name in ("watchman.alive", "watchman.heartbeat"):
            p = d / name; p.write_text(""); os.utime(p, (now - 400, now - 400))
        with mock.patch.object(tg, "_watch_pid_in", side_effect=[123, None]), \
             mock.patch.object(tg, "_stop_watchman_verified", return_value=(123, None)) as stop, \
             mock.patch.object(tg, "_spawn_watchman", return_value=(124, "started")):
            r = tg.decide_hook(now, False)
        stop.assert_called_once(); self.assertEqual(r["reason"], "watchman-notices")
        self.assertEqual([x["event"] for x in tg._pending_side_notices()],
                         ["failed", "recovered"])
    def test_docs_no_circuit_disable(self):
        skill = (ROOT / "connectors/telegram/SKILL.md").read_text()
        hook = (ROOT / "connectors/telegram/hooks/watchman-watchdog.sh").read_text()
        self.assertIn("never disables itself", skill)
        self.assertNotIn("disable_after_run;", hook)
        self.assertIn("86400", hook)

if __name__ == "__main__":
    unittest.main()
