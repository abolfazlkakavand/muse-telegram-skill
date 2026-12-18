"""v3.9.53: tests/build copies must never poll the live bot.

Incident 2026-12-15: a full test run spawned a competing getUpdates
consumer with the live credential + isolated state/lock dir; the main
bot got 409 for ~8 minutes. Guards: isolated state refuses live API
access without an explicit fake transport, the global-lock-dir
override is ignored for the live state, and detached spawns strip
the fake-transport marker.
"""
import os
import tempfile
import unittest
from unittest import mock

from test_telegram import tg


class NoLivePollFromTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = {k: os.environ.get(k) for k in (
            "TELEGRAM_SKILL_HOME", "MUSE_TELEGRAM_FAKE_TRANSPORT",
            "MUSE_TELEGRAM_GLOBAL_LOCK_DIR")}
        os.environ["TELEGRAM_SKILL_HOME"] = os.path.join(
            self.tmp.name, "state")
        os.environ.pop("MUSE_TELEGRAM_FAKE_TRANSPORT", None)
        tg.BOT_NAME = "main"

    def tearDown(self):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.58")

    def test_isolated_state_refuses_live_api(self):
        with self.assertRaises(tg.CliError) as cm:
            tg.api("getUpdates", {"offset": 0, "timeout": 0})
        self.assertIn("refusing live Telegram access", str(cm.exception))

    def test_isolated_state_refuses_gateway_api(self):
        with self.assertRaises(tg.CliError):
            tg._gateway_api("getUpdates", {"offset": 0, "timeout": 0})

    def test_fake_transport_marker_allows_in_process_fake(self):
        os.environ["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"
        tg._guard_live_bot_access("getUpdates")  # must not raise

    def test_lock_dir_override_ignored_for_live_state(self):
        os.environ.pop("TELEGRAM_SKILL_HOME", None)
        os.environ["MUSE_TELEGRAM_GLOBAL_LOCK_DIR"] = os.path.join(
            self.tmp.name, "elsewhere")
        path = tg._global_watch_lock_path("id:424242")
        self.assertNotIn("elsewhere", path)
        self.assertIn("muse-telegram-", path)

    def test_lock_dir_override_honored_only_isolated(self):
        os.environ["MUSE_TELEGRAM_GLOBAL_LOCK_DIR"] = os.path.join(
            self.tmp.name, "locks")
        path = tg._global_watch_lock_path("id:424242")
        self.assertTrue(path.startswith(
            os.path.join(self.tmp.name, "locks")))

    def test_spawn_strips_fake_transport_marker(self):
        os.environ["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"
        captured = {}

        class FakeProc:
            pid = 999999

            def poll(self):
                return 0

        def fake_popen(argv, **kw):
            captured["env"] = kw.get("env") or {}
            return FakeProc()

        with mock.patch.object(tg.subprocess, "Popen",
                               side_effect=fake_popen), \
                mock.patch.object(tg, "_watch_pid_in", return_value=None):
            tg._spawn_watchman("main", wait_s=0)
        self.assertNotIn("MUSE_TELEGRAM_FAKE_TRANSPORT",
                         captured["env"])


if __name__ == "__main__":
    unittest.main()
