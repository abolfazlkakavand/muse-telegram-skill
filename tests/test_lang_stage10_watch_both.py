"""Stage 10: Rust core watch-both dual hot hold.

Differential + behavioural tests against a FAKE Bot API serving
BOTH bots from one loopback server (main /botfake/<method>, file
/api/<method>) and isolated state only. No live bot is polled.

Covered: concurrent both-bot polling, interleaved/simultaneous
messages (neither queues behind the other, typing real/instant
before offset), stop-one (external and /stop) without affecting
the sibling, session rotation exclusion, child crash respawn,
parent SIGTERM/SIGKILL death handling and takeover, handoff and
update notices separate per bot in seq order (important-only),
Python fallback inside a child, selection env for both bots
(detached + attached + parent exec, default Python), and a
speed/concurrency proof with fake API delays.
"""
import copy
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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
OWNER = 111


def msg(uid, text="سلام", chat=OWNER, sender=OWNER):
    return {"update_id": uid, "message": {
        "message_id": uid, "date": 1767225600,
        "chat": {"id": chat, "type": "private"},
        "from": {"id": sender, "first_name": "A"}, "text": text}}


def base_state(bot, **over):
    st = {
        "version": 4, "offset": 20,
        "allowed_chats": [OWNER], "owners": [OWNER],
        "owner_of": {str(OWNER): OWNER},
        "bot_username": "mybot" if bot == "main" else "filebot",
        "bot_id": 1 if bot == "main" else 2,
        "session": {"id": "abc12345", "started": "2026-01-01T00:00:00Z",
                    "handled": 2, "rotating_until": 0},
        "config": {"rotate_after": 50},
        "delivered": {},
        "update": {"last_attempt": time.time()},
    }
    st.update(over)
    return st


class FakeBoth:
    """One fake server, two bots, mutable updates, per-bot delays."""

    def __init__(self, home, scenario=None):
        self.home = home
        self.scenario = {"main": {}, "file": {}}
        for bot, sc in (scenario or {}).items():
            self.scenario[bot] = copy.deepcopy(sc)
        self.calls = []
        self.lock = threading.Lock()
        self.seq = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def handle_error(self, request, client_address):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw) if raw.startswith(b"{") else {}
                except ValueError:
                    body = {}
                parts = [p for p in self.path.split("/") if p]
                bot = "file" if parts and parts[0] == "api" else "main"
                method = parts[-1] if parts else ""
                result, failure = outer.handle(bot, method, body)
                if failure:
                    code, payload = failure
                    data = json.dumps(payload).encode()
                    self.send_response(code)
                else:
                    data = json.dumps(
                        {"ok": True, "result": result}).encode()
                    self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except OSError:
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def _offset(self, bot):
        d = self.home if bot == "main" else self.home / "bots" / "file"
        try:
            return json.loads((d / "state.json").read_text()).get("offset")
        except Exception:
            return None

    def handle(self, bot, method, body):
        sc = self.scenario[bot]
        with self.lock:
            self.calls.append({
                "bot": bot, "method": method, "body": body,
                "at": time.monotonic(),
                "state_offset": self._offset(bot)})
            queue = (sc.get("fail") or {}).get(method)
            failure = queue.pop(0) if queue else None
            delay = (sc.get("delay") or {}).get(method)
            if isinstance(delay, list):
                delay = delay.pop(0) if delay else None
        if delay:
            time.sleep(float(delay))
        if failure:
            return None, failure
        if method == "getUpdates":
            offset = body.get("offset") or 0
            deadline = time.monotonic() + float(sc.get("poll_wait", 1.0))
            while True:
                with self.lock:
                    updates = [u for u in (sc.get("updates") or [])
                               if u.get("update_id", 0) >= offset]
                if updates or time.monotonic() >= deadline:
                    return updates, None
                time.sleep(0.02)
        if method == "getMe":
            return ({"id": 1, "username": "mybot", "first_name": "Main"}
                    if bot == "main" else
                    {"id": 2, "username": "filebot",
                     "first_name": "File"}), None
        if method == "sendMessage":
            with self.lock:
                self.seq += 1
                seq = self.seq
            return {"message_id": 1000 + seq,
                    "chat": {"id": body.get("chat_id")}}, None
        if method == "getWebhookInfo":
            return {"url": "", "pending_update_count": 0}, None
        return True, None

    def add(self, bot, update):
        with self.lock:
            self.scenario[bot].setdefault("updates", []).append(update)

    def bot_calls(self, bot, method=None):
        with self.lock:
            return [c for c in self.calls if c["bot"] == bot
                    and (method is None or c["method"] == method)]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


VOLATILE = {"until", "delivered_at", "arrived_at", "batch", "seq",
            "pid", "at", "updated_at", "process_started_at",
            "error_since", "last_attempt", "received_at", "warned",
            "activity_at", "last_ok", "downtime_s"}


def norm(obj):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in VOLATILE:
                continue
            if k in ("id", "key") and isinstance(v, str) and len(v) == 16:
                continue
            if k == "file_gateway_url":
                v = "gateway"
            if k == "text" and isinstance(v, str) and "PID:" in v:
                v = "\n".join(line for line in v.split("\n")
                              if not line.startswith("PID:"))
            out[k] = norm(v)
        return out
    if isinstance(obj, list):
        return [norm(v) for v in obj]
    return obj


@unittest.skipUnless(BIN, "telegram-core binary not built")
class BothBase(unittest.TestCase):
    def setUp(self):
        # Earlier in-process watch tests leave SIGCHLD ignored in
        # this process; children would auto-reap and subprocess
        # returncodes would read 0 (stage 2/6 defend the same way).
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        self.tmp = tempfile.mkdtemp(prefix="stage10-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self._n = 0
        self.fakes = []
        self.procs = []
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        for proc in self.procs:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
        for fake in self.fakes:
            fake.close()

    def make_case(self, scenario=None, main_state=None, file_state=None,
                  with_file=True, extra_env=None, py_updates=None):
        self._n += 1
        base = Path(self.tmp) / f"case{self._n}"
        home = base / "state"
        home.mkdir(parents=True)
        stub = base / "stub"
        stub.mkdir()
        shutil.copy(FIXTURES / "fake_transport.py",
                    stub / "sitecustomize.py")
        shutil.copy(ROOT / "tests/dynamic_credentials.py",
                    stub / "dynamic_credentials.py")
        scenario_path = base / "scenario.json"
        scenario_path.write_text(json.dumps(
            {"updates": py_updates or [],
             "delay": {"getUpdates": 0.3}}),
            encoding="utf-8")
        fake = FakeBoth(home, scenario)
        self.fakes.append(fake)
        ms = base_state("main") if main_state is None else main_state
        (home / "state.json").write_text(
            json.dumps(ms, ensure_ascii=False), encoding="utf-8")
        if with_file:
            fs = base_state("file") if file_state is None else file_state
            fs.setdefault("config", {})["file_gateway_url"] = \
                f"http://127.0.0.1:{fake.port}"
            fs["config"]["file_gateway_secret"] = \
                "test-secret-0123456789"
            d = home / "bots" / "file"
            d.mkdir(parents=True)
            (d / "state.json").write_text(
                json.dumps(fs, ensure_ascii=False), encoding="utf-8")
        wrapper = base / "pywrap"
        wrapper.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = \"-S\" ]; then shift; fi\n"
            f"exec {sys.executable} \"$@\"\n", encoding="utf-8")
        wrapper.chmod(0o755)
        env = dict(os.environ)
        for var in list(env):
            if var.lower().endswith("_proxy") or var.startswith(
                    ("TELEGRAM_", "MUSE_", "CORE_", "CONTRACT_")):
                del env[var]
        env.update({
            "TELEGRAM_SKILL_HOME": str(home),
            "TELEGRAM_SKILL_FILES_ROOT": str(base / "files"),
            "MUSE_TELEGRAM_GLOBAL_LOCK_DIR": str(base / "locks"),
            "CONTRACT_FAKE_SCENARIO": str(scenario_path),
            "CONTRACT_FAKE_LOG": str(base / "fake-calls.jsonl"),
            "TELEGRAM_CORE_TEST_FAST_SLEEP": "1",
            "TELEGRAM_CORE_API_BASE": f"http://127.0.0.1:{fake.port}",
            "TELEGRAM_CORE_PYTHON": str(wrapper),
            "TELEGRAM_CORE_BIN": str(BIN),
            "PYTHONPATH": str(stub),
            "no_proxy": "127.0.0.1,localhost",
            "NO_PROXY": "127.0.0.1,localhost",
        })
        for var in ("MUSE_WATCHMAN_LOCK_TOKEN", "MUSE_WATCHMAN_LOCK_FDS",
                    "MUSE_WATCHMAN_LOCK_ADOPT",
                    "MUSE_TELEGRAM_FAKE_TRANSPORT",
                    "CORE_TEST_CRASH_POINT",
                    "MUSE_WATCHMAN_HOOK_PAIR_QUEUED",
                    "MUSE_WATCHMAN_SELF_RESTART_NOTICE",
                    "TELEGRAM_CORE_WATCH_BOT",
                    "TELEGRAM_CORE_WATCH_BOTH",
                    "TELEGRAM_SKILL_DIR",
                    "CONTRACT_FAKE_FAST_SLEEP"):
            env.pop(var, None)
        env.update(extra_env or {})
        return home, base, env, fake

    # -- helpers ---------------------------------------------------
    def start_hold(self, env, python_parent=False):
        argv = ([sys.executable, str(SKILL / "bin/telegram.py"),
                 "watch-both"] if python_parent
                else [str(BIN), "watch-both"])
        proc = subprocess.Popen(
            argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, env=env, cwd=self.tmp, start_new_session=True)
        self.procs.append(proc)
        return proc

    def finish(self, proc, timeout=20):
        out, err = proc.communicate(timeout=timeout)
        return proc.returncode, (json.loads(out) if out.strip() else None), \
            out, err

    def run_hold(self, env, python_parent=False, timeout=20):
        return self.finish(self.start_hold(env, python_parent), timeout)

    def wait_for(self, fn, timeout=10, what="condition"):
        deadline = time.time() + timeout
        while time.time() < deadline:
            value = fn()
            if value:
                return value
            time.sleep(0.05)
        self.fail(f"timed out waiting for {what}")

    def bot_dir(self, home, bot):
        return home if bot == "main" else home / "bots" / "file"

    def child_pid(self, home, bot):
        path = self.bot_dir(home, bot) / "watchman.pid"
        try:
            return int(path.read_text().strip())
        except (OSError, ValueError):
            return None

    def alive(self, pid):
        return pid is not None and Path(f"/proc/{pid}").exists()

    def wait_polling(self, home, fake, bots=("main", "file")):
        for bot in bots:
            self.wait_for(
                lambda b=bot: fake.bot_calls(b, "getUpdates")
                and self.alive(self.child_pid(home, b)),
                what=f"{bot} polling")

    def read_state(self, home, bot):
        path = self.bot_dir(home, bot) / "state.json"
        return json.loads(path.read_text(encoding="utf-8"))

    def ack(self, env, bot, uid):
        argv = [str(BIN)]
        if bot == "file":
            argv += ["--bot", "file"]
        argv += ["ack", "--ids", str(uid)]
        proc = subprocess.run(argv, capture_output=True, text=True,
                              timeout=20, env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def journal(self, home):
        path = home / "hook" / "restart-journal.json"
        return json.loads(path.read_text()) if path.exists() else []

    def notices(self, home, bot):
        path = self.bot_dir(home, bot) / "side-notices.json"
        return json.loads(path.read_text()) if path.exists() else []


class TestConcurrentBoth(BothBase):
    def test_file_message_while_main_poll_delayed(self):
        # Speed/concurrency proof: main getUpdates hangs 3s in the
        # fake; the file message must still wake the hold at once.
        home, base, env, fake = self.make_case(scenario={
            "main": {"delay": {"getUpdates": [3.0]}},
            "file": {"updates": [msg(21, "فایل سلام")]}})
        started = time.monotonic()
        rc, out, _, err = self.run_hold(env)
        elapsed = time.monotonic() - started
        self.assertEqual(rc, 0, err)
        self.assertLess(elapsed, 2.0)
        self.assertEqual(out["event"], "messages")
        self.assertEqual(out["bot"], "file")
        self.assertEqual(out["ack_ids"], [21])
        typing = fake.bot_calls("file", "sendChatAction")
        self.assertTrue(typing)
        self.assertEqual(typing[0]["state_offset"], 20)

    def test_main_message_while_file_poll_delayed(self):
        home, base, env, fake = self.make_case(scenario={
            "file": {"delay": {"getUpdates": [3.0]}},
            "main": {"updates": [msg(21, "اصلی سلام")]}})
        started = time.monotonic()
        rc, out, _, err = self.run_hold(env)
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertEqual(rc, 0, err)
        self.assertEqual((out["event"], out["bot"], out["ack_ids"]),
                         ("messages", "main", [21]))

    def test_typing_instant_on_arrival_during_hold(self):
        home, base, env, fake = self.make_case()
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        added = time.monotonic()
        fake.add("main", msg(21, "حاجی سلام"))
        rc, out, _, err = self.finish(proc)
        elapsed = time.monotonic() - added
        self.assertEqual(rc, 0, err)
        self.assertLess(elapsed, 1.5)
        self.assertEqual(out["ack_ids"], [21])
        typing = fake.bot_calls("main", "sendChatAction")
        self.assertTrue(typing)
        self.assertLess(typing[0]["at"] - added, 1.0)
        self.assertEqual(typing[0]["state_offset"], 20)

    def test_interleaved_holds_no_queue_no_duplicate(self):
        home, base, env, fake = self.make_case(scenario={
            "main": {"updates": [msg(21, "main one")]}})
        rc, out, _, err = self.run_hold(env)
        self.assertEqual((out["bot"], out["ack_ids"]), ("main", [21]), err)
        self.ack(env, "main", 21)
        fake.add("file", msg(21, "file one"))
        rc, out, _, err = self.run_hold(env)
        self.assertEqual((out["bot"], out["ack_ids"]), ("file", [21]), err)
        self.ack(env, "file", 21)
        fake.add("main", msg(22, "main two"))
        rc, out, _, err = self.run_hold(env)
        self.assertEqual((out["bot"], out["ack_ids"]), ("main", [22]), err)
        self.assertEqual(self.read_state(home, "main")["offset"], 23)
        self.assertEqual(self.read_state(home, "file")["offset"], 22)

    def test_simultaneous_both_delivered_once_each(self):
        home, base, env, fake = self.make_case(scenario={
            "main": {"updates": [msg(21, "main")]},
            "file": {"updates": [msg(21, "file")]}})
        seen = []
        for _ in range(2):
            rc, out, _, err = self.run_hold(env)
            self.assertEqual(rc, 0, err)
            self.assertEqual(out["event"], "messages")
            seen.append(out["bot"])
            self.ack(env, out["bot"], out["ack_ids"][0])
        self.assertEqual(sorted(seen), ["file", "main"])

    def test_single_bot_configured_only_main(self):
        home, base, env, fake = self.make_case(
            scenario={"main": {"updates": [msg(21, "سلام")]}},
            with_file=False)
        rc, out, _, err = self.run_hold(env)
        self.assertEqual(rc, 0, err)
        self.assertEqual(out["bot"], "main")
        self.assertEqual(fake.bot_calls("file"), [])


class TestStopOneAndRotation(BothBase):
    def test_external_stop_one_sibling_keeps_polling(self):
        home, base, env, fake = self.make_case()
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        main_pid = self.child_pid(home, "main")
        file_pid = self.child_pid(home, "file")
        (home / "bots" / "file" / "watchman.stopped").write_text("now")
        os.kill(file_pid, signal.SIGTERM)
        rc, out, _, err = self.finish(proc)
        self.assertEqual(rc, 0, err)
        self.assertEqual(out, {"ok": True, "event": "idle", "bot": "file"})
        # Sibling untouched: same pid, still polling, delivers.
        self.assertTrue(self.alive(main_pid))
        fake.add("main", msg(21, "بعد از توقف فایل"))
        self.wait_for(
            lambda: "21" in self.read_state(home, "main")["delivered"],
            what="main inbox delivery after file stop")
        self.assertEqual(self.read_state(home, "main")["offset"], 22)

    def test_stop_command_message_then_next_hold_main_only(self):
        home, base, env, fake = self.make_case(scenario={
            "file": {"updates": [msg(21, "/stop")]}})
        rc, out, _, err = self.run_hold(env)
        self.assertEqual(rc, 0, err)
        self.assertEqual(out["event"], "stopped")
        self.assertTrue(
            (home / "bots" / "file" / "watchman.stopped").exists())
        file_polls = len(fake.bot_calls("file", "getUpdates"))
        fake.add("main", msg(21, "اصلی هنوز هست"))
        rc, out, _, err = self.run_hold(env)
        self.assertEqual((out["bot"], out["ack_ids"]), ("main", [21]), err)
        self.assertEqual(len(fake.bot_calls("file", "getUpdates")),
                         file_polls)

    def test_rotation_excludes_bot_and_both_down_idle(self):
        rotating = base_state("file")
        rotating["session"]["rotating_until"] = time.time() + 600
        home, base, env, fake = self.make_case(
            scenario={"main": {"updates": [msg(21, "سلام")]}},
            file_state=rotating)
        rc, out, _, err = self.run_hold(env)
        self.assertEqual((out["bot"], out["ack_ids"]), ("main", [21]), err)
        self.assertEqual(fake.bot_calls("file", "getUpdates"), [])

        both = base_state("main")
        both["session"]["rotating_until"] = time.time() + 600
        home, base, env, fake = self.make_case(
            main_state=both, file_state=rotating)
        rc, out, _, err = self.run_hold(env)
        self.assertEqual(rc, 0, err)
        self.assertEqual(out, {"ok": True, "event": "idle", "bot": "both"})
        self.assertEqual(fake.calls, [])


class TestDeathHandling(BothBase):
    def test_child_killed_respawns_sibling_untouched(self):
        home, base, env, fake = self.make_case()
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        main_pid = self.child_pid(home, "main")
        file_pid = self.child_pid(home, "file")
        os.kill(main_pid, signal.SIGKILL)
        new_pid = self.wait_for(
            lambda: (self.child_pid(home, "main")
                     if self.child_pid(home, "main") not in (None, main_pid)
                     and self.alive(self.child_pid(home, "main"))
                     else None),
            what="main child respawn")
        self.assertNotEqual(new_pid, main_pid)
        self.assertEqual(self.child_pid(home, "file"), file_pid)
        self.assertTrue(self.alive(file_pid))
        fake.add("main", msg(21, "بعد از کرش"))
        rc, out, _, err = self.finish(proc)
        self.assertEqual(rc, 0, err)
        self.assertEqual((out["bot"], out["ack_ids"]), ("main", [21]))

    def test_parent_sigterm_children_keep_polling(self):
        home, base, env, fake = self.make_case()
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        pids = {bot: self.child_pid(home, bot)
                for bot in ("main", "file")}
        proc.send_signal(signal.SIGTERM)
        rc, out, raw, err = self.finish(proc)
        self.assertEqual(rc, 0, err)
        self.assertIsNone(out)
        for pid in pids.values():
            self.assertTrue(self.alive(pid))
        self.assertFalse((home / "watch-both.pid").exists())
        fake.add("file", msg(21, "والد رفت ولی پیام رسید"))
        self.wait_for(
            lambda: "21" in self.read_state(home, "file")["delivered"],
            what="file inbox after parent death")

    def test_parent_sigkill_next_parent_takes_over_notices(self):
        home, base, env, fake = self.make_case()
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        old = {bot: self.child_pid(home, bot) for bot in ("main", "file")}
        proc.send_signal(signal.SIGKILL)
        proc.wait(timeout=10)
        for pid in old.values():
            self.assertTrue(self.alive(pid))
        # Add only after takeover: a message landing before it is
        # leased by the orphan child to the dead hold and correctly
        # waits out its lease instead of duplicating.
        proc2 = self.start_hold(env)
        self.wait_for(
            lambda: len([e for e in self.journal(home)
                         if e.get("reason") == "handoff"]) == 2,
            what="takeover handoff notices")
        fake.add("main", msg(21, "تحویل به والد جدید"))
        rc, out, _, err = self.finish(proc2)
        self.assertEqual(rc, 0, err)
        self.assertEqual((out["bot"], out["ack_ids"]), ("main", [21]))
        for pid in old.values():
            self.wait_for(lambda p=pid: not self.alive(p),
                          what="old child stopped")
        # Handoff notices: separate per bot, main then file, seq
        # order, important-only (suppressed, journal only).
        handoff = [e for e in self.journal(home)
                   if e.get("reason") == "handoff"]
        self.assertEqual([e["bot"] for e in handoff], ["main", "file"])
        self.assertEqual([e["event"] for e in handoff],
                         ["stopped", "stopped"])
        self.assertTrue(all(not e["immediate"] for e in handoff))
        ats = [e["at"] for e in handoff]
        self.assertEqual(ats, sorted(ats))
        for bot in ("main", "file"):
            queued = [n for n in self.notices(home, bot)
                      if n.get("reason") == "handoff"]
            self.assertEqual(queued, [])

    def test_second_parent_already_running_rust_and_python(self):
        home, base, env, fake = self.make_case()
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        second = subprocess.run([str(BIN), "watch-both"],
                                capture_output=True, text=True,
                                timeout=20, env=env, cwd=self.tmp)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(json.loads(second.stdout),
                         {"ok": True, "event": "already_running",
                          "bot": "both"})
        env_py = dict(env, MUSE_TELEGRAM_FAKE_TRANSPORT="1")
        second_py = subprocess.run(
            [sys.executable, str(SKILL / "bin/telegram.py"), "watch-both"],
            capture_output=True, text=True, timeout=20, env=env_py,
            cwd=self.tmp)
        self.assertEqual(second_py.returncode, 0, second_py.stderr)
        self.assertEqual(json.loads(second_py.stdout),
                         {"ok": True, "event": "already_running",
                          "bot": "both"})
        fake.add("main", msg(21, "سلام"))
        rc, out, _, err = self.finish(proc)
        self.assertEqual(out["ack_ids"], [21], err)


class TestFallbackAndSelection(BothBase):
    def test_child_falls_back_to_python_sibling_delivers(self):
        home, base, env, fake = self.make_case(
            scenario={"main": {"updates": [msg(21, "/status")]}},
            py_updates=[msg(21, "/status")])
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        events_path = home / "events.log"
        self.wait_for(
            lambda: events_path.exists() and any(
                json.loads(line).get("event") == "watch_fallback_python"
                for line in events_path.read_text().splitlines() if line),
            what="python fallback event")
        log = base / "fake-calls.jsonl"
        self.wait_for(
            lambda: log.exists() and "sendMessage" in log.read_text(),
            what="python /status reply")
        # The fallback child is Python now, same pid file.
        cmdline = Path(
            f"/proc/{self.child_pid(home, 'main')}/cmdline").read_bytes()
        self.assertIn(b"telegram.py", cmdline)
        fake.add("file", msg(21, "فایل بعد از fallback"))
        rc, out, _, err = self.finish(proc)
        self.assertEqual(rc, 0, err)
        self.assertEqual((out["bot"], out["ack_ids"]), ("file", [21]))

    def test_python_parent_rust_children_differential(self):
        scenario = {"main": {"updates": [msg(21, "سلام حاجی")]}}
        home_r, base_r, env_r, fake_r = self.make_case(scenario=scenario)
        rc_r, out_r, _, err_r = self.run_hold(env_r)
        home_p, base_p, env_p, fake_p = self.make_case(scenario=scenario)
        env_p["TELEGRAM_CORE_WATCH_BOT"] = "both"
        rc_p, out_p, _, err_p = self.run_hold(env_p, python_parent=True)
        self.assertEqual((rc_r, rc_p), (0, 0), f"{err_r}\n{err_p}")
        self.assertEqual(norm(out_r), norm(out_p))
        for bot in ("main", "file"):
            calls_r = [(c["method"], c["body"])
                       for c in fake_r.bot_calls(bot)]
            calls_p = [(c["method"], c["body"])
                       for c in fake_p.bot_calls(bot)]
            self.assertEqual(calls_r, calls_p, bot)
            self.assertEqual(norm(self.read_state(home_r, bot)),
                             norm(self.read_state(home_p, bot)), bot)
        self.assertEqual(norm(self.journal(home_r)),
                         norm(self.journal(home_p)))

    def test_python_parent_execs_rust_parent_when_selected(self):
        home, base, env, fake = self.make_case()
        env["TELEGRAM_CORE_WATCH_BOTH"] = "1"
        proc = self.start_hold(env, python_parent=True)
        self.wait_polling(home, fake)
        cmdline = Path(f"/proc/{proc.pid}/cmdline").read_bytes()
        self.assertIn(b"telegram-core", cmdline)
        self.assertIn(b"watch-both", cmdline)
        self.assertEqual(
            int((home / "watch-both.pid").read_text().strip()), proc.pid)
        fake.add("file", msg(21, "سلام"))
        rc, out, _, err = self.finish(proc)
        self.assertEqual((out["bot"], out["ack_ids"]), ("file", [21]), err)

    def test_selection_env_matrix_default_python(self):
        home, base, env, fake = self.make_case()
        code = (
            "import importlib.util, json, os, sys\n"
            f"spec = importlib.util.spec_from_file_location('tg10', "
            f"{str(SKILL / 'bin/telegram.py')!r})\n"
            "tg = importlib.util.module_from_spec(spec)\n"
            "sys.modules['tg10'] = tg\n"
            "spec.loader.exec_module(tg)\n"
            "out = {}\n"
            "for sel in (None, 'main', 'file', 'both', 'bogus'):\n"
            "    if sel is None:\n"
            "        os.environ.pop('TELEGRAM_CORE_WATCH_BOT', None)\n"
            "    else:\n"
            "        os.environ['TELEGRAM_CORE_WATCH_BOT'] = sel\n"
            "    out[str(sel)] = [tg._core_watch_selected(b)\n"
            "                     for b in ('main', 'file')]\n"
            "os.environ['TELEGRAM_CORE_WATCH_BOT'] = 'both'\n"
            "os.environ['TELEGRAM_CORE_BIN'] = '/nonexistent/core'\n"
            "out['missing_bin'] = [tg._core_watch_selected(b)\n"
            "                      for b in ('main', 'file')]\n"
            "print(json.dumps(out))\n")
        proc = subprocess.run([sys.executable, "-c", code],
                              capture_output=True, text=True, timeout=60,
                              env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(result, {
            "None": [False, False], "main": [True, False],
            "file": [False, True], "both": [True, True],
            "bogus": [False, False], "missing_bin": [False, False]})

    def test_detached_spawn_both_bots_rust(self):
        home, base, env, fake = self.make_case()
        env["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"
        env["TELEGRAM_CORE_WATCH_BOT"] = "both"
        code = (
            "import importlib.util, json, sys\n"
            f"spec = importlib.util.spec_from_file_location('tg10d', "
            f"{str(SKILL / 'bin/telegram.py')!r})\n"
            "tg = importlib.util.module_from_spec(spec)\n"
            "sys.modules['tg10d'] = tg\n"
            "spec.loader.exec_module(tg)\n"
            "print(json.dumps({b: tg._spawn_watchman(b, wait_s=10)\n"
            "                  for b in ('main', 'file')}))\n")
        proc = subprocess.run([sys.executable, "-c", code],
                              capture_output=True, text=True, timeout=60,
                              env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout.strip().splitlines()[-1])
        pids = []
        try:
            for bot in ("main", "file"):
                pid, how = result[bot]
                pids.append(pid)
                self.assertEqual(how, "started", bot)
                cmdline = Path(f"/proc/{pid}/cmdline").read_bytes()
                self.assertIn(b"telegram-core", cmdline)
                self.assertIn(b"\x00watch\x00", cmdline + b"\x00")
                mode = (self.bot_dir(home, bot)
                        / "watchman.mode").read_text()
                self.assertTrue(mode.startswith("detached:"), bot)
            self.wait_polling(home, fake)
        finally:
            for pid in pids:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass


class TestUpdateNotices(BothBase):
    def test_version_change_update_pair_both_bots_separate(self):
        home, base, env, fake = self.make_case(scenario={
            "main": {"poll_wait": 0.2}, "file": {"poll_wait": 0.2}})
        skill = base / "skill"
        (skill / "bin").mkdir(parents=True)
        (skill / "SKILL.md").write_text("# test\n", encoding="utf-8")
        (skill / "VERSION").write_text("3.9.55\n", encoding="utf-8")
        os.symlink(SKILL / "bin/telegram.py", skill / "bin/telegram.py")
        os.symlink(SKILL / "bin/tg.py", skill / "bin/tg.py")
        env["TELEGRAM_SKILL_DIR"] = str(skill)
        proc = self.start_hold(env)
        self.wait_polling(home, fake)
        (skill / "VERSION").write_text("3.9.56\n", encoding="utf-8")

        def pairs_ready():
            for bot in ("main", "file"):
                events = [(n["event"], n["reason"])
                          for n in self.notices(home, bot)]
                if events != [("stopped", "update"),
                              ("started", "update")]:
                    return False
            return True

        self.wait_for(pairs_ready, timeout=30,
                      what="update notice pairs both bots")
        for bot in ("main", "file"):
            notices = self.notices(home, bot)
            self.assertTrue(all(n["bot"] == bot for n in notices))
            self.assertTrue(all(n["immediate"] for n in notices))
            seqs = [n["seq"] for n in notices]
            self.assertEqual(seqs, sorted(seqs))
            self.assertIn("3.9.55", notices[0]["text"])
            self.assertIn("3.9.56", notices[1]["text"])
        journal = [e for e in self.journal(home)
                   if e.get("reason") == "update"]
        self.assertEqual(
            sorted((e["bot"], e["event"]) for e in journal),
            [("file", "started"), ("file", "stopped"),
             ("main", "started"), ("main", "stopped")])
        proc.send_signal(signal.SIGTERM)
        self.finish(proc)


class TestGuards(BothBase):
    def test_core_info_stage10(self):
        home, base, env, fake = self.make_case()
        proc = subprocess.run([str(BIN), "core-info"],
                              capture_output=True, text=True, timeout=20,
                              env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["stage"], 10)
        self.assertIn("watch-both", out["commands"])
        self.assertIn("watch", out["commands"])

    def test_isolated_without_fake_base_refused(self):
        home, base, env, fake = self.make_case()
        env.pop("TELEGRAM_CORE_API_BASE")
        proc = subprocess.run([str(BIN), "watch-both"],
                              capture_output=True, text=True, timeout=20,
                              env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 5)
        self.assertIn("refusing live Telegram access", proc.stderr)
        self.assertFalse((home / "watch-both.pid").exists())
        self.assertEqual(fake.calls, [])

    def test_bad_args(self):
        home, base, env, fake = self.make_case()
        proc = subprocess.run([str(BIN), "watch-both", "--nope"],
                              capture_output=True, text=True, timeout=20,
                              env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(fake.calls, [])


if __name__ == "__main__":
    unittest.main()
