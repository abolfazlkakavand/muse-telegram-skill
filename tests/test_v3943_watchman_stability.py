"""v3.9.53: watchman stability root fixes.

Incident: both bots showed a 952s gap; the Muse VM boot_id/uptime
proved the environment itself was down ~15 min and the hook recovered
seconds after boot. The skill-side regressions that could stretch
shorter faults were: getMe fail-closed startup identity, fatal API
errors exiting into hook spawn backoff (up to 15 min), pending
messages blocking hook respawn, synchronous panel/spool/update work
before every getUpdates, and duplicate hook+watch notice pairs.
"""
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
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
        tg._LOCK_IDENTITY_CACHE.clear()
        self.write_state("main")
        self.write_state("file")

    def tearDown(self):
        if self.old is None:
            os.environ.pop("TELEGRAM_SKILL_HOME", None)
        else:
            os.environ["TELEGRAM_SKILL_HOME"] = self.old
        self.tmp.cleanup()

    def write_state(self, bot, pending=False):
        d = pathlib.Path(tg._bot_state_dir(bot))
        d.mkdir(parents=True, exist_ok=True)
        st = {"allowed_chats": [111], "owners": [111],
              "bot_id": 12345, "bot_username": "ExampleBot",
              "config": {"timezone": "Asia/Tehran"},
              "delivered": ({"1": {"msg": {}}} if pending else {}),
              "session": {"rotating_until": 0}}
        (d / "state.json").write_text(json.dumps(st))
        return d

    def test_version_and_notes(self):
        self.assertEqual(tg.VERSION, "3.9.58")
        self.assertIn("3.9.58", tg.RELEASE_NOTES_FA)

    def test_lock_identity_needs_no_network(self):
        with mock.patch.object(tg, "api",
                               side_effect=AssertionError("network")):
            ident = tg._bot_lock_identity()
        self.assertTrue(ident.startswith("id:12345"), ident)

    def test_fatal_backoff_stays_in_process(self):
        self.assertEqual(tg._poll_error_backoff(9, 401, fatal_kind="credential"), 3600)
        self.assertEqual(tg._poll_error_backoff(9, 409, fatal_kind="webhook"), 3600)
        self.assertEqual(tg._poll_error_backoff(9, 409, fatal_kind="conflict"), 60)
        self.assertEqual(tg._poll_error_backoff(1, None), 1)
        # The watch loop no longer exits on fatal API errors.
        self.assertEqual(SRC.count("sys.exit(EXIT_UNHEALTHY)"), 1)  # crash_exit only
        self.assertIn("staying_alive=True", SRC)

    def test_hook_delays_are_seconds_not_minutes(self):
        self.assertEqual(tg.HOOK_RECOVERY_DELAYS[0], 6)
        self.assertLessEqual(max(tg.HOOK_RECOVERY_DELAYS), 300)
        self.assertLessEqual(max(tg.HOOK_PERMANENT_DELAYS.values()), 300)

    def test_pending_does_not_block_respawn(self):
        self.write_state("main", pending=True)
        now = 1_800_000_000.0
        for bot in ("main", "file"):
            hb = pathlib.Path(tg._bot_state_dir(bot)) / "watchman.heartbeat"
            hb.write_text("")
            os.utime(hb, (now - 180, now - 180))
        with mock.patch.object(tg, "_spawn_watchman",
                               side_effect=[(1111, "started"),
                                            (2222, "started")]) as spawn:
            r = tg.decide_hook(now, False)
        self.assertEqual(spawn.call_count, 2)
        self.assertEqual(r["details"].get("recovered"), ["main", "file"])
        # Pending still wakes the model for the delivered message.
        self.assertEqual(r["reason"], "watchman-pending")

    def test_hook_pair_suppresses_watch_pair_and_boot_label(self):
        self.assertIn("MUSE_WATCHMAN_HOOK_PAIR_QUEUED", SRC)
        self.assertIn("hook_pair_queued=True", SRC)
        self.assertIn("_boot_changed_since_last_watch", SRC)
        self.assertIn('"muse-restart" if boot_changed', SRC)
        self.assertIn('"muse-restart" if _boot_changed', SRC)

    def test_housekeeping_throttled_and_isolated(self):
        self.assertIn('"panel", 4 if panel_fast_until', SRC)
        self.assertIn('_due("spool", 60)', SRC)
        self.assertIn('_due("update-check", 3600)', SRC)
        self.assertIn("housekeeping_failed", SRC)
        # Username/menu sync after first successful poll, not before it.
        self.assertIn("username_synced = False", SRC)
        self.assertIn("if not updates:\n                if not username_synced:", SRC)

    def test_save_state_skips_identical_write(self):
        st = tg.load_state()
        tg.save_state(st)
        path = pathlib.Path(tg.spath("state.json"))
        before = path.stat().st_mtime_ns
        tg.save_state(tg.load_state())
        self.assertEqual(path.stat().st_mtime_ns, before)



    def test_adopted_lock_fd_is_inheritable(self):
        # Second self-restart: dup()ed adopted fd must survive exec.
        self.assertIn("os.set_inheritable(fh.fileno(), True)", SRC)

    def test_stale_fatal_kind_ignored(self):
        info = {"pid": None, "health": {"pid": 999, "fatal_kind": "conflict",
                                        "last_error": "409"}}
        self.assertIsNone(tg._fatal_kind(info, last_pid=111))
        self.assertEqual(tg._fatal_kind(info, last_pid=999), "conflict")


if __name__ == "__main__":
    unittest.main()
