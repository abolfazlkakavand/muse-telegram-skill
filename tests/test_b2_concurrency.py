"""Phase B: hook script fixes, concurrency/signals, heartbeat, test isolation,
and Phase A follow-ups B1/B2 (items 14, 15, 24, 33, B1, B2)."""
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest import mock

from test_telegram import tg, Base, msg
from test_watch import W

_REAL_SLEEP = time.sleep
HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(HERE, "..", "connectors", "telegram", "hooks", "watchman-watchdog.sh")
SKILL = os.path.join(HERE, "..", "connectors", "telegram")
CLI = os.path.join(SKILL, "bin", "telegram.py")


class TestHookScriptFixes(unittest.TestCase):              # items 14, 33
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.env = dict(os.environ, HOME=self.tmp,
                        TELEGRAM_SKILL_HOME=os.path.join(self.tmp, "state"),
                        HATCH_HOOK_RUNTIME=os.path.join(self.tmp, "runtime.sh"),
                        WATCHDOG_STATE_DIR=os.path.join(self.tmp, "hook_state"))
        self.env.pop("HATCH_HOOK_DRY_RUN", None)
        os.makedirs(self.env["TELEGRAM_SKILL_HOME"])
        with open(self.env["HATCH_HOOK_RUNTIME"], "w") as fh:
            fh.write('log(){ echo "LOG $1 $2"; }\n'
                     'silent(){ echo "SILENT $1 $2"; exit 0; }\n'
                     'wake(){ echo "WAKE $1 $2"; exit 0; }\n'
                     'disable_after_run(){ echo "DISABLE"; }\n')
        with open(HOOK) as fh:
            self.raw_text = fh.read()
        self.script = os.path.join(self.tmp, "hook.sh")
        with open(self.script, "w") as fh:
            fh.write(self.raw_text.replace("__SKILL_DIR__", os.path.abspath(SKILL)))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_hook(self, path=None, **extra):
        env = dict(self.env, **extra)
        r = subprocess.run(["bash", path or self.script], env=env, capture_output=True,
                           text=True, timeout=30)
        return r.stdout.strip().splitlines(), r

    def test_corrupt_or_empty_alert_file_does_not_crash_hook(self):
        raw_sh = os.path.join(self.tmp, "raw.sh")
        with open(raw_sh, "w") as fh:
            fh.write(self.raw_text)
        os.makedirs(self.env["WATCHDOG_STATE_DIR"], exist_ok=True)
        alert_file = os.path.join(self.env["WATCHDOG_STATE_DIR"], "telegram-hook-alert")
        for bad in ("", "not-a-number\n", "  \n"):
            with open(alert_file, "w") as fh:
                fh.write(bad)
            lines, r = self.run_hook(raw_sh)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue(lines[-1].startswith("WAKE hook-not-configured"), lines)

    def test_empty_or_non_json_hook_check_output_triggers_alert_not_crash(self):
        fake_skill = os.path.join(self.tmp, "fake_skill")
        os.makedirs(os.path.join(fake_skill, "bin"))
        with open(os.path.join(fake_skill, "bin", "telegram.py"), "w") as fh:
            fh.write('import sys; print("not json at all")\n')
        sh = os.path.join(self.tmp, "bad_json.sh")
        with open(sh, "w") as fh:
            fh.write(self.raw_text.replace("__SKILL_DIR__", fake_skill))
        lines, r = self.run_hook(sh)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(lines[-1].startswith("WAKE hook-check-failed"), lines)

        # Also empty stdout
        with open(os.path.join(fake_skill, "bin", "telegram.py"), "w") as fh:
            fh.write("pass\n")
        os.unlink(os.path.join(self.env["WATCHDOG_STATE_DIR"], "telegram-hook-alert"))
        lines, r = self.run_hook(sh)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(lines[-1].startswith("WAKE hook-check-failed"), lines)

    def test_stderr_is_captured_and_scrubbed_instead_of_discarded(self):
        fake_skill = os.path.join(self.tmp, "err_skill")
        os.makedirs(os.path.join(fake_skill, "bin"))
        with open(os.path.join(fake_skill, "bin", "telegram.py"), "w") as fh:
            fh.write(
                'import sys\n'
                'print("boom hsurr:secret:tok 123456789:AAH0123456789abcdefGHIJKLMNOPQRSTUV", '
                'file=sys.stderr)\n'
                'sys.exit(1)\n'
            )
        sh = os.path.join(self.tmp, "err.sh")
        with open(sh, "w") as fh:
            fh.write(self.raw_text.replace("__SKILL_DIR__", fake_skill))
        lines, r = self.run_hook(sh)
        self.assertEqual(r.returncode, 0, r.stderr)
        out_all = "\n".join(lines)
        self.assertIn("hook-check-failed", out_all)
        self.assertIn("boom [redacted] [redacted]", out_all)
        self.assertNotIn("hsurr:secret:tok", out_all)
        self.assertNotIn("AAH0123456789", out_all)

    def test_hook_never_disables_itself(self):
        # Legacy circuit-breaker state must not disable the hook or
        # wake the model for a routine recovery.
        hdir = os.path.join(self.env["TELEGRAM_SKILL_HOME"], "hook")
        os.makedirs(hdir, exist_ok=True)
        now = time.time()
        with open(os.path.join(hdir, "state.json"), "w") as fh:
            json.dump({"restarts": [now - 60 * i for i in range(1, 20)],
                       "failures": 99, "last_wake": now - 1000}, fh)
        lines, r = run_hook_lines = self.run_hook()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("DISABLE", lines)
        self.assertTrue(lines[-1].startswith("SILENT"), lines)


class TestConcurrencyAndSignals(W):                        # items 15, 24, 33
    def test_lock_watch_waits_briefly_when_previous_watchman_is_exiting(self):
        fh = open(tg.spath("watchman.lock"), "a+")
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        release = threading.Timer(0.15, fh.close)
        release.start()
        try:
            with mock.patch.object(tg.time, "sleep", side_effect=_REAL_SLEEP):
                lock = tg._lock_watch(wait_seconds=1.5)
            lock.close()
        finally:
            release.cancel()
            try:
                fh.close()
            except OSError:
                pass

    def test_poll_and_watch_cannot_run_getupdates_concurrently(self):
        self.pair()
        in_fetch = threading.Event()
        release_fetch = threading.Event()
        orig_open = self.fake.open

        def blocking_open(req, timeout):
            if req.full_url.endswith("/getUpdates"):
                in_fetch.set()
                release_fetch.wait(timeout=3)
            return orig_open(req, timeout)

        tg._open = blocking_open
        poll_out = []

        def run_poll():
            poll_out.append(self.run_cli("poll"))

        t = threading.Thread(target=run_poll)
        t.start()
        self.assertTrue(in_fetch.wait(timeout=2))
        # While poll holds watchman.lock, a second poll fails fast with exit 7
        code2, _, err2 = self.run_cli("poll")
        self.assertEqual(code2, 7)
        self.assertTrue(err2["watchman_running"])
        # And watch cannot acquire lock immediately (wait_seconds=0.05 fails)
        with self.assertRaises(tg.CliError):
            tg._lock_watch(wait_seconds=0.05)
        release_fetch.set()
        t.join(timeout=3)
        self.assertEqual(poll_out[0][0], 0)

    def test_sigterm_finishes_current_delivery_before_exiting(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "important"))
        orig_deliver = tg._deliver
        delivered_count = {"n": 0}

        def deliver_with_sigterm():
            res = orig_deliver()
            if res:
                delivered_count["n"] += 1
                os.kill(os.getpid(), signal.SIGTERM)
            return res

        with mock.patch.object(tg, "_deliver", side_effect=deliver_with_sigterm):
            code, res, _ = self.watch(2)
        self.assertEqual((code, delivered_count["n"]), (0, 1))
        self.assertEqual(res["event"], "messages")
        self.assertIn("10", tg.load_state()["delivered"])

    def test_corrupt_state_at_watch_start_keeps_stopped_marker_and_leaves_no_pid(self):
        tg._write_text(tg.spath("watchman.stopped"), "2026-01-01T00:00:00Z")
        with open(tg.spath("state.json"), "w") as fh:
            fh.write("{corrupt")
        code, *_ = self.watch()
        self.assertEqual(code, 5)
        self.assertTrue(os.path.exists(tg.spath("watchman.stopped")))
        self.assertFalse(os.path.exists(tg.spath("watchman.pid")))

    def test_decide_hook_resets_last_wake_and_failures_on_stopped_and_rotating(self):
        now = 1_700_000_000.0
        self.pair(); self.hb(500, now)
        with mock.patch.object(tg, "_spawn_watchman", return_value=(123, "started")):
            self.assertEqual(tg.decide_hook(now, False)["reason"], "watchman-recovered")
        # Intentionally stopped clears last_wake and failures
        tg._write_text(tg.spath("watchman.stopped"), "now")
        self.assertEqual(tg.decide_hook(now + 200, False)["reason"], "intentionally-stopped")
        hs = tg._read_json_file(os.path.join(tg.spath("hook"), "state.json"), {})
        self.assertEqual((hs["last_wake"], hs["failures"]), (0, 0))
        os.unlink(tg.spath("watchman.stopped"))

        # Recover again, then rotate -> silent, no failures
        os.unlink(tg.spath("watchman.heartbeat")); self.hb(500, now + 300)
        with mock.patch.object(tg, "_spawn_watchman", return_value=(124, "started")):
            self.assertEqual(tg.decide_hook(now + 300, False)["reason"], "watchman-recovered")
        self.put_state(session={"id": "x", "started": "", "handled": 0,
                                "rotating_until": now + 600})
        self.assertEqual(tg.decide_hook(now + 500, False)["reason"], "rotating")
        hs = tg._read_json_file(os.path.join(tg.spath("hook"), "state.json"), {})
        self.assertEqual((hs["last_wake"], hs["failures"]), (0, 0))

    def test_leftover_deliver_touches_heartbeat(self):       # item 24
        self.pair()
        tg._apply([msg(10, 111, "leftover")])
        self.assertFalse(os.path.exists(tg.spath("watchman.heartbeat")))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        self.assertTrue(os.path.exists(tg.spath("watchman.heartbeat")))

    def test_base_teardown_restores_env_and_mocks(self):     # item 33
        saved_home = os.environ.get("TELEGRAM_SKILL_HOME")
        saved_open = tg._open
        case = Base("runTest")
        case.setUp()
        self.assertNotEqual(os.environ.get("TELEGRAM_SKILL_HOME"), saved_home)
        self.assertIsNot(tg._open, saved_open)
        case.tearDown()
        self.assertEqual(os.environ.get("TELEGRAM_SKILL_HOME"), saved_home)
        self.assertIs(tg._open, saved_open)

    def test_real_watch_subprocess_stopped_cleanly_via_stop_command(self):  # item 33
        # Run the real `telegram.py watch` CLI subprocess with a local sitecustomize
        # stubbing Telegram HTTP calls, then stop it using the real `telegram.py stop`.
        stub_dir = os.path.join(self.tmp, "stub")
        os.makedirs(stub_dir, exist_ok=True)
        with open(os.path.join(stub_dir, "sitecustomize.py"), "w") as fh:
            fh.write(
                "import io, json, time, urllib.request\n"
                "class _R(io.BytesIO):\n"
                "    def __enter__(self): return self\n"
                "    def __exit__(self, *a): return False\n"
                "def _fake_open(self, req, timeout=None):\n"
                "    u = req.full_url\n"
                "    if u.endswith('/getMe'):\n"
                "        return _R(json.dumps({'ok': True, 'result': {'id': 1, 'username': 'mybot'}}).encode())\n"
                "    if u.endswith('/getUpdates'):\n"
                "        time.sleep(0.25)\n"
                "        return _R(json.dumps({'ok': True, 'result': []}).encode())\n"
                "    return _R(json.dumps({'ok': True, 'result': True}).encode())\n"
                "urllib.request.OpenerDirector.open = _fake_open\n"
            )
        env = dict(os.environ)
        env["PYTHONPATH"] = stub_dir + os.pathsep + HERE + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        proc = subprocess.Popen(
            [sys.executable, CLI, "watch"], env=env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            pid_path = tg.spath("watchman.pid")
            for _ in range(50):
                if os.path.exists(pid_path):
                    break
                _REAL_SLEEP(0.1)
            self.assertTrue(os.path.exists(pid_path),
                            f"watchman did not start: {proc.poll()}")
            _REAL_SLEEP(0.2)
            r = subprocess.run(
                [sys.executable, CLI, "stop"], env=env,
                capture_output=True, text=True, timeout=15)
            self.assertEqual(r.returncode, 0, r.stderr)
            body = json.loads(r.stdout)
            self.assertEqual((body["ok"], body["killed_pid"], body["still_running"]),
                             (True, proc.pid, False))
            proc.wait(timeout=5)
            self.assertFalse(os.path.exists(pid_path))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()


class TestPhaseAFollowupsB1B2(W):                          # items B1, B2
    def test_status_never_says_retrying_after_unhealthy_exit(self):  # B1
        self.run_cli("config", "set", "max_errors", "2")
        err = (502, {"ok": False, "error_code": 502, "description": "bad"})
        self.fake.fail["getUpdates"] = [err, err]
        code, res, _ = self.watch(5)
        self.assertEqual((code, res["event"]), (6, "unhealthy"))
        _, st, _ = self.run_cli("status")
        self.assertFalse(st["watchman"]["running"])
        self.assertFalse(st["watchman"]["retrying"])
        self.assertIsNone(st["watchman"]["retrying_for_minutes"])
        txt = tg.status_text(st)
        self.assertNotIn("Retrying for", txt)
        self.assertIn("Last error:", txt)

    def test_watch_startup_uses_short_getme_timeout_and_refreshes_when_back(self):  # B2
        self.pair()
        self.put_state(bot_username=None)
        seen_timeouts = []
        orig_open = self.fake.open
        fail_first_getme = {"fail": True}

        def custom_open(req, timeout):
            if req.full_url.endswith("/getMe"):
                seen_timeouts.append(timeout)
                if fail_first_getme["fail"]:
                    fail_first_getme["fail"] = False
                    raise urllib.error.URLError("offline")
            return orig_open(req, timeout)

        tg._open = custom_open
        code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertTrue(seen_timeouts and all(t <= 5.0 for t in seen_timeouts))
        # After getUpdates succeeded, bot_username was refreshed automatically
        self.assertEqual(tg.load_state()["bot_username"], "mybot")
