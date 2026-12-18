"""Stage 7: Rust core read-only + state.

Differential tests: the Rust core and the Python CLI run on
identical copied state (isolated TELEGRAM_SKILL_HOME, fake Bot API
transport for Python) and must agree on exit code and JSON for
status/chats/hook-check (Python --dry-run: the acting hook stays
Python) and on every offline doctor check. Read-only commands must
not create/modify/delete any file. state-roundtrip is exercised
only on copied state, including crash injection between backup,
tmp-write/fsync, rename, and directory fsync.

No live bot/server is touched and nothing is polled: Python runs
only against the contract fake transport, the core has no network
code at all.
"""
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "connectors/telegram"
CORE_DIR = SKILL / "native/core"
CANDIDATES = [
    CORE_DIR / "target/x86_64-unknown-linux-musl/release/telegram-core",
    CORE_DIR / "target/release/telegram-core",
]
BIN = next((p for p in CANDIDATES if p.exists()), None)
FIXTURES = ROOT / "tests/contract/fixtures"
VOLATILE = {"heartbeat_age_s", "alive_age_s", "last_check_age_s",
            "retrying_for_s", "retrying_for_minutes"}


def fixture(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def stable(obj):
    if isinstance(obj, dict):
        return {k: stable(v) for k, v in obj.items() if k not in VOLATILE}
    if isinstance(obj, list):
        return [stable(v) for v in obj]
    return obj


class CoreBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="stage7-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self._n = 0

    def make_home(self, state=None, backup=None, bot="main", files=None):
        """A fresh isolated state home + env (fake transport)."""
        self._n += 1
        base = Path(self.tmp) / f"case{self._n}"
        home = base / "state"
        home.mkdir(parents=True)
        stub = base / "stub"
        stub.mkdir()
        shutil.copy(FIXTURES / "fake_transport.py", stub / "sitecustomize.py")
        shutil.copy(ROOT / "tests/dynamic_credentials.py",
                    stub / "dynamic_credentials.py")
        scenario = base / "scenario.json"
        scenario.write_text("{}", encoding="utf-8")
        env = dict(os.environ)
        env.update({
            "TELEGRAM_SKILL_HOME": str(home),
            "TELEGRAM_SKILL_FILES_ROOT": str(base),
            "MUSE_TELEGRAM_GLOBAL_LOCK_DIR": str(base / "locks"),
            "CONTRACT_FAKE_SCENARIO": str(scenario),
            "CONTRACT_FAKE_LOG": str(base / "fake-calls.jsonl"),
            "PYTHONPATH": str(stub),
        })
        env.pop("MUSE_WATCHMAN_LOCK_TOKEN", None)
        env.pop("MUSE_WATCHMAN_LOCK_FDS", None)
        env.pop("MUSE_TELEGRAM_FAKE_TRANSPORT", None)
        env.pop("CORE_TEST_CRASH_POINT", None)
        d = home if bot == "main" else home / "bots" / bot
        if state is not None:
            d.mkdir(parents=True, exist_ok=True)
            (d / "state.json").write_text(
                state if isinstance(state, str)
                else json.dumps(state, ensure_ascii=False),
                encoding="utf-8")
        if backup is not None:
            d.mkdir(parents=True, exist_ok=True)
            (d / "state.json.bak").write_text(
                backup if isinstance(backup, str)
                else json.dumps(backup, ensure_ascii=False),
                encoding="utf-8")
        for rel, content in (files or {}).items():
            p = home / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content if isinstance(content, str)
                         else json.dumps(content, ensure_ascii=False),
                         encoding="utf-8")
        return home, env

    def run_rust(self, env, *argv):
        proc = subprocess.run([str(BIN)] + [str(a) for a in argv],
                              capture_output=True, text=True, timeout=30,
                              env=env, cwd=self.tmp)
        return proc.returncode, _json(proc.stdout), _json(proc.stderr), proc

    def run_py(self, env, *argv):
        proc = subprocess.run(
            [sys.executable, str(SKILL / "bin/telegram.py")]
            + [str(a) for a in argv],
            capture_output=True, text=True, timeout=30, env=env,
            cwd=self.tmp)
        return proc.returncode, _json(proc.stdout), _json(proc.stderr), proc

    def snapshot(self, home):
        out = {}
        for root, _dirs, names in os.walk(home):
            for name in names:
                p = Path(root) / name
                out[str(p.relative_to(home))] = hashlib.sha256(
                    p.read_bytes()).hexdigest()
        return out

    def assert_differential(self, argv, state=None, backup=None,
                            files=None, py_argv=None):
        """Rust vs Python on identical copied state; Rust read-only."""
        home_r, env_r = self.make_home(state, backup, files=files)
        before = self.snapshot(home_r)
        rc_r, out_r, err_r, proc_r = self.run_rust(env_r, *argv)
        self.assertEqual(before, self.snapshot(home_r),
                         f"rust {argv} modified state: "
                         f"{sorted(set(before) ^ set(self.snapshot(home_r)))}")
        home_p, env_p = self.make_home(state, backup, files=files)
        rc_p, out_p, err_p, proc_p = self.run_py(env_p, *(py_argv or argv))
        self.assertEqual(rc_r, rc_p,
                         f"{argv}: rust {rc_r} {proc_r.stderr!r} "
                         f"vs python {rc_p} {proc_p.stderr!r}")
        def scrub_home(obj, home):
            text = json.dumps(obj, ensure_ascii=False, sort_keys=True)
            return text.replace(str(home), "<home>")
        self.assertEqual(scrub_home(stable(out_r), home_r),
                         scrub_home(stable(out_p), home_p),
                         f"{argv} stdout differs")
        self.assertEqual(scrub_home(stable(err_r), home_r),
                         scrub_home(stable(err_p), home_p),
                         f"{argv} stderr differs")
        return rc_r, out_r, err_r


def _json(text):
    text = (text or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


PAIRED = fixture("cli_hot.json")["paired_state"]


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestReadOnlyDifferential(CoreBase):
    def test_status_chats_healthy_paired(self):
        for argv in (["status"], ["chats"], ["--bot", "file", "status"],
                     ["--bot", "file", "chats"]):
            with self.subTest(argv=argv):
                self.assert_differential(argv, state=dict(PAIRED))

    def test_missing_state_is_blank_and_creates_nothing(self):
        home, env = self.make_home()
        for argv in (["status"], ["chats"], ["hook-check"]):
            rc, out, _, proc = self.run_rust(env, *argv)
            self.assertEqual(rc, 0, proc.stderr)
        self.assertEqual(self.snapshot(home), {})
        self.assert_differential(["status"], state=None)
        self.assert_differential(["chats"], state=None)

    def test_state_fixture_cases(self):
        for case in fixture("state_cases.json")["cases"]:
            with self.subTest(case=case["name"]):
                state = case.get("state_raw", case.get("state"))
                self.assert_differential(case["argv"], state=state,
                                         backup=case.get("backup"))

    def test_rich_status(self):
        now = time.time()
        state = dict(PAIRED)
        state.update({
            "session": {"id": "abc123", "started": "2026-01-01T00:00:00Z",
                        "handled": 7, "rotating_until": 0},
            "config": {"ack": "typing", "rotate_after": 25},
            "delivered": {
                "10": {"msg": {"update_id": 10, "message_id": 10,
                               "chat_id": 111, "chat_type": "private",
                               "text": "hi", "from": {"id": 111},
                               "from_owner": True},
                       "n": 1, "until": now + 600, "delivered_at": now},
                "11": {"msg": {"update_id": 11, "message_id": 11,
                               "chat_id": -5, "chat_type": "group",
                               "text": "held", "from_owner": False},
                       "n": 1, "until": now + 600, "held": True},
                "12": {"msg": {"chat_id": 0}, "n": 1, "until": now + 600},
                "bad": {"msg": {}, "n": 1, "until": 0},
            },
            "schedules": [
                {"id": "a", "kind": "daily", "mode": "text", "chat_id": 111,
                 "text": "یادآوری", "next_run": now + 3600, "time_hm": "09:00",
                 "telegram_delivery": True},
                {"id": "b", "kind": "once", "mode": "wake", "chat_id": 111,
                 "text": "x", "next_run": now + 60},
                {"id": "a", "kind": "daily", "mode": "text", "chat_id": 111,
                 "text": "dup", "next_run": now, "time_hm": "10:00"},
                {"id": "c", "kind": "weekly", "mode": "text", "chat_id": 111,
                 "text": "x", "next_run": now, "time_hm": "99:99",
                 "weekday": 9},
                {"id": "d", "kind": "interval", "mode": "text",
                 "chat_id": 111, "text": "x", "next_run": now,
                 "time_hm": "08:00", "interval_days": 3,
                 "anchor_date": "2026-02-30"},
                "junk",
            ],
            "live_statuses": {
                "t1": {"chat_id": 111, "owner_id": 111, "label": "کار",
                       "state": "running", "started_at": now,
                       "updated_at": now},
                "t2": {"chat_id": 111, "owner_id": 111, "label": "x",
                       "state": "error", "started_at": now,
                       "updated_at": now},
                "bad id!": {"chat_id": 111, "owner_id": 111, "label": "x",
                            "state": "running", "started_at": now,
                            "updated_at": now},
            },
            "polls": {
                "p1": {"chat_id": 111, "message_id": 5, "question": "؟",
                       "status": "open", "created_at": now,
                       "options": [{"text": "a"}, {"text": "b"}]},
                "p2": {"chat_id": 111, "message_id": 6, "question": "؟",
                       "status": "closed", "created_at": now,
                       "options": [{"text": "a"}]},
                "p3": {"chat_id": 111, "message_id": 7, "question": "؟",
                       "status": "open", "created_at": now, "options": []},
            },
            "group_reply_choices": {
                "c1": {"group_chat_id": -5, "user_id": 111,
                       "status": "pending", "created_at": now,
                       "expires_at": now + 600},
                "c2": {"group_chat_id": -5, "user_id": 111,
                       "status": "answered", "created_at": now,
                       "expires_at": now + 600},
            },
        })
        files = {
            "health.json": {"pid": 999999, "consecutive_errors": 3,
                            "retrying": True, "error_since": now - 125,
                            "last_error": "network down"},
            "hook/state.json": {
                "bots": {"main": {"attempts": 2, "next_attempt": now + 60}},
                "restarts": [now - 60, now - 7200], "failures": 2,
                "last_check": now - 30,
                "last_daily_report_date": "2026-01-01"},
            "hook/restart-journal.json": [
                {"event": "started", "at": now - 60},
                {"event": "stopped", "at": now - 120}, "junk"],
            "side-notices.json": [
                {"id": "n1", "bot": "main", "event": "started",
                 "immediate": True, "acked": False, "at": now - 10,
                 "seq": 100},
                {"id": "n0", "bot": "main", "event": "daily-report",
                 "immediate": True, "acked": False, "at": now - 20,
                 "seq": 50},
                {"id": "n2", "bot": "main", "event": "started",
                 "immediate": True, "acked": True, "at": now - 30,
                 "seq": 10},
                {"id": "n3", "bot": "main", "event": "stopped",
                 "immediate": False, "acked": False, "at": now - 5,
                 "seq": 200},
            ],
            "bots/file/side-notices.json": [
                {"id": "f1", "bot": "file", "event": "recovered",
                 "immediate": True, "acked": False, "at": now - 15,
                 "seq": 75},
            ],
            "events.log": "\n".join([
                json.dumps({"event": "deliver",
                            "arrival_to_deliver_s": [0.1, 0.2, 0.3, 1.0]}),
                json.dumps({"event": "ack",
                            "deliver_to_ack_s": [1.5, 2.5]}),
                "not json",
                json.dumps({"event": "other"}),
            ]) + "\n",
        }
        rc, out, _ = self.assert_differential(["status"], state=state,
                                              files=files)
        self.assertEqual(out["pending_unacked"], 1)
        self.assertEqual(out["held_messages"], 2)
        self.assertEqual(out["scheduled_count"], 2)
        self.assertEqual(out["pending_notice_ids"], ["n0", "f1", "n1"])

    def test_status_live_watchman_retrying(self):
        # A fake watchman process whose cmdline matches Python's
        # pid-file check (telegram.py + watch), health bound to it.
        proc = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)",
             "telegram.py", "watch"])
        self.addCleanup(lambda: (proc.kill(), proc.wait()))
        now = time.time()
        files = {
            "watchman.pid": str(proc.pid),
            "health.json": {"pid": proc.pid, "consecutive_errors": 2,
                            "retrying": True, "error_since": now - 125,
                            "last_error": "boom",
                            "process_started_at": now - 600,
                            "updated_at": now},
        }
        rc, out, _ = self.assert_differential(["status"], state=dict(PAIRED),
                                              files=files)
        self.assertTrue(out["watchman"]["running"])
        self.assertTrue(out["watchman"]["retrying"])
        self.assertEqual(out["watchman"]["pid"], proc.pid)

    def test_bogus_config_and_duplicate_chats_normalized(self):
        state = dict(PAIRED)
        state["allowed_chats"] = [111, 111, 222]
        state["config"] = {"ack": "bogus-mode", "rotate_after": "three",
                           "unknown_key": 1, "batch_wait": 99,
                           "timezone": "Asia/Tehran"}
        rc, out, _ = self.assert_differential(["status"], state=state)
        self.assertEqual(out["session"]["rotate_after"], 50)
        self.assertEqual(out["paired_chats"], 2)
        rc, out, _ = self.assert_differential(["chats"], state=state)
        self.assertEqual(out["allowed_chats"], [111, 222])

    def test_file_bot_status_reads_its_own_hook_dir(self):
        # Python gather_status reads spath("hook") — the current
        # bot's dir, so the file bot reads bots/file/hook/state.json.
        files = {"bots/file/hook/state.json": {"failures": 7, "bots": {}},
                 "hook/state.json": {"failures": 3, "bots": {}}}
        rc, out, _ = self.assert_differential(
            ["--bot", "file", "status"], state=dict(PAIRED), files=files)
        self.assertEqual(out["hook"]["failures"], 7)

    def test_bad_bot_and_unknown_and_python_only(self):
        home, env = self.make_home(dict(PAIRED))
        before = self.snapshot(home)
        rc, _, err, proc = self.run_rust(env, "--bot", "nope", "status")
        self.assertEqual(rc, 2)
        self.assertEqual(err, {"ok": False,
                               "error": "usage: --bot main|file <command>"})
        rc, _, err, proc = self.run_rust(env, "no-such-command")
        self.assertEqual(rc, 2)
        self.assertIsNone(err)  # argparse-style: stderr is not JSON
        # Stages 8-10 moved send/ack/typing/watch/watch-both into
        # the core; the rest still refuses without acting.
        for argv in (["stop"], ["poll"]):
            with self.subTest(argv=argv):
                rc, out, err, _ = self.run_rust(env, *argv)
                self.assertEqual(rc, 2)
                self.assertFalse(err["ok"])
                self.assertIn("not in the Rust core yet", err["error"])
        self.assertEqual(before, self.snapshot(home))

    def test_core_info_and_version_consistency(self):
        home, env = self.make_home()
        rc, out, _, proc = self.run_rust(env, "core-info")
        self.assertEqual(rc, 0, proc.stderr)
        version = (SKILL / "VERSION").read_text(encoding="utf-8").strip()
        self.assertEqual(out["version"], version)
        self.assertFalse(out["read_only"])  # stages 8-10 acting core
        self.assertEqual(out["stage"], 10)
        src = (CORE_DIR / "src/main.rs").read_text(encoding="utf-8")
        m = re.search(r'CORE_VERSION_FALLBACK: &str = "([^"]+)"', src)
        self.assertEqual(m.group(1), version)


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestHookDecision(CoreBase):
    def _hook_home(self, case):
        now = time.time()
        configured = case.get("configured", True)
        st = {"version": 4, "offset": 11,
              "allowed_chats": [111] if configured else [],
              "owners": [111] if configured else [],
              "owner_of": {"111": 111} if configured else {},
              "config": {"ack": "typing"}, "bot_username": "mybot",
              "delivered": {}}
        if case.get("pending"):
            st["delivered"] = {"10": {
                "msg": {"update_id": 10, "message_id": 10, "chat_id": 111,
                        "chat_type": "private", "text": "hi",
                        "from": {"id": 111}, "from_owner": True},
                "n": 1, "until": now + 600, "delivered_at": now,
                "held": False}}
        files = {"watchman.heartbeat": "", "watchman.mode": "attached"}
        if case.get("stopped_marker"):
            files["watchman.stopped"] = "2026-01-01T00:00:00Z"
        home, env = self.make_home(st, files=files)
        hb = home / "watchman.heartbeat"
        age = case["heartbeat_age_s"]
        os.utime(hb, (now - age, now - age))
        return home, env

    def test_hook_fixture_cases_match_python_dry_run(self):
        for case in fixture("hook_grace.json")["cases"]:
            with self.subTest(case=case["name"]):
                home_r, env_r = self._hook_home(case)
                before = self.snapshot(home_r)
                rc_r, out_r, _, proc_r = self.run_rust(env_r, "hook-check")
                self.assertEqual(rc_r, 0, proc_r.stderr)
                # Decision only: no spawn recorded, no file touched.
                self.assertEqual(before, self.snapshot(home_r))
                self.assertFalse((home_r / "hook/state.json").exists())
                home_p, env_p = self._hook_home(case)
                rc_p, out_p, _, proc_p = self.run_py(
                    env_p, "hook-check", "--dry-run")
                self.assertEqual(rc_p, 0, proc_p.stderr)
                self.assertEqual(out_r, out_p, case["name"])
                if "expect_action" in case:
                    self.assertEqual(out_r["action"], case["expect_action"])
                if "expect_reason" in case:
                    self.assertEqual(out_r["reason"], case["expect_reason"])

    def test_hook_reset_is_reported_not_performed(self):
        files = {"hook/state.json": {"bots": {"main": {"attempts": 3}}}}
        home, env = self.make_home(dict(PAIRED), files=files)
        before = self.snapshot(home)
        rc, out, _, proc = self.run_rust(env, "hook-check", "--reset")
        self.assertEqual(rc, 0, proc.stderr)
        self.assertEqual(out, {"action": "reset", "details": {},
                               "reason": "dry run: nothing cleared"})
        self.assertEqual(before, self.snapshot(home))

    def test_hook_pending_detached_wakes_and_cooldown(self):
        now = time.time()
        st = dict(PAIRED)
        st["delivered"] = {"10": {
            "msg": {"update_id": 10, "chat_id": 111, "text": "hi"},
            "n": 1, "until": now + 600, "delivered_at": now - 10}}
        files = {"watchman.heartbeat": "", "watchman.mode": "detached"}
        rc, out, _ = self.assert_differential(
            ["hook-check"], state=st, files=files,
            py_argv=["hook-check", "--dry-run"])
        self.assertEqual((out["action"], out["reason"]),
                         ("wake", "watchman-pending"))
        files["hook/state.json"] = {
            "last_pending_ids": "main:10", "last_pending_wake": now - 10,
            "bots": {}}
        rc, out, _ = self.assert_differential(
            ["hook-check"], state=st, files=files,
            py_argv=["hook-check", "--dry-run"])
        self.assertEqual(out["reason"], "pending-wake-cooldown")

    def test_hook_alive_and_rotating(self):
        proc = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)",
             "telegram.py", "watch"])
        self.addCleanup(lambda: (proc.kill(), proc.wait()))
        now = time.time()
        files = {"watchman.pid": str(proc.pid), "watchman.heartbeat": "",
                 "watchman.mode": "attached"}
        rc, out, _ = self.assert_differential(
            ["hook-check"], state=dict(PAIRED), files=files,
            py_argv=["hook-check", "--dry-run"])
        self.assertEqual(out["reason"], "heartbeat-fresh")
        files["health.json"] = {
            "pid": proc.pid, "consecutive_errors": 1,
            "error_since": now - 60, "process_started_at": now - 600,
            "updated_at": now}
        rc, out, _ = self.assert_differential(
            ["hook-check"], state=dict(PAIRED), files=files,
            py_argv=["hook-check", "--dry-run"])
        self.assertEqual(out["reason"], "alive-erroring")
        st = dict(PAIRED)
        st["session"] = {"id": "s1", "handled": 50,
                         "rotating_until": now + 600}
        rc, out, _ = self.assert_differential(
            ["hook-check"], state=st, files={},
            py_argv=["hook-check", "--dry-run"])
        self.assertEqual(out["reason"], "rotating")


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestDoctorOffline(CoreBase):
    def _checks_by_name(self, out):
        return {c["check"]: c for c in out["checks"]}

    def test_doctor_offline_shape_and_common_checks(self):
        home_r, env_r = self.make_home(dict(PAIRED))
        before = self.snapshot(home_r)
        rc_r, out_r, _, proc_r = self.run_rust(env_r, "doctor")
        self.assertEqual(rc_r, 0, proc_r.stderr)
        self.assertEqual(before, self.snapshot(home_r))
        self.assertTrue(out_r["ok"])
        self.assertTrue(out_r["offline"])
        home_p, env_p = self.make_home(dict(PAIRED))
        rc_p, out_p, _, proc_p = self.run_py(env_p, "doctor")
        self.assertEqual(rc_p, 0, proc_p.stderr)
        rust_checks = self._checks_by_name(out_r)
        py_checks = self._checks_by_name(out_p)
        # Every offline check agrees exactly (state-folder path is
        # the only home-specific detail).
        for name in ("skill version", "bot", "skill files", "paired chats"):
            self.assertEqual(rust_checks[name], py_checks[name], name)
        self.assertEqual(rust_checks["state folder"]["ok"],
                         py_checks["state folder"]["ok"])
        self.assertTrue(rust_checks["state folder"]["detail"]
                        .endswith("/state"))
        # Network checks exist, in Python's positions, marked skipped.
        self.assertEqual([c["check"] for c in out_r["checks"]],
                         [c["check"] if c["check"] != "python"
                          else "rust core" for c in out_p["checks"]])
        for name in ("credential helper", "credential entry", "getMe",
                     "webhook"):
            self.assertIn("skipped", rust_checks[name]["detail"])
        for key in ("version", "relay_versions", "gateway_version",
                    "gateway_lag", "gateway_lag_warning_fa"):
            self.assertEqual(out_r[key], out_p[key], key)

    def test_doctor_file_bot_unconfigured_gateway(self):
        home, env = self.make_home(dict(PAIRED))
        rc, out, _, proc = self.run_rust(env, "--bot", "file", "doctor")
        self.assertEqual(rc, 5, proc.stderr)  # unhealthy, like Python
        checks = self._checks_by_name(out)
        self.assertEqual(checks["file gateway"],
                         {"check": "file gateway", "ok": False,
                          "detail": "not configured"})
        self.assertFalse(out["ok"])

    def test_doctor_corrupt_state(self):
        home, env = self.make_home("{not json")
        rc, out, _, proc = self.run_rust(env, "doctor")
        self.assertEqual(rc, 5, proc.stderr)
        folder = [c for c in out["checks"] if c["check"] == "state folder"]
        self.assertEqual(len(folder), 2)  # Python's try/except shape
        self.assertFalse(folder[1]["ok"])
        self.assertIn("unreadable", folder[1]["detail"])


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestStateRoundtrip(CoreBase):
    def test_healthy_python_state_roundtrips_without_diff(self):
        # Python writes a normalized state (ack saves), the copy is
        # round-tripped by Rust: byte-identical, no write.
        home_p, env_p = self.make_home(
            {"version": 3, "offset": 7, "allowed_chats": [111],
             "owners": [111], "done": [1]})
        rc, _, _, proc = self.run_py(env_p, "ack", "--ids", "6")
        self.assertEqual(rc, 0, proc.stderr)
        written = (home_p / "state.json").read_bytes()
        home_r, env_r = self.make_home(written.decode("utf-8"))
        rc, out, _, proc = self.run_rust(
            env_r, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 0, proc.stderr)
        self.assertFalse(out["changed"])
        self.assertEqual((home_r / "state.json").read_bytes(), written)

    def test_old_state_migration_backup_and_python_loads_it(self):
        old = {"version": 3, "offset": 7, "allowed_chats": [111],
               "owners": [111], "done": [1, 2],
               "schedules": [{"id": "a", "kind": "daily", "mode": "text",
                              "chat_id": 111, "text": "یادآوری",
                              "next_run": 9999999999, "time_hm": "09:00",
                              "telegram_delivery": True}],
               "custom_future_field": {"keep": [1, 2, 3]}}
        home, env = self.make_home(old)
        original = (home / "state.json").read_bytes()
        rc, out, _, proc = self.run_rust(
            env, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 0, proc.stderr)
        self.assertTrue(out["changed"])
        self.assertTrue(out["backup_written"])
        # Backup is the exact pre-migration bytes (rollback source).
        self.assertEqual((home / "state.json.bak").read_bytes(), original)
        st = json.loads((home / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(st["version"], 4)
        self.assertEqual(st["offset"], 7)
        self.assertEqual(st["allowed_chats"], [111])
        self.assertNotIn("done", st)
        self.assertEqual(st["custom_future_field"], {"keep": [1, 2, 3]})
        self.assertEqual(st["schedules"][0]["telegram_delivery"], True)
        for key in ("delivered", "config", "session", "owners",
                    "ever_paired"):
            self.assertIn(key, st)
        self.assertTrue(st["ever_paired"])
        # Permissions like Python's save.
        self.assertEqual(
            stat.S_IMODE(os.stat(home / "state.json").st_mode), 0o600)
        self.assertEqual(
            stat.S_IMODE(os.stat(home / "state.json.bak").st_mode), 0o600)
        # Python loads the migrated copy and answers the same.
        rc, out_py, _, proc = self.run_py(env, "chats")
        self.assertEqual((rc, out_py["allowed_chats"]), (0, [111]))
        rc, out_py, _, proc = self.run_py(env, "status")
        self.assertEqual(rc, 0, proc.stderr)
        self.assertEqual(out_py["scheduled_count"], 1)
        # Second roundtrip is a no-op (stable fixed point).
        rc, out2, _, proc = self.run_rust(
            env, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 0, proc.stderr)
        self.assertFalse(out2["changed"])

    def test_corrupt_state_recovers_from_backup_on_copy(self):
        good = {"version": 4, "offset": 42, "allowed_chats": [111],
                "owners": [111]}
        home, env = self.make_home("{not json", backup=good)
        bak_before = (home / "state.json.bak").read_bytes()
        rc, out, _, proc = self.run_rust(
            env, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 0, proc.stderr)
        self.assertTrue(out["recovered_from_backup"])
        st = json.loads((home / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(st["offset"], 42)
        self.assertEqual(st["allowed_chats"], [111])
        # The broken file was never backed up over the good backup.
        self.assertEqual((home / "state.json.bak").read_bytes(), bak_before)

    def test_roundtrip_refusals_write_nothing(self):
        home, env = self.make_home(dict(PAIRED))
        before = self.snapshot(home)
        rc, _, err, _ = self.run_rust(env, "state-roundtrip")
        self.assertEqual(rc, 2)
        self.assertIn("--confirm-copy", err["hint"])
        env_no_home = dict(env)
        env_no_home.pop("TELEGRAM_SKILL_HOME", None)
        rc, _, err, _ = self.run_rust(
            env_no_home, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 2)
        env_default = dict(env)
        env_default["TELEGRAM_SKILL_HOME"] = str(
            Path.home() / "workspace/telegram-state")
        rc, _, err, _ = self.run_rust(
            env_default, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 2)
        self.assertIn("live", err["error"])
        self.assertEqual(before, self.snapshot(home))

    def test_crash_between_write_steps_keeps_state_whole(self):
        old = {"version": 3, "offset": 7, "allowed_chats": [111],
               "owners": [111]}
        for point in ("after-backup", "before-save", "before-rename"):
            with self.subTest(point=point):
                home, env = self.make_home(old)
                original = (home / "state.json").read_bytes()
                env = dict(env, CORE_TEST_CRASH_POINT=point)
                rc, _, _, _ = self.run_rust(
                    env, "state-roundtrip", "--confirm-copy")
                self.assertEqual(rc, 101)
                # Original state intact and still loadable by Python.
                self.assertEqual((home / "state.json").read_bytes(),
                                 original)
                rc, out, _, proc = self.run_py(env, "chats")
                self.assertEqual((rc, out["allowed_chats"]), (0, [111]))
        # Crash after rename: the new state is complete, backup is
        # the original — either side of the rename is whole.
        home, env = self.make_home(old)
        original = (home / "state.json").read_bytes()
        env = dict(env, CORE_TEST_CRASH_POINT="after-rename")
        rc, _, _, _ = self.run_rust(env, "state-roundtrip", "--confirm-copy")
        self.assertEqual(rc, 101)
        st = json.loads((home / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(st["version"], 4)
        self.assertEqual(st["allowed_chats"], [111])
        self.assertEqual((home / "state.json.bak").read_bytes(), original)
        rc, out, _, proc = self.run_py(env, "chats")
        self.assertEqual((rc, out["allowed_chats"]), (0, [111]))


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestDistributionPrepared(CoreBase):
    SCRIPT = SKILL / "hooks/core-rust-install.sh"

    def _script_with_pin(self, sha):
        text = self.SCRIPT.read_text(encoding="utf-8")
        text = text.replace('CORE_PREBUILT_URL=""',
                            'CORE_PREBUILT_URL="https://example.invalid/'
                            'telegram-core.tar.gz"')
        text = text.replace('CORE_PREBUILT_SHA256=""',
                            f'CORE_PREBUILT_SHA256="{sha}"')
        path = Path(self.tmp) / "core-rust-install.sh"
        path.write_text(text, encoding="utf-8")
        return path

    def _asset(self):
        asset = Path(self.tmp) / "telegram-core.tar.gz"
        with tarfile.open(asset, "w:gz") as tar:
            tar.add(BIN, arcname="telegram-core")
        sha = hashlib.sha256(asset.read_bytes()).hexdigest()
        return asset, sha

    def test_install_script_refuses_without_pin_or_confirms(self):
        install_dir = Path(self.tmp) / "bin"
        env = dict(os.environ, CORE_INSTALL_DIR=str(install_dir))
        for argv in ([], ["--confirm"], ["--confirm", "--confirm"]):
            proc = subprocess.run(["bash", str(self.SCRIPT)] + argv,
                                  capture_output=True, text=True, env=env)
            self.assertNotEqual(proc.returncode, 0, argv)
            self.assertFalse((install_dir / "telegram-core").exists())

    def test_install_script_checksum_gate_and_rollback(self):
        asset, sha = self._asset()
        install_dir = Path(self.tmp) / "bin"
        env = dict(os.environ, CORE_INSTALL_DIR=str(install_dir),
                   CORE_ASSET_FILE=str(asset))
        # Wrong pin: refused, previous binary untouched.
        install_dir.mkdir(parents=True)
        (install_dir / "telegram-core").write_text("previous",
                                                   encoding="utf-8")
        script = self._script_with_pin("0" * 64)
        proc = subprocess.run(
            ["bash", str(script), "--confirm", "--confirm"],
            capture_output=True, text=True, env=env)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("checksum mismatch", proc.stderr)
        self.assertEqual((install_dir / "telegram-core")
                         .read_text(encoding="utf-8"), "previous")
        # Right pin: installs, core-info verifies, rollback deletes.
        script = self._script_with_pin(sha)
        proc = subprocess.run(
            ["bash", str(script), "--confirm", "--confirm"],
            capture_output=True, text=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn('"implementation":"rust"', proc.stdout)
        proc = subprocess.run(["bash", str(script), "--rollback"],
                              capture_output=True, text=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse((install_dir / "telegram-core").exists())

    def test_release_workflow_is_immutable_musl_with_checksum(self):
        wf = (ROOT / ".github/workflows/core-release-asset.yml") \
            .read_text(encoding="utf-8")
        self.assertIn("x86_64-unknown-linux-musl", wf)
        self.assertIn("sha256sum", wf)
        self.assertIn("immutable", wf)
        self.assertNotIn("--clobber", wf)
        ci = (ROOT / ".github/workflows/test.yml").read_text(encoding="utf-8")
        self.assertIn("native/core/Cargo.toml", ci)


if __name__ == "__main__":
    unittest.main()
