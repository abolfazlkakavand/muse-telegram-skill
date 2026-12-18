import json, os, pathlib, tempfile, time, unittest
from test_v396_lease import V396
from test_telegram import tg

OWNER = 111

class TestStage1(V396):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.57")

    def test_nested_state_lock_no_deadlock(self):
        # status-start called _ledger_complete inside state_lock;
        # flock on a new fd in the same process used to block forever.
        tg._ledger_begin("stage1:nested", "x", {})
        with tg.state_lock():
            with tg.state_lock():
                tg._ledger_complete("stage1:nested", {"ok": True})
        rec = tg._ledger_record("stage1:nested", "x", {}) \
            if False else None
        with tg.state_lock():
            st = tg.load_state()
        self.assertEqual(
            st["operation_ledger"]["stage1:nested"]["status"],
            "completed")

    def test_future_ack_rejected_no_tombstone(self):
        self.pair(); self.seed(10, n=1)
        with self.assertRaises(tg.CliError):
            tg._ack(ids=[999999])
        with tg.state_lock():
            st = tg.load_state()
        self.assertNotIn("999999", st.get("completed_updates") or {})
        self.assertIn("10", st["delivered"])  # nothing mutated

    def test_past_unknown_ack_still_tombstones(self):
        self.pair(); self.seed(10, n=1)
        res = tg._ack(ids=[9])
        self.assertEqual(res["unknown_ids"], [9])

    def test_poison_record_quarantined_others_deliver(self):
        self.pair(); self.seed(10, n=0)
        with tg.state_lock():
            st = tg.load_state()
            st["delivered"]["11"] = {
                "n": 1, "until": 0,
                "msg": {"chat_id": "bad", "text": 123,
                        "from": "nobody"}}
            st["delivered"]["12"] = {
                "n": 0, "until": 0,
                "msg": {"update_id": 999, "chat_id": OWNER,
                        "chat_type": "private", "text": 42,
                        "from": "x", "from_owner": True,
                        "attachments": "nope"}}
            tg.save_state(st)
        due, dropped = tg._due()   # must not crash
        ids = [m["update_id"] for m in due]
        self.assertIn(10, ids)
        self.assertIn(12, ids)      # sanitized, id forced to key
        self.assertNotIn(11, ids)   # quarantined, held
        m12 = [m for m in due if m["update_id"] == 12][0]
        self.assertEqual(m12["text"], "42")
        self.assertEqual(m12["attachments"], [])

    def test_manual_status_old_heartbeat_protects_long_work(self):
        self.pair()
        self.seed(10, n=1, delivered_ago=900, until_ago=100)
        self.set_status("10:work", auto=False,
                        heartbeat=time.time() - 900)
        due, _ = tg._due()
        self.assertEqual(due, [])   # no mid-job redelivery

    def test_auto_status_still_stale_redelivers(self):
        self.pair()
        self.seed(10, n=1, delivered_ago=200, until_ago=-400)
        self.set_status("10:work", auto=True, heartbeat=None)
        due, _ = tg._due()
        self.assertEqual([m["update_id"] for m in due], [10])

    def test_notice_corrupt_queue_recovers_backup(self):
        with tempfile.TemporaryDirectory() as d:
            orig = tg._bot_state_dir
            tg._bot_state_dir = lambda bot: str(pathlib.Path(d) / bot)
            try:
                # Only daily summaries queue; routine events journal.
                a_id, _ = tg._queue_side_notice(
                    {"bot": "main", "event": "daily-report", "reason": "daily",
                     "pid": None, "version": tg.VERSION, "text": "r1",
                     "report_date": "2026-12-13"})
                b_id, _ = tg._queue_side_notice(
                    {"bot": "main", "event": "daily-report", "reason": "daily",
                     "pid": None, "version": tg.VERSION, "text": "r2",
                     "report_date": "2026-12-14"})
                a = {"id": a_id}
                path = tg._notice_path("main")
                pathlib.Path(path).write_text("{corrupt")
                pending = tg._pending_side_notices()
                # .bak holds state before last save: at least the
                # first notice + its tombstone survive, not a wipe.
                self.assertTrue(pending)
                self.assertEqual(pending[0]["id"], a["id"])
                # dedupe still knows the recovered notice
                again_id, again_dup = tg._queue_side_notice(
                    {"bot": "main", "event": "daily-report", "reason": "daily",
                     "pid": None, "version": tg.VERSION, "text": "r1",
                     "report_date": "2026-12-13"})
                self.assertTrue(again_dup); self.assertEqual(again_id, a_id)
            finally:
                tg._bot_state_dir = orig

    def test_notice_telegram_retry_bounded(self):
        with tempfile.TemporaryDirectory() as d:
            orig_dir, orig_send = tg._bot_state_dir, tg._send_watchman_notice
            tg._bot_state_dir = lambda bot: str(pathlib.Path(d) / bot)
            calls = []
            def flaky(bot, n):
                # simulate claim/finish failure path directly
                if not tg._claim_telegram_notice(bot, n["id"]):
                    return False
                calls.append(n["id"])
                tg._finish_telegram_notice(bot, n["id"], False)
                return False
            tg._send_watchman_notice = flaky
            outs = []; orig_out = tg.out; tg.out = outs.append
            try:
                a_id, _ = tg._queue_side_notice(
                    {"bot": "file", "event": "daily-report", "reason": "daily",
                     "pid": None, "version": tg.VERSION, "text": "r",
                     "report_date": "2026-12-14"})
                class A: action = "ack"; ids = a_id
                for _ in range(5):
                    tg.cmd_notices(A())
                self.assertEqual(len(calls),
                                 tg.NOTICE_TELEGRAM_MAX_ATTEMPTS)
                self.assertEqual(tg._pending_side_notices(), [])
            finally:
                tg._bot_state_dir = orig_dir
                tg._send_watchman_notice = orig_send
                tg.out = orig_out

    def test_watchmen_handoff_honest_when_still_running(self):
        # _stop_watchman_verified returns still pid when kill fails:
        # simulate by a pid that is this process but cmdline check
        # would reject it, so instead unit-check the helper contract
        # with a fake _watch_pid_in that never dies.
        orig_pid, orig_kill = tg._watch_pid_in, os.kill
        tg._watch_pid_in = lambda sdir, bot: 424242
        os.kill = lambda pid, sig: None
        orig_sleep = time.sleep; time.sleep = lambda x: None
        try:
            stopped, still = tg._stop_watchman_verified("/tmp", "main")
        finally:
            tg._watch_pid_in, os.kill = orig_pid, orig_kill
            time.sleep = orig_sleep
        self.assertEqual((stopped, still), (424242, 424242))

if __name__ == "__main__":
    unittest.main()
