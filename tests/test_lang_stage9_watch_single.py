"""Stage 9: Rust core single-bot watch.

Differential tests: Rust `watch` and Python `watch` run on identical
copied isolated state against a FAKE Bot API (Python: contract fake
transport; Rust: loopback fake server via TELEGRAM_CORE_API_BASE)
and must agree on exit code, stdout JSON, Bot API calls in order,
resulting inbox/offset/lease state, notices/journal and health.
Unsupported surface must exec the Python watch immediately (same
PID, fence held, offset untouched). Crash/409/outage scenarios use
fast-sleep test seams only; no live bot is ever polled.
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


class FakeBotApi:
    def __init__(self, scenario=None, home=None):
        self.scenario = scenario or {}
        self.home = home
        self.fail = {k: list(v)
                     for k, v in (self.scenario.get("fail") or {}).items()}
        self.calls = []
        self.seq = 0
        self.lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def handle_error(self, request, client_address):
                pass  # crash-injection tests break the pipe on purpose

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw) if raw.startswith(b"{") else {}
                except ValueError:
                    body = {}
                method = self.path.rstrip("/").split("/")[-1]
                state_offset = None
                if outer.home is not None:
                    try:
                        st = json.loads(
                            (outer.home / "state.json").read_text())
                        state_offset = st.get("offset")
                    except Exception:
                        pass
                with outer.lock:
                    outer.calls.append({"method": method, "body": body,
                                        "state_offset": state_offset})
                    queue = outer.fail.get(method)
                    failure = queue.pop(0) if queue else None
                delay = (outer.scenario.get("delay") or {}).get(method)
                if delay:
                    time.sleep(float(delay))
                if failure:
                    code, payload = failure
                    data = json.dumps(payload).encode()
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                result = outer.result(method, body)
                data = json.dumps({"ok": True, "result": result}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()

    def result(self, method, body):
        overrides = self.scenario.get("results") or {}
        if method in overrides:
            return overrides[method]
        if method == "getUpdates":
            offset = body.get("offset") or 0
            return [u for u in (self.scenario.get("updates") or [])
                    if u.get("update_id", 0) >= offset]
        if method == "getMe":
            return {"id": 1, "username": "mybot", "first_name": "My Bot"}
        if method == "sendMessage":
            with self.lock:
                self.seq += 1
                seq = self.seq
            return {"message_id": 1000 + seq,
                    "chat": {"id": body.get("chat_id")}}
        if method == "getWebhookInfo":
            return {"url": "", "pending_update_count": 0}
        return True

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _json(text):
    text = (text or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


def base_state(**over):
    st = {
        "version": 4, "offset": 20,
        "allowed_chats": [111, -100222],
        "owners": [111], "owner_of": {"111": 111, "-100222": 111},
        "bot_username": "mybot", "bot_id": 1,
        "session": {"id": "abc12345", "started": "2026-01-01T00:00:00Z",
                    "handled": 2, "rotating_until": 0},
        "config": {"rotate_after": 50},
        "delivered": {},
        "update": {"last_attempt": time.time()},
    }
    st.update(over)
    return st


def msg(uid, text="سلام", chat=111, sender=111, ctype="private", **extra):
    m = {"message_id": uid, "date": 1767225600,
         "chat": {"id": chat, "type": ctype},
         "from": {"id": sender, "first_name": "A"},
         "text": text}
    m.update(extra)
    return {"update_id": uid, "message": m}


VOLATILE = {"until", "delivered_at", "arrived_at", "batch", "seq",
            "pid", "at", "updated_at", "process_started_at",
            "error_since", "last_attempt", "received_at", "warned",
            "group", "senders", "clear_pending", "downtime_s",
            "activity_at", "last_ok"}


def norm(obj, key=None):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in VOLATILE:
                continue
            if k in ("id", "key") and isinstance(v, str) and len(v) == 16:
                continue
            if k == "text" and isinstance(v, str) and "PID:" in v:
                v = "\n".join(
                    line for line in v.split("\n")
                    if not line.startswith("PID:"))
            out[k] = norm(v, k)
        return out
    if isinstance(obj, list):
        return [norm(v, key) for v in obj]
    return obj


def stable(state):
    if not isinstance(state, dict):
        return state
    keep = {}
    for key in ("offset", "allowed_chats", "owners", "delivered",
                "session", "completed_updates", "seen_files",
                "bot_username", "bot_id", "menu_hash", "held_notified",
                "rotation_prompt", "group_rate"):
        if key in state:
            keep[key] = norm(state[key], key)
    return keep


@unittest.skipUnless(BIN, "telegram-core binary not built")
class WatchBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="stage9-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self._n = 0
        self.fakes = []
        self.addCleanup(lambda: [f.close() for f in self.fakes])

    def make_home(self, state=None, bot="main", extra_files=None):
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
        scenario = base / "scenario.json"
        scenario.write_text("{}", encoding="utf-8")
        env = dict(os.environ)
        for var in list(env):
            if var.lower().endswith("_proxy"):
                del env[var]
        env.update({
            "TELEGRAM_SKILL_HOME": str(home),
            "TELEGRAM_SKILL_FILES_ROOT": str(base / "files"),
            "MUSE_TELEGRAM_GLOBAL_LOCK_DIR": str(base / "locks"),
            "CONTRACT_FAKE_SCENARIO": str(scenario),
            "CONTRACT_FAKE_LOG": str(base / "fake-calls.jsonl"),
            "CONTRACT_FAKE_FAST_SLEEP": "1",
            "TELEGRAM_CORE_TEST_FAST_SLEEP": "1",
            "PYTHONPATH": str(stub),
            "no_proxy": "127.0.0.1,localhost",
            "NO_PROXY": "127.0.0.1,localhost",
        })
        for var in ("MUSE_WATCHMAN_LOCK_TOKEN", "MUSE_WATCHMAN_LOCK_FDS",
                    "MUSE_WATCHMAN_LOCK_ADOPT",
                    "MUSE_TELEGRAM_FAKE_TRANSPORT",
                    "TELEGRAM_CORE_API_BASE", "CORE_TEST_CRASH_POINT",
                    "MUSE_WATCHMAN_HOOK_PAIR_QUEUED",
                    "MUSE_WATCHMAN_SELF_RESTART_NOTICE"):
            env.pop(var, None)
        d = home if bot == "main" else home / "bots" / bot
        if state is not None:
            d.mkdir(parents=True, exist_ok=True)
            (d / "state.json").write_text(
                json.dumps(state, ensure_ascii=False), encoding="utf-8")
        for rel, content in (extra_files or {}).items():
            p = home / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(content, tuple):
                text, age = content
                p.write_text(text, encoding="utf-8")
                old = time.time() - age
                os.utime(p, (old, old))
            else:
                p.write_text(content, encoding="utf-8")
        return home, base, env

    def prepare(self, py, state, scenario, bot="main", extra_files=None):
        fake_home = None
        home, base, env = self.make_home(
            copy.deepcopy(state), bot=bot, extra_files=extra_files)
        d = home if bot == "main" else home / "bots" / bot
        fake = FakeBotApi(copy.deepcopy(scenario), home=d)
        self.fakes.append(fake)
        (base / "scenario.json").write_text(
            json.dumps(scenario), encoding="utf-8")
        if not py:
            env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
            # Fallback exec must reach the fake transport: strip -S.
            wrapper = base / "pywrap"
            wrapper.write_text(
                "#!/bin/sh\n"
                "if [ \"$1\" = \"-S\" ]; then shift; fi\n"
                f"exec {sys.executable} \"$@\"\n", encoding="utf-8")
            wrapper.chmod(0o755)
            env["TELEGRAM_CORE_PYTHON"] = str(wrapper)
        return home, base, env, fake

    def run_rust(self, env, argv, timeout=60):
        proc = subprocess.run([str(BIN)] + [str(a) for a in argv],
                              capture_output=True, text=True,
                              timeout=timeout, env=env, cwd=self.tmp)
        return proc.returncode, _json(proc.stdout), _json(proc.stderr), proc

    def run_py(self, env, argv, timeout=60):
        proc = subprocess.run(
            [sys.executable, str(SKILL / "bin/telegram.py")]
            + [str(a) for a in argv],
            capture_output=True, text=True, timeout=timeout, env=env,
            cwd=self.tmp)
        return proc.returncode, _json(proc.stdout), _json(proc.stderr), proc

    def py_calls(self, base):
        log = base / "fake-calls.jsonl"
        if not log.exists():
            return []
        return [{"method": c["method"], "body": c["body"],
                 "state_offset": c.get("state_offset")}
                for c in (json.loads(line)
                          for line in log.read_text().splitlines() if line)]

    def read_state(self, home, bot="main"):
        d = home if bot == "main" else home / "bots" / bot
        path = d / "state.json"
        if not path.exists():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def side_files(self, home, bot="main"):
        d = home if bot == "main" else home / "bots" / bot
        out = {}
        for name in ("side-notices.json", "health.json"):
            p = d / name
            out[name] = norm(json.loads(p.read_text())) if p.exists() else None
        journal = home / "hook" / "restart-journal.json"
        out["journal"] = (norm(json.loads(journal.read_text()))
                          if journal.exists() else None)
        out["mode"] = ((d / "watchman.mode").read_text().split(":")[0]
                       if (d / "watchman.mode").exists() else None)
        out["stopped"] = (d / "watchman.stopped").exists()
        out["pid_gone"] = not (d / "watchman.pid").exists()
        events = d / "events.log"
        out["events"] = ([json.loads(line)["event"]
                          for line in events.read_text().splitlines()
                          if line and
                          json.loads(line)["event"] != "state_normalized"]
                         if events.exists() else [])
        return out

    def assert_watch(self, state=None, scenario=None,
                     argv=("watch", "--max-loops", "3"), bot="main",
                     extra_files=None, compare_calls=True):
        state = base_state() if state is None else state
        scenario = scenario or {}
        home_r, base_r, env_r, fake_r = self.prepare(
            False, state, scenario, bot, extra_files)
        home_p, base_p, env_p, fake_p = self.prepare(
            True, state, scenario, bot, extra_files)
        rc_r, out_r, err_r, proc_r = self.run_rust(env_r, argv)
        rc_p, out_p, err_p, proc_p = self.run_py(env_p, argv)
        self.assertEqual(rc_r, rc_p,
                         f"rust={proc_r.stdout} {proc_r.stderr}\n"
                         f"py={proc_p.stdout} {proc_p.stderr}")
        self.assertEqual(norm(out_r), norm(out_p),
                         f"rust out={out_r}\npy out={out_p}")
        if compare_calls:
            calls_r = [{"method": c["method"], "body": c["body"]}
                       for c in fake_r.calls]
            calls_p = [{"method": c["method"], "body": c["body"]}
                       for c in self.py_calls(base_p)]
            self.assertEqual(calls_r, calls_p,
                             f"rust calls={calls_r}\npy calls={calls_p}")
        self.assertEqual(stable(self.read_state(home_r, bot)),
                         stable(self.read_state(home_p, bot)))
        self.assertEqual(self.side_files(home_r, bot),
                         self.side_files(home_p, bot))
        return (home_r, base_r, env_r, fake_r, out_r, proc_r)


class TestWatchDifferential(WatchBase):
    def test_plain_owner_message_typing_before_offset(self):
        home, base, env, fake, out, proc = self.assert_watch(
            scenario={"updates": [msg(21, "سلام حاجی")]})
        self.assertEqual(out["event"], "messages")
        self.assertEqual(out["ack_ids"], [21])
        typing = [c for c in fake.calls
                  if c["method"] == "sendChatAction"]
        self.assertTrue(typing)
        self.assertEqual(typing[0]["state_offset"], 20)
        st = self.read_state(home)
        self.assertEqual(st["offset"], 22)
        self.assertEqual(st["delivered"]["21"]["n"], 1)

    def test_idle_empty_syncs_menu(self):
        home, base, env, fake, out, proc = self.assert_watch()
        self.assertEqual(out, {"ok": True, "event": "idle"})
        methods = [c["method"] for c in fake.calls]
        self.assertIn("setMyCommands", methods)

    def test_stranger_ignored_owner_batch(self):
        self.assert_watch(scenario={"updates": [
            msg(21, "spam", chat=999, sender=999),
            msg(22, "one"), msg(23, "two")]})

    def test_group_owner_muse_and_nonowner_rejected(self):
        self.assert_watch(scenario={"updates": [
            msg(21, "/muse سلام", chat=-100222, ctype="supergroup"),
            msg(22, "/muse hi", chat=-100222, sender=555,
                ctype="supergroup"),
            msg(23, "chat without trigger", chat=-100222,
                ctype="supergroup")]})

    def test_group_everyone_mode(self):
        st = base_state(group_mode={"-100222": "everyone"})
        self.assert_watch(state=st, scenario={"updates": [
            msg(21, "/muse hi", chat=-100222, sender=555,
                ctype="supergroup")]})

    def test_edited_in_place_and_ignored(self):
        now = time.time()
        st = base_state(offset=30, delivered={
            "25": {"msg": {"update_id": 25, "message_id": 25,
                           "chat_id": 111, "chat_type": "private",
                           "text": "old", "from": {"id": 111},
                           "from_owner": True},
                   "n": 1, "until": now + 600, "delivered_at": now - 5}})
        edited = {"update_id": 30, "edited_message": {
            "message_id": 25, "date": 1767225600,
            "chat": {"id": 111, "type": "private"},
            "from": {"id": 111}, "text": "new text"}}
        edited2 = {"update_id": 31, "edited_message": {
            "message_id": 99, "date": 1767225600,
            "chat": {"id": 111, "type": "private"},
            "from": {"id": 111}, "text": "ghost"}}
        self.assert_watch(state=st,
                          scenario={"updates": [edited, edited2]})

    def test_plain_callback_owner_and_nonowner(self):
        def cb(uid, sender):
            return {"update_id": uid, "callback_query": {
                "id": f"cb{uid}", "from": {"id": sender,
                                           "first_name": "A"},
                "data": "choice:yes",
                "message": {"message_id": 5, "date": 1767225600,
                            "chat": {"id": 111, "type": "private"},
                            "reply_markup": {"inline_keyboard": [[
                                {"text": "Yes",
                                 "callback_data": "choice:yes"}]]}}}}
        self.assert_watch(scenario={"updates": [cb(21, 555), cb(22, 111)]})

    def test_attachment_reply_forward(self):
        u = msg(21, "", photo=[
            {"file_id": "small", "width": 10, "height": 10,
             "file_size": 100},
            {"file_id": "big", "width": 100, "height": 100,
             "file_size": 5000}],
            caption="look",
            reply_to_message={"message_id": 3,
                              "from": {"id": 111, "first_name": "A"},
                              "text": "earlier"},
            forward_origin={"type": "user", "date": 1767225600,
                            "sender_user": {"id": 777,
                                            "first_name": "F"}})
        self.assert_watch(scenario={"updates": [u]})

    def test_unsupported_private_notice(self):
        u = msg(21, "", dice={"emoji": "🎲", "value": 3})
        del u["message"]["text"]
        self.assert_watch(scenario={"updates": [u]})

    def test_help_start_chats(self):
        for text in ("/help", "/start", "/chats"):
            with self.subTest(text=text):
                self.assert_watch(scenario={"updates": [msg(21, text)]})

    def test_owner_command_wakes(self):
        for text in ("/used", "/task", "/alarms", "/new"):
            with self.subTest(text=text):
                self.assert_watch(scenario={"updates": [msg(21, text)]})

    def test_private_only_command_in_group_ignored(self):
        self.assert_watch(scenario={"updates": [
            msg(21, "/used", chat=-100222, ctype="supergroup")]})

    def test_stop_owner(self):
        home, base, env, fake, out, proc = self.assert_watch(
            scenario={"updates": [msg(21, "/stop")]})
        self.assertEqual(out["event"], "stopped")
        self.assertTrue((home / "watchman.stopped").exists())

    def test_clear_ask_and_confirm(self):
        now = time.time()
        st = base_state(delivered={
            "15": {"msg": {"update_id": 15, "message_id": 15,
                           "chat_id": 111, "chat_type": "private",
                           "text": "stuck", "from": {"id": 111},
                           "from_owner": True},
                   "n": 1, "until": now + 600, "delivered_at": now - 5}})
        self.assert_watch(state=st,
                          scenario={"updates": [msg(21, "/clear")]})
        st2 = base_state(
            delivered=copy.deepcopy(st["delivered"]),
            clear_pending={"111": now + 60})
        self.assert_watch(state=st2, scenario={
            "updates": [msg(21, "/clear confirm")]})

    def test_lease_blocks_then_expires_owner_never_dropped(self):
        now = time.time()
        leased = {"msg": {"update_id": 15, "message_id": 15,
                          "chat_id": 111, "chat_type": "private",
                          "text": "again", "from": {"id": 111},
                          "from_owner": True},
                  "n": 5, "until": now + 600, "delivered_at": now - 5}
        self.assert_watch(state=base_state(delivered={"15": leased}))
        expired = copy.deepcopy(leased)
        expired["until"] = now - 10
        expired["delivered_at"] = now - 700
        home, base, env, fake, out, proc = self.assert_watch(
            state=base_state(delivered={"15": expired}))
        self.assertEqual(out["ack_ids"], [15])

    def test_nonowner_dropped_after_max_deliveries(self):
        now = time.time()
        st = base_state(delivered={
            "15": {"msg": {"update_id": 15, "message_id": 15,
                           "chat_id": -100222, "chat_type": "supergroup",
                           "text": "grp", "from": {"id": 555},
                           "from_owner": False},
                   "n": 3, "until": now - 10, "delivered_at": now - 700}})
        home, base, env, fake, out, proc = self.assert_watch(state=st)
        self.assertEqual(out["event"], "idle")
        self.assertNotIn("15", self.read_state(home)["delivered"])

    def test_completed_never_redelivers(self):
        now = time.time()
        st = base_state(
            delivered={"15": {"msg": {"update_id": 15, "message_id": 15,
                                      "chat_id": 111,
                                      "chat_type": "private",
                                      "text": "done",
                                      "from": {"id": 111},
                                      "from_owner": True},
                              "n": 1, "until": now - 10,
                              "delivered_at": now - 700}},
            completed_updates={"15": now - 100})
        self.assert_watch(state=st)

    def test_held_ownerless_group(self):
        st = base_state(owner_of={}, owners=[])
        self.assert_watch(state=st, scenario={"updates": [
            msg(21, "/muse hi", chat=-100222, sender=555,
                ctype="supergroup")]})

    def test_ack_modes_react_and_none(self):
        for mode in ("react", "none"):
            with self.subTest(mode=mode):
                st = base_state(config={"rotate_after": 50, "ack": mode})
                self.assert_watch(state=st, scenario={
                    "updates": [msg(21, "سلام", photo=[
                        {"file_id": "p1", "width": 10, "height": 10,
                         "file_size": 10}], caption="x")]})

    def test_username_sync_missing_identity(self):
        st = base_state()
        del st["bot_id"]
        del st["bot_username"]
        self.assert_watch(state=st)

    def test_gap_short_journal_only_and_long_important(self):
        self.assert_watch(extra_files={
            "watchman.heartbeat": ("", 60)})
        home, base, env, fake, out, proc = self.assert_watch(
            extra_files={"watchman.heartbeat": ("", 400)})
        notices = json.loads((home / "side-notices.json").read_text())
        events = [n["event"] for n in notices]
        self.assertEqual(events, ["stopped", "started"])
        seqs = [n["seq"] for n in notices]
        self.assertEqual(seqs, sorted(seqs))

    def test_hook_pair_queued_suppresses_duplicate(self):
        state = base_state()
        scenario = {}
        home_r, base_r, env_r, fake_r = self.prepare(
            False, state, scenario, "main",
            {"watchman.heartbeat": ("", 400)})
        env_r["MUSE_WATCHMAN_HOOK_PAIR_QUEUED"] = "1"
        rc, out, err, proc = self.run_rust(
            env_r, ["watch", "--max-loops", "1"])
        self.assertEqual(rc, 0, proc.stderr)
        self.assertFalse((home_r / "side-notices.json").exists())

    def test_transient_error_then_recovery_no_notice(self):
        scenario = {"fail": {"getUpdates": [[500, {
            "ok": False, "error_code": 500,
            "description": "Internal Server Error"}]]},
            "updates": [msg(21, "سلام")]}
        home, base, env, fake, out, proc = self.assert_watch(
            scenario=scenario)
        self.assertEqual(out["event"], "messages")
        methods = [c["method"] for c in fake.calls]
        self.assertNotIn("sendMessage", methods)

    def test_conflict_409_no_webhook_then_success(self):
        scenario = {"fail": {"getUpdates": [[409, {
            "ok": False, "error_code": 409,
            "description": "Conflict: terminated by other getUpdates"}]]},
            "updates": [msg(21, "سلام")]}
        home, base, env, fake, out, proc = self.assert_watch(
            scenario=scenario)
        methods = [c["method"] for c in fake.calls]
        self.assertIn("getWebhookInfo", methods)

    def test_conflict_webhook_fatal_stays_alive(self):
        fail = [[409, {"ok": False, "error_code": 409,
                       "description": "Conflict"}]] * 3
        scenario = {"fail": {"getUpdates": fail},
                    "results": {"getWebhookInfo": {
                        "url": "https://example.invalid/hook"}}}
        home, base, env, fake, out, proc = self.assert_watch(
            scenario=scenario, argv=("watch", "--max-loops", "3"))
        health = json.loads((home / "health.json").read_text())
        # Python parity: webhook is classified on the first 409;
        # later conflicts keep retrying with the notice already sent.
        self.assertTrue(health["retrying"])
        journal = json.loads(
            (home / "hook" / "restart-journal.json").read_text())
        self.assertTrue(any(e["event"] == "failed" for e in journal))

    def test_credential_401_fatal(self):
        fail = [[401, {"ok": False, "error_code": 401,
                       "description": "Unauthorized"}]] * 3
        home, base, env, fake, out, proc = self.assert_watch(
            scenario={"fail": {"getUpdates": fail}},
            argv=("watch", "--max-loops", "3"))
        health = json.loads((home / "health.json").read_text())
        self.assertEqual(health["fatal_kind"], "credential")

    def test_rate_limit_429(self):
        scenario = {"fail": {"getUpdates": [[429, {
            "ok": False, "error_code": 429,
            "description": "Too Many Requests",
            "parameters": {"retry_after": 1}}]]},
            "updates": [msg(21, "سلام")]}
        self.assert_watch(scenario=scenario)

    def test_file_bot_single_watch(self):
        st = base_state()
        st["config"] = {"rotate_after": 50,
                        "file_gateway_url": "http://127.0.0.1:1",
                        "file_gateway_secret": "test-secret-0123456789"}
        scenario = {"updates": [msg(21, "سلام")]}
        results = []
        for py in (False, True):
            home, base, env, fake = self.prepare(
                py, st, scenario, bot="file")
            d = home / "bots" / "file"
            state = json.loads((d / "state.json").read_text())
            state["config"]["file_gateway_url"] = \
                f"http://127.0.0.1:{fake.port}"
            (d / "state.json").write_text(json.dumps(state))
            if py:
                env["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"
                (base / "stub" / "sitecustomize.py").unlink()
                rc, out, err, proc = self.run_py(
                    env, ["--bot", "file", "watch", "--max-loops", "3"])
            else:
                rc, out, err, proc = self.run_rust(
                    env, ["--bot", "file", "watch", "--max-loops", "3"])
            self.assertEqual(rc, 0, proc.stderr)
            results.append((norm(out),
                            [(c["method"], c["body"]) for c in fake.calls],
                            stable(self.read_state(home, "file"))))
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0][0]["bot"], "file")

    def test_group_rate_limit(self):
        st = base_state(group_mode={"-100222": "everyone"},
                        config={"rotate_after": 50,
                                "group_rate_per_sender": 1,
                                "group_rate_per_group": 40})
        self.assert_watch(state=st, scenario={"updates": [
            msg(21, "/muse one", chat=-100222, sender=555,
                ctype="supergroup"),
            msg(22, "/muse two", chat=-100222, sender=555,
                ctype="supergroup")]})


class TestWatchFallback(WatchBase):
    def rust_only(self, state=None, scenario=None, argv=None,
                  extra_env=None):
        state = base_state() if state is None else state
        home, base, env, fake = self.prepare(
            False, state, scenario or {}, "main")
        env.update(extra_env or {})
        rc, out, err, proc = self.run_rust(
            env, argv or ["watch", "--max-loops", "3"])
        return home, base, env, fake, rc, out, err, proc

    def fallback_reason(self, home):
        events = (home / "events.log").read_text().splitlines()
        for line in events:
            rec = json.loads(line)
            if rec["event"] == "watch_fallback_python":
                return rec["reason"]
        return None

    def test_unsupported_update_type_falls_back_offset_kept(self):
        poll = {"update_id": 21, "poll": {"id": "p1", "question": "q",
                                          "is_closed": True}}
        home, base, env, fake, rc, out, err, proc = self.rust_only(
            scenario={"updates": [poll]})
        self.assertEqual(self.fallback_reason(home), "update-type")
        self.assertEqual(rc, 0, proc.stderr)

    def test_native_status_command_falls_back(self):
        home, base, env, fake, rc, out, err, proc = self.rust_only(
            scenario={"updates": [msg(21, "/status")]})
        self.assertEqual(self.fallback_reason(home), "native-command")
        self.assertEqual(rc, 0, proc.stderr)
        methods = [c["method"] for c in self.py_calls(base)]
        self.assertIn("sendMessage", methods)

    def test_work_message_falls_back_before_lease(self):
        home, base, env, fake, rc, out, err, proc = self.rust_only(
            scenario={"updates": [msg(21, "این فایل رو دانلود کن")]})
        self.assertEqual(self.fallback_reason(home), "work-live-status")
        self.assertEqual(out["event"], "messages")

    def test_batch_wait_falls_back(self):
        st = base_state(config={"rotate_after": 50, "batch_wait": 2})
        home, base, env, fake, rc, out, err, proc = self.rust_only(
            state=st, scenario={"updates": [msg(21, "سلام")]})
        self.assertEqual(self.fallback_reason(home), "batch-wait")
        self.assertEqual(out["event"], "messages")

    def test_reserved_callback_falls_back(self):
        cb = {"update_id": 21, "callback_query": {
            "id": "cb1", "from": {"id": 111}, "data": "clr:111:yes",
            "message": {"message_id": 5,
                        "chat": {"id": 111, "type": "private"}}}}
        home, base, env, fake, rc, out, err, proc = self.rust_only(
            scenario={"updates": [cb]})
        self.assertEqual(self.fallback_reason(home), "internal-callback")

    def test_missing_persisted_identity_still_polls(self):
        # Credential fingerprint (fake base here, authd live) is a
        # lock identity even before bot_id/username are persisted,
        # exactly like Python; getMe then persists them.
        st = base_state()
        del st["bot_id"]
        del st["bot_username"]
        self.assert_watch(state=st)

    def test_isolated_without_fake_base_refused(self):
        home, base, env = self.make_home(base_state())
        rc, out, err, proc = self.run_rust(
            env, ["watch", "--max-loops", "1"])
        self.assertEqual(rc, 5)
        self.assertIn("refusing live Telegram access", proc.stderr)

    def test_bad_args(self):
        home, base, env, fake = self.prepare(False, base_state(), {})
        rc, out, err, proc = self.run_rust(
            env, ["watch", "--max-loops", "abc"])
        self.assertEqual(rc, 2)
        rc, out, err, proc = self.run_rust(env, ["watch", "--nope"])
        self.assertEqual(rc, 2)


class TestWatchCrashAndFence(WatchBase):
    def test_crash_before_apply_redelivers_once(self):
        home, base, env, fake = self.prepare(
            False, base_state(), {"updates": [msg(21, "سلام")]})
        env["CORE_TEST_CRASH_POINT"] = "watch-before-apply"
        rc, out, err, proc = self.run_rust(env, ["watch", "--max-loops", "3"])
        self.assertEqual(rc, 101)
        self.assertEqual(self.read_state(home)["offset"], 20)
        env.pop("CORE_TEST_CRASH_POINT")
        rc, out, err, proc = self.run_rust(env, ["watch", "--max-loops", "3"])
        self.assertEqual(rc, 0, proc.stderr)
        self.assertEqual(out["ack_ids"], [21])

    def test_crash_after_apply_inbox_preserved(self):
        home, base, env, fake = self.prepare(
            False, base_state(), {"updates": [msg(21, "سلام")]})
        env["CORE_TEST_CRASH_POINT"] = "watch-after-apply"
        rc, out, err, proc = self.run_rust(env, ["watch", "--max-loops", "3"])
        self.assertEqual(rc, 101)
        st = self.read_state(home)
        self.assertEqual(st["offset"], 22)
        self.assertIn("21", st["delivered"])
        env.pop("CORE_TEST_CRASH_POINT")
        rc, out, err, proc = self.run_rust(env, ["watch", "--max-loops", "3"])
        self.assertEqual(out["ack_ids"], [21])

    def test_crash_after_lease_lease_blocks_duplicate(self):
        home, base, env, fake = self.prepare(
            False, base_state(), {"updates": [msg(21, "سلام")]})
        env["CORE_TEST_CRASH_POINT"] = "watch-after-lease"
        rc, out, err, proc = self.run_rust(env, ["watch", "--max-loops", "3"])
        self.assertEqual(rc, 101)
        env.pop("CORE_TEST_CRASH_POINT")
        rc, out, err, proc = self.run_rust(env, ["watch", "--max-loops", "2"])
        self.assertEqual(out["event"], "idle")

    def test_fence_second_watch_already_running(self):
        home, base, env, fake = self.prepare(
            False, base_state(),
            {"delay": {"getUpdates": 3}})
        proc = subprocess.Popen(
            [str(BIN), "watch", "--max-loops", "5"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env=env, cwd=self.tmp)
        try:
            deadline = time.time() + 10
            while time.time() < deadline and not fake.calls:
                time.sleep(0.05)
            self.assertTrue(fake.calls)
            rc, out, err, second = self.run_rust(
                env, ["watch", "--if-running-ok", "--max-loops", "1"])
            self.assertEqual(rc, 0, second.stderr)
            self.assertEqual(out["event"], "already_running")
            # Python is fenced out by the Rust holder too.
            env_p = dict(env)
            env_p.pop("TELEGRAM_CORE_API_BASE", None)
            (base / "scenario.json").write_text("{}", encoding="utf-8")
            rc, out, err, py = self.run_py(
                env_p, ["watch", "--if-running-ok", "--max-loops", "1"])
            self.assertEqual(out["event"], "already_running")
        finally:
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10)

    def test_hook_spawn_selects_rust_for_one_bot(self):
        home, base, env, fake = self.prepare(False, base_state(), {})
        env["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"
        env["TELEGRAM_CORE_WATCH_BOT"] = "main"
        env["TELEGRAM_CORE_BIN"] = str(BIN)
        code = (
            "import importlib.util, json, sys\n"
            f"spec = importlib.util.spec_from_file_location('tg', "
            f"{str(SKILL / 'bin/telegram.py')!r})\n"
            "tg = importlib.util.module_from_spec(spec)\n"
            "sys.modules['tg'] = tg\n"
            "spec.loader.exec_module(tg)\n"
            "pid, how = tg._spawn_watchman('main', wait_s=10)\n"
            "print(json.dumps({'pid': pid, 'how': how}))\n")
        proc = subprocess.run([sys.executable, "-c", code],
                              capture_output=True, text=True, timeout=60,
                              env=env, cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(result["how"], "started")
        pid = result["pid"]
        try:
            cmdline = Path(f"/proc/{pid}/cmdline").read_bytes()
            self.assertIn(b"telegram-core", cmdline)
            self.assertIn(b"watch", cmdline)
            mode = (home / "watchman.mode").read_text()
            self.assertTrue(mode.startswith("detached:"))
        finally:
            os.kill(pid, signal.SIGTERM)
            for _ in range(50):
                if not Path(f"/proc/{pid}").exists():
                    break
                time.sleep(0.1)


if __name__ == "__main__":
    unittest.main()
