import importlib.util, os, pathlib, tempfile, unittest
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
        self.t = 1_800_000_000.0
    def tearDown(self):
        if self.old is None: os.environ.pop("TELEGRAM_SKILL_HOME", None)
        else: os.environ["TELEGRAM_SKILL_HOME"] = self.old
        self.tmp.cleanup()
    def n(self, event, reason, dt=0, **kw):
        return tg._side_chat_notice(event, reason, at=self.t + dt, **kw)
    def pend(self):
        return [(x["bot"], x["event"]) for x in tg._pending_side_notices()]

    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.49")

    def test_manual_and_update_pairs_immediate_separate(self):
        self.assertTrue(self.n("stopped", "manual", pid=1)["immediate"])
        self.assertTrue(self.n("started", "manual", 30, pid=2)["immediate"])
        self.assertTrue(self.n("stopped", "update", 60, pid=2)["immediate"])
        self.assertTrue(self.n("started", "update", 90, pid=3)["immediate"])
        self.assertEqual(self.pend(), [("main", "stopped"), ("main", "started"),
                                       ("main", "stopped"), ("main", "started")])

    def test_connect_only_and_handoff_and_already_running_fake(self):
        self.assertTrue(self.n("started", "restart", pid=1)["suppressed"])
        self.assertTrue(self.n("already-running", "restart", 10, pid=1)["suppressed"])
        self.assertTrue(self.n("stopped", "handoff", 20, pid=1)["suppressed"])
        self.assertTrue(self.n("started", "restart", 30, pid=2)["suppressed"])
        self.assertEqual(self.pend(), [])

    def test_self_disconnect_reconnect_pair_then_flap_coalesced(self):
        # <5 min self-heal: journal/daily only, no interruption.
        self.assertTrue(self.n("stopped", "unexpected-gap", pid=1,
                               gap_s=134)["suppressed"])
        self.assertTrue(self.n("recovered", "hook-recovery", 40, pid=2,
                               gap_s=134)["suppressed"])
        self.assertEqual(self.pend(), [])
        # >=5 min gap: one important disconnect + its recovery.
        self.assertTrue(self.n("stopped", "unexpected-gap", 400, pid=2,
                               gap_s=400)["immediate"])
        self.assertTrue(self.n("recovered", "hook-recovery", 440, pid=3,
                               gap_s=400)["immediate"])
        # Rapid flapping after that: journal only, no new notices.
        for i in range(5):
            self.assertTrue(self.n("stopped", "unexpected-gap", 480 + i * 60,
                                   pid=3 + i, gap_s=30)["suppressed"])
            self.assertTrue(self.n("recovered", "hook-recovery", 510 + i * 60,
                                   pid=4 + i, gap_s=30)["suppressed"])
        self.assertEqual(self.pend(), [("main", "stopped"), ("main", "recovered")])

    def test_sustained_disconnect_forced_after_coalesce(self):
        self.n("stopped", "unexpected-gap", pid=1, gap_s=60)
        self.n("recovered", "hook-recovery", 40, pid=2, gap_s=60)
        self.assertTrue(self.n("stopped", "unexpected-gap", 80, pid=2)["suppressed"])
        # Hook proves >=5 min still down: one important disconnect.
        forced = self.n("stopped", "unexpected-gap", 380, pid=2, force=True)
        self.assertTrue(forced["immediate"])
        # Force never overrides coalescing of the announced outage.
        self.assertTrue(self.n("stopped", "unexpected-gap", 400, pid=2,
                               force=True)["suppressed"])
        self.assertTrue(self.n("recovered", "hook-recovery", 500, pid=3)["immediate"])

    def test_transient_409_silent_sustained_and_webhook_notify(self):
        self.assertTrue(self.n("failed", "failure",
                               detail="telegram error 409: Conflict: terminated "
                                      "by other getUpdates request")["suppressed"])
        self.assertEqual(self.pend(), [])
        sustained = self.n("failed", "failure", 180,
                           detail="telegram error 409: Conflict (lasted >5 minutes)")
        self.assertTrue(sustained["immediate"])
        # Repeat failure inside the hour coalesces; reconnect pairs.
        self.assertTrue(self.n("failed", "failure", 300,
                               detail="telegram error 409: Conflict (lasted >5 minutes)",
                               pid=5)["suppressed"])
        self.assertTrue(self.n("recovered", "hook-recovery", 600, pid=6)["immediate"])

    def test_duplicate_observers_one_notice(self):
        self.assertTrue(self.n("stopped", "update", pid=7)["immediate"])
        self.assertTrue(self.n("stopped", "update", 5, pid=7)["duplicate"])
        self.assertTrue(self.n("started", "update", 30, pid=8)["immediate"])
        # announce-running re-observes the same connect: suppressed.
        self.assertTrue(self.n("started", "update", 40, pid=8)["suppressed"])
        self.assertEqual(len(self.pend()), 2)

    def test_per_bot_independent(self):
        self.n("stopped", "unexpected-gap", bot="main", pid=1, gap_s=400)
        self.n("stopped", "unexpected-gap", bot="file", pid=2, gap_s=400)
        self.n("recovered", "hook-recovery", 40, bot="file", pid=3)
        self.n("recovered", "hook-recovery", 50, bot="main", pid=4)
        self.assertEqual(self.pend(), [("main", "stopped"), ("file", "stopped"),
                                       ("file", "recovered"), ("main", "recovered")])

if __name__ == "__main__":
    unittest.main()

class GlobalFence(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = {k: os.environ.get(k) for k in (
            "TELEGRAM_SKILL_HOME", "MUSE_TELEGRAM_GLOBAL_LOCK_DIR",
            "MUSE_WATCHMAN_LOCK_TOKEN", "MUSE_WATCHMAN_LOCK_FDS")}
        os.environ["MUSE_TELEGRAM_GLOBAL_LOCK_DIR"] = os.path.join(
            self.tmp.name, "locks")
        os.environ.pop("MUSE_WATCHMAN_LOCK_TOKEN", None)
        os.environ.pop("MUSE_WATCHMAN_LOCK_FDS", None)
        tg.BOT_NAME = "main"
        tg._LOCK_IDENTITY_CACHE.clear()
        from unittest import mock
        def fake_getme(method, **kw):
            import json
            st = json.load(open(os.path.join(
                os.environ["TELEGRAM_SKILL_HOME"], "state.json")))
            return {"id": st.get("bot_id"), "username": st.get("bot_username")}
        self._api = mock.patch.object(tg, "api", side_effect=fake_getme)
        self._api.start()
    def tearDown(self):
        self._api.stop()
        tg._LOCK_IDENTITY_CACHE.clear()
        for k, v in self.old.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
        self.tmp.cleanup()
    def state(self, name, bot_id=424242):
        d = os.path.join(self.tmp.name, name)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "state.json"), "w") as fh:
            fh.write('{"bot_id": %d, "bot_username": "livebot"}' % bot_id)
        os.environ["TELEGRAM_SKILL_HOME"] = d
        tg._LOCK_IDENTITY_CACHE.clear()
        return d
    def test_isolated_state_same_bot_cannot_poll_twice(self):
        # Build/test copy with isolated state but same live bot id:
        # the global fence refuses the second getUpdates consumer.
        self.state("live")
        first = tg._try_lock_watch(holder="watch")
        self.assertIsNotNone(first)
        try:
            self.state("build-copy")
            self.assertIsNone(tg._try_lock_watch(holder="watch"))
        finally:
            first.close()
        # After the owner exits, the next consumer may start.
        second = tg._try_lock_watch(holder="watch")
        self.assertIsNotNone(second)
        second.close()
    def test_different_bots_do_not_block_each_other(self):
        from unittest import mock
        with mock.patch.object(tg, "_credential_fingerprint", return_value=None):
            self._different_bots()
    def _different_bots(self):
        self.state("main", bot_id=111)
        first = tg._try_lock_watch(holder="watch")
        self.assertIsNotNone(first)
        try:
            self.state("file", bot_id=222)
            second = tg._try_lock_watch(holder="watch")
            self.assertIsNotNone(second)
            second.close()
        finally:
            first.close()
    def test_unknown_identity_fails_closed(self):
        d = os.path.join(self.tmp.name, "unknown")
        os.makedirs(d)
        with open(os.path.join(d, "state.json"), "w") as fh:
            fh.write("{}")
        os.environ["TELEGRAM_SKILL_HOME"] = d
        tg._LOCK_IDENTITY_CACHE.clear()
        from unittest import mock
        with mock.patch.object(tg, "_credential_fingerprint", return_value=None):
            self.assertIsNone(tg._try_lock_watch(holder="watch"))
