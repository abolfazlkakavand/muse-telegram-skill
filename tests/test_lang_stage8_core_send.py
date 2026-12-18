"""Stage 8: Rust core send/ack/typing.

Differential tests: the Rust core and the Python CLI run the same
command sequence on identical copied state against a FAKE Bot API
(Python: contract fake transport via sitecustomize; Rust: a local
fake Bot API HTTP server via TELEGRAM_CORE_API_BASE, isolated state
only) and must agree on exit code, stdout/stderr JSON, the exact
Bot API calls (method + body, in order), and the resulting state
(delivered/ack tombstones/session/ledger incl. fingerprints).

No live bot/server is touched and nothing is polled: the fake
server is loopback-only, the override is refused outside isolated
state, and Python only talks to its in-process fake.
"""
import copy
import hashlib
import json
import os
import shutil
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
    """Loopback fake Bot API + file-bot gateway, scenario-driven
    exactly like tests/contract/fixtures/fake_transport.py:
    {"fail": {method: [[code, payload], ...]},
     "results": {method: result}, "delay": {method: seconds}}"""

    def __init__(self, scenario=None):
        self.scenario = scenario or {}
        self.fail = {k: list(v)
                     for k, v in (self.scenario.get("fail") or {}).items()}
        self.calls = []
        self.seq = 0
        self.lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw) if raw.startswith(b"{") else {}
                except ValueError:
                    body = {}
                method = self.path.rstrip("/").split("/")[-1]
                with outer.lock:
                    outer.calls.append({"method": method, "body": body,
                                        "path": self.path})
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
        if method == "getFile":
            return {"file_path": "photos/file_1.jpg"}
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
    now = time.time()
    st = {
        "version": 4, "offset": 20,
        "allowed_chats": [111, -100222],
        "owners": [111], "owner_of": {"111": 111, "-100222": 111},
        "bot_username": "mybot",
        "session": {"id": "abc12345", "started": "2026-01-01T00:00:00Z",
                    "handled": 2, "rotating_until": 0},
        "config": {"rotate_after": 50},
        "delivered": {
            "10": {"msg": {"update_id": 10, "message_id": 10, "chat_id": 111,
                           "chat_type": "private", "text": "hi",
                           "from": {"id": 111}, "from_owner": True},
                   "n": 1, "until": now + 600, "delivered_at": now - 5,
                   "batch": "b1"},
            "11": {"msg": {"update_id": 11, "message_id": 11, "chat_id": 111,
                           "chat_type": "private", "text": "yo",
                           "from": {"id": 111}, "from_owner": True},
                   "n": 1, "until": now + 600, "delivered_at": now - 4,
                   "batch": "b1"},
            "12": {"msg": {"update_id": 12, "message_id": 12,
                           "chat_id": -100222, "chat_type": "group",
                           "text": "grp", "from": {"id": 111},
                           "from_owner": True},
                   "n": 1, "until": now + 600, "delivered_at": now - 3,
                   "batch": "b2"},
        },
    }
    st.update(over)
    return st


VOLATILE_KEYS = {"created", "updated", "delivered_at", "until",
                 "started_at", "updated_at", "last_edit_at",
                 "cancel_requested_at", "model_heartbeat_at"}


def stable_state(state):
    """The state fields send/ack own, timestamps stripped."""
    if not isinstance(state, dict):
        return state
    keep = {}
    for key in ("offset", "allowed_chats", "owners", "delivered",
                "session", "completed_updates", "status_tombstones",
                "operation_ledger", "live_statuses"):
        if key in state:
            keep[key] = _strip(state[key], key)
    return keep


def _strip(obj, key=None):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in VOLATILE_KEYS:
                continue
            if key in ("completed_updates", "status_tombstones"):
                out[k] = "<t>"
            else:
                out[k] = _strip(v, k)
        return out
    if isinstance(obj, list):
        return [_strip(v) for v in obj]
    return obj


class SendBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="stage8-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self._n = 0
        self.fakes = []
        self.addCleanup(lambda: [f.close() for f in self.fakes])

    def make_home(self, state=None, bot="main", files=None,
                  py_gateway=False):
        self._n += 1
        base = Path(self.tmp) / f"case{self._n}"
        home = base / "state"
        home.mkdir(parents=True)
        stub = base / "stub"
        stub.mkdir()
        if not py_gateway:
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
        files_root = Path(self.tmp) / "files"
        files_root.mkdir(exist_ok=True)
        env.update({
            "TELEGRAM_SKILL_HOME": str(home),
            "TELEGRAM_SKILL_FILES_ROOT": str(files_root),
            "MUSE_TELEGRAM_GLOBAL_LOCK_DIR": str(base / "locks"),
            "CONTRACT_FAKE_SCENARIO": str(scenario),
            "CONTRACT_FAKE_LOG": str(base / "fake-calls.jsonl"),
            "PYTHONPATH": str(stub),
            "no_proxy": "127.0.0.1,localhost",
            "NO_PROXY": "127.0.0.1,localhost",
        })
        env.pop("MUSE_WATCHMAN_LOCK_TOKEN", None)
        env.pop("MUSE_WATCHMAN_LOCK_FDS", None)
        env.pop("MUSE_TELEGRAM_FAKE_TRANSPORT", None)
        env.pop("TELEGRAM_CORE_API_BASE", None)
        env.pop("CORE_TEST_CRASH_POINT", None)
        if py_gateway:
            # No sitecustomize: the gateway path does real loopback
            # HTTP to the fake gateway; the marker only lifts the
            # isolated-state guard, exactly as the stub would.
            env["MUSE_TELEGRAM_FAKE_TRANSPORT"] = "1"
        d = home if bot == "main" else home / "bots" / bot
        if state is not None:
            d.mkdir(parents=True, exist_ok=True)
            (d / "state.json").write_text(
                state if isinstance(state, str)
                else json.dumps(state, ensure_ascii=False),
                encoding="utf-8")
        for rel, content in (files or {}).items():
            p = files_root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content, encoding="utf-8")
        return home, base, env

    def run_rust(self, env, argv, stdin=None):
        proc = subprocess.run([str(BIN)] + [str(a) for a in argv],
                              capture_output=True, text=True, timeout=60,
                              env=env, cwd=self.tmp, input=stdin)
        return proc.returncode, _json(proc.stdout), _json(proc.stderr), proc

    def run_py(self, env, argv, stdin=None):
        proc = subprocess.run(
            [sys.executable, str(SKILL / "bin/telegram.py")]
            + [str(a) for a in argv],
            capture_output=True, text=True, timeout=60, env=env,
            cwd=self.tmp, input=stdin)
        return proc.returncode, _json(proc.stdout), _json(proc.stderr), proc

    def py_calls(self, base):
        log = base / "fake-calls.jsonl"
        if not log.exists():
            return []
        return [{"method": c["method"], "body": c["body"]}
                for c in (json.loads(line)
                          for line in log.read_text().splitlines() if line)]

    def read_state(self, home, bot="main"):
        d = home if bot == "main" else home / "bots" / bot
        path = d / "state.json"
        if not path.exists():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def assert_sequence(self, steps, state=None, scenario=None,
                        bot="main", files=None, py_gateway=False,
                        gateway_state=None):
        """Run the same argv sequence on Rust and Python against
        the fake Bot API; compare everything observable.

        steps: list of argv lists (or (argv, stdin) tuples).
        gateway_state: file-bot state (for --bot file cases, the
        fake gateway URL is injected into both copies)."""
        state = base_state() if state is None else state
        scenario = scenario or {}

        def prepare(py):
            st = copy.deepcopy(state)
            gw = copy.deepcopy(gateway_state) if gateway_state else None
            fake = FakeBotApi(copy.deepcopy(scenario))
            self.fakes.append(fake)
            home, base, env = self.make_home(
                st, bot=bot, files=files,
                py_gateway=py_gateway and py)
            if gw is not None:
                cfg = gw.setdefault("config", {})
                cfg["file_gateway_url"] = f"http://127.0.0.1:{fake.port}"
                cfg["file_gateway_secret"] = "test-gateway-secret-0123456789"
                d = home / "bots" / "file"
                d.mkdir(parents=True, exist_ok=True)
                (d / "state.json").write_text(
                    json.dumps(gw, ensure_ascii=False), encoding="utf-8")
            if py:
                (base / "scenario.json").write_text(
                    json.dumps(scenario), encoding="utf-8")
            else:
                env["TELEGRAM_CORE_API_BASE"] = \
                    f"http://127.0.0.1:{fake.port}"
            return home, base, env, fake

        home_r, base_r, env_r, fake_r = prepare(py=False)
        home_p, base_p, env_p, fake_p = prepare(py=True)

        for step in steps:
            argv, stdin = step if isinstance(step, tuple) else (step, None)
            rc_r, out_r, err_r, proc_r = self.run_rust(env_r, argv, stdin)
            rc_p, out_p, err_p, proc_p = self.run_py(env_p, argv, stdin)
            self.assertEqual(
                rc_r, rc_p,
                f"{argv}: rust rc={rc_r} out={proc_r.stdout!r} "
                f"err={proc_r.stderr!r} vs python rc={rc_p} "
                f"out={proc_p.stdout!r} err={proc_p.stderr!r}")
            self.assertEqual(out_r, out_p, f"{argv}: stdout differs")
            if err_r is None and err_p is None and not proc_r.stderr.strip() \
                    and not proc_p.stderr.strip():
                pass  # both silent on stderr (success / preview)
            elif err_r is None or err_p is None:
                # argparse-style usage errors: same exit, both
                # non-JSON, same final error line modulo prog name.
                self.assertIsNone(err_r, f"{argv}: rust stderr JSON, py not")
                self.assertIsNone(err_p, f"{argv}: py stderr JSON, rust not")
                last_r = proc_r.stderr.strip().splitlines()[-1] \
                    .replace("telegram-core", "telegram.py")
                last_p = proc_p.stderr.strip().splitlines()[-1]
                self.assertEqual(last_r, last_p, f"{argv}: usage error")
            else:
                self.assertEqual(err_r, err_p, f"{argv}: stderr differs")

        calls_r = [{"method": c["method"], "body": c["body"]}
                   for c in fake_r.calls]
        calls_p = (self.py_calls(base_p) if not py_gateway else
                   [{"method": c["method"], "body": c["body"]}
                    for c in fake_p.calls])
        self.assertEqual(calls_r, calls_p, "Bot API calls differ")
        state_r = stable_state(self.read_state(home_r, bot))
        state_p = stable_state(self.read_state(home_p, bot))
        self.assertEqual(state_r, state_p, "final state differs")
        return calls_r, state_r


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestSendBasic(SendBase):
    def test_send_preview_then_confirm_then_duplicate(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "سلام دنیا",
             "--ack-ids", "10,11"],
            ["send", "--chat-id", "111", "--text", "سلام دنیا",
             "--ack-ids", "10,11", "--confirm"],
            # Exact retry: ledger duplicate, no resend, ack re-runs.
            ["send", "--chat-id", "111", "--text", "سلام دنیا",
             "--ack-ids", "10,11", "--confirm"],
        ])

    def test_send_no_ack_plan_and_auto_ack(self):
        # No --ack-ids: leased owner messages from this chat are
        # attached automatically (duplicate guard), group one stays.
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "جواب", "--confirm"],
            ["send", "--chat-id", "111", "--text", "جواب", "--confirm"],
        ])

    def test_send_group_chat(self):
        self.assert_sequence([
            ["send", "--chat-id", "-100222", "--text", "گروه",
             "--ack-ids", "12", "--confirm"],
        ])

    def test_send_guards_and_usage(self):
        self.assert_sequence([
            ["send", "--chat-id", "999", "--text", "x", "--confirm"],
            ["send", "--chat-id", "@someone", "--text", "x", "--confirm"],
            ["send", "--chat-id", "111", "--text", "   ", "--confirm"],
            ["send", "--chat-id", "111", "--confirm"],
            ["send", "--text", "x"],
            ["send", "--chat-id", "111", "--format", "bogus"],
            ["send", "--chat-id", "111", "--reply-to", "x"],
            ["send", "--chat-id", "111", "--bogus"],
            ["send", "--c", "111", "--text", "x"],
            ["send", "--chat", "111", "--text", "اختصار"],
            ["send", "--chat-id=111", "--text=برابر"],
            # Fast-parser quirk: --confirm is consumed as the text.
            ["send", "--chat-id", "111", "--text", "--confirm"],
            ["send", "--chat-id"],
        ])

    def test_send_extras_and_typing_flag(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "با همه‌چیز",
             "--reply-to", "10", "--thread-id", "7", "--silent",
             "--no-preview", "--typing", "--confirm"],
        ])

    def test_typing_flag_failure_swallowed(self):
        scenario = {"fail": {"sendChatAction": [
            [400, {"ok": False, "error_code": 400,
                   "description": "Bad Request: chat not found"}]]}}
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "x", "--typing",
             "--confirm"],
        ], scenario=scenario)

    def test_send_stdin_and_text_file(self):
        self.assert_sequence([
            (["send", "--chat-id", "111", "--text", "-", "--confirm"],
             "از stdin سلام"),
            ["send", "--chat-id", "111", "--text-file",
             "files/note.txt", "--confirm"],
            ["send", "--chat-id", "111", "--text-file",
             "files/../escape.txt", "--confirm"],
            ["send", "--chat-id", "111", "--text-file",
             "files/.hidden.txt", "--confirm"],
            ["send", "--chat-id", "111", "--text-file",
             "files/my-secret.txt", "--confirm"],
            ["send", "--chat-id", "111", "--text-file",
             "files/missing.txt", "--confirm"],
        ], files={"note.txt": "متن فایل **مهم**",
                  ".hidden.txt": "x", "my-secret.txt": "x"})


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestFormats(SendBase):
    def test_md_rich(self):
        text = ("# عنوان\n"
                "سلام **پررنگ** و *ایتالیک* و ***هر دو*** و __زیرخط‌دار__\n"
                "++زیرخط++ ~~خط‌خورده~~ ||اسپویلر|| `code x=1`\n"
                "[لینک](https://example.com/a?b=1) و [بد](javascript:alert)\n"
                "> نقل‌قول\n> خط دوم\n"
                ">! نقل‌قول بازشونده\n"
                "- مورد اول\n  - مورد تو در تو\n"
                "```python\nprint('hi <x>')\n```\n"
                "عدد 2 * 3 و snake_case_name و **ناتمام")
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", text,
             "--format", "md", "--confirm"],
        ])

    def test_plain_auto_md_and_literal(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "این **خودکار** است",
             "--confirm"],
            ["send", "--chat-id", "111", "--text", "این **لفظی** است",
             "--format", "literal", "--confirm"],
            ["send", "--chat-id", "111", "--text", "متن ساده بدون نشانه",
             "--confirm"],
        ])

    def test_html_and_markdownv2(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "<b>html</b>",
             "--format", "html", "--confirm"],
            ["send", "--chat-id", "111", "--text", "*mdv2*",
             "--format", "markdownv2", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x" * 4001,
             "--format", "html", "--confirm"],
        ])

    def test_parse_entities_fallback(self):
        scenario = {"fail": {"sendMessage": [
            [400, {"ok": False, "error_code": 400,
                   "description": "Bad Request: can't parse entities: "
                                  "unclosed tag"}]]}}
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "**پررنگ** و `کد`",
             "--format", "md", "--confirm"],
        ], scenario=scenario)

    def test_split_plain_long(self):
        text = ("جملهٔ نمونه برای تقسیم پیام. " * 200).strip()
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", text, "--confirm"],
        ])

    def test_split_md_long_with_code(self):
        para = "پاراگراف **مهم** با متن کافی برای پر کردن پیام. " * 60
        code = "```\n" + "\n".join(f"line {i} " + "x" * 60
                                   for i in range(80)) + "\n```"
        text = para + "\n\n" + code + "\n\n" + para
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", text,
             "--format", "md", "--confirm"],
        ])

    def test_split_emoji_utf16(self):
        text = "😀" * 2500 + " پایان"
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", text, "--confirm"],
        ])

    def test_from_part(self):
        text = ("بخش نمونه. " * 500).strip()
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", text,
             "--from-part", "2", "--confirm"],
            ["send", "--chat-id", "111", "--text", text,
             "--from-part", "99", "--confirm"],
            ["send", "--chat-id", "111", "--text", text,
             "--from-part", "0", "--confirm"],
        ])


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestButtons(SendBase):
    def test_buttons_all_kinds(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "دکمه‌ها",
             "--button", "سایت|https://example.com",
             "--button", "کلیک|cb:act:1",
             "--button", "اپ|web_app:https://example.com/app",
             "--button-row", "الف|cb:a ; ب|cb:b",
             "--option", "بله|yes", "--option", "نه|no",
             "--confirm"],
        ])

    def test_buttons_bad(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "x",
             "--button", "بدون جداکننده", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--button", "رزرو|cb:ownok:123", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--button", "ناامن|http://example.com", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--button-row", " ; ", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--option", "بدون داده", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x"]
            + sum((["--option", f"گزینه{i}|{i}"] for i in range(9)), [])
            + ["--confirm"],
        ])


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestAck(SendBase):
    def test_ack_ids_upto_unknown_future(self):
        self.assert_sequence([
            ["ack", "--ids", "10"],
            ["ack", "--ids", "10,99"],
            ["ack", "--upto", "11"],
            ["ack", "--ids", "999"],
            ["ack", "--upto", "999"],
            ["ack", "--upto", "-1"],
            ["ack"],
            ["ack", "--ids", "1", "--upto", "1"],
            ["ack", "--ids", "a,b"],
            ["ack", "--ids", ""],
            ["ack", "--upto", "x"],
            ["ack", "extra"],
        ])

    def test_ack_upto_batch_only(self):
        # upto 11 removes 10+11 (same batch), group 12 stays.
        calls, state = self.assert_sequence([["ack", "--upto", "11"]])
        self.assertEqual(sorted(state["delivered"]), ["12"])

    def test_ack_auto_deletes_live_status(self):
        now = time.time()
        st = base_state(live_statuses={
            "10:work": {"chat_id": 111, "owner_id": 111,
                        "message_id": 555, "label": "کار می‌کنه",
                        "pending_label": None, "state": "running",
                        "started_at": now - 10, "updated_at": now - 5,
                        "last_edit_at": now - 5,
                        "cancel_requested": False,
                        "cancel_requested_at": None, "error": None,
                        "model_heartbeat_at": now - 5, "auto": False,
                        "auto_delete_pending": False},
            "11:work": {"chat_id": 111, "owner_id": 111,
                        "message_id": 556, "label": "کار می‌کنه",
                        "pending_label": None, "state": "running",
                        "started_at": now - 10, "updated_at": now - 5,
                        "last_edit_at": now - 5,
                        "cancel_requested": True,
                        "cancel_requested_at": now - 1, "error": None,
                        "model_heartbeat_at": now - 5, "auto": False,
                        "auto_delete_pending": False},
        })
        calls, state = self.assert_sequence(
            [["ack", "--ids", "10,11"]], state=st)
        self.assertEqual([c["method"] for c in calls], ["deleteMessage"])
        self.assertEqual(sorted(state["live_statuses"]), ["11:work"])
        self.assertIn("10:work", state["status_tombstones"])

    def test_ack_rotate_threshold(self):
        st = base_state()
        st["session"]["handled"] = 49
        st["config"] = {"rotate_after": 50}
        self.assert_sequence([["ack", "--ids", "10"]], state=st)

    def test_send_ack_plan_validation_before_send(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "x",
             "--ack-ids", "999", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--ack-upto", "999", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--ack-ids", "10", "--ack-upto", "10", "--confirm"],
            ["send", "--chat-id", "111", "--text", "x",
             "--ack-upto", "11", "--confirm"],
        ])


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestTyping(SendBase):
    def test_typing(self):
        self.assert_sequence([
            ["typing", "--chat-id", "111"],
            ["typing", "--chat-id", "111", "--action", "upload_photo"],
            ["typing", "--chat-id", "999"],
            ["typing", "--chat-id", "111", "--action", "bogus"],
            ["typing"],
            ["typing", "--chat-id", "@x"],
        ])


def fingerprint(op, payload):
    raw = json.dumps({"op": op, "payload": payload}, ensure_ascii=False,
                     sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestLedgerAndErrors(SendBase):
    def test_operation_id_explicit_and_mismatch(self):
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "یک",
             "--operation-id", "op-1", "--confirm"],
            ["send", "--chat-id", "111", "--text", "یک",
             "--operation-id", "op-1", "--confirm"],
            ["send", "--chat-id", "111", "--text", "دو",
             "--operation-id", "op-1", "--confirm"],
            ["send", "--chat-id", "111", "--text", "سه",
             "--operation-id", "bad id!", "--confirm"],
        ])

    def test_started_unknown_not_repeated(self):
        payload = {"chat_id": 111, "text": "نامعلوم", "format": "plain",
                   "buttons": [], "reply_to": None, "thread_id": None,
                   "silent": False, "no_preview": False}
        now = time.time()
        st = base_state(operation_ledger={
            "op-started": {"op": "send",
                           "fingerprint": fingerprint("send", payload),
                           "status": "started", "created": now,
                           "updated": now, "result": {}}})
        calls, _ = self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "نامعلوم",
             "--operation-id", "op-started", "--confirm"],
        ], state=st)
        self.assertEqual(calls, [])

    def test_started_resume_next_part(self):
        text = ("بخش نمونه برای ادامه. " * 400).strip()
        payload = {"chat_id": 111, "text": text, "format": "plain",
                   "buttons": [], "reply_to": None, "thread_id": None,
                   "silent": False, "no_preview": False}
        now = time.time()
        st = base_state(operation_ledger={
            "op-resume": {"op": "send",
                          "fingerprint": fingerprint("send", payload),
                          "status": "started", "created": now,
                          "updated": now,
                          "result": {"message_ids": [999], "parts": 2,
                                     "next_part": 2,
                                     "parse_fallback": False}}})
        calls, _ = self.assert_sequence([
            ["send", "--chat-id", "111", "--text", text,
             "--operation-id", "op-resume", "--confirm"],
        ], state=st)
        # Part 1 (message 999) is not resent; the rest go out.
        self.assertTrue(calls)
        self.assertNotIn("بخش نمونه برای ادامه. " * 10,
                         calls[0]["body"]["text"][:200])

    def test_api_errors(self):
        for code, desc in [
                (403, "Forbidden: bot was blocked by the user"),
                (400, "Bad Request: chat not found"),
                (401, "Unauthorized"),
                (404, "Not Found"),
                (500, "Internal Server Error")]:
            with self.subTest(code=code):
                scenario = {"fail": {"sendMessage": [
                    [code, {"ok": False, "error_code": code,
                            "description": desc}]]}}
                self.assert_sequence([
                    ["send", "--chat-id", "111", "--text", "خطا",
                     "--ack-ids", "10", "--confirm"],
                    # Definite rejection forgets the ledger: the
                    # exact retry is allowed and succeeds.
                    ["send", "--chat-id", "111", "--text", "خطا",
                     "--ack-ids", "10", "--confirm"],
                ], scenario=scenario)

    def test_429_waits_and_retries_once(self):
        scenario = {"fail": {"sendMessage": [
            [429, {"ok": False, "error_code": 429,
                   "description": "Too Many Requests",
                   "parameters": {"retry_after": 1}}]]}}
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "صبر", "--confirm"],
        ], scenario=scenario)

    def test_429_long_wait_is_error(self):
        scenario = {"fail": {"sendMessage": [
            [429, {"ok": False, "error_code": 429,
                   "description": "Too Many Requests",
                   "parameters": {"retry_after": 21}}]]}}
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "صبر زیاد",
             "--confirm"],
        ], scenario=scenario)

    def test_multipart_failure_then_resume(self):
        text = ("بخش نمونه برای خطای وسط راه. " * 400).strip()
        scenario = {"fail": {"sendMessage": [
            [400, {"ok": False, "error_code": 400,
                   "description": "Bad Request: message text is empty"}]]}}
        # First attempt fails on part 1 (nothing sent, ledger
        # forgotten); make part 2 fail instead via a success first:
        # the fake fails the FIRST call, so use a two-step: send a
        # short message to burn the failure, then the long one.
        self.assert_sequence([
            ["send", "--chat-id", "111", "--text", "کوتاه", "--confirm"],
            ["send", "--chat-id", "111", "--text", text,
             "--operation-id", "op-multi", "--confirm"],
        ], scenario=scenario)

    def test_multipart_second_part_failure_resumes(self):
        text = ("بخش نمونه برای خطای بخش دوم. " * 400).strip()
        # Fail only the second sendMessage: burn one success via a
        # results override is not selective, so fail queue is armed
        # after a first short send in a separate scenario run below.
        scenario = {"fail": {"sendMessage": [
            [400, {"ok": False, "error_code": 400,
                   "description": "Bad Request: flood"}]]}}
        home, base, env = self.make_home(base_state())
        fake = FakeBotApi({"delay": {"sendMessage": 0.3}})
        self.fakes.append(fake)
        env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
        # Part 1 succeeds, then arm the failure for part 2 by
        # swapping the fake's fail queue after a delay thread.
        def arm():
            while len(fake.calls) < 1:
                time.sleep(0.01)
            with fake.lock:
                fake.fail["sendMessage"] = [
                    [400, {"ok": False, "error_code": 400,
                           "description": "Bad Request: flood"}]]
        threading.Thread(target=arm, daemon=True).start()
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", text,
            "--operation-id", "op-multi2", "--confirm"])
        self.assertEqual(rc, 1, proc.stderr)
        self.assertEqual(err["failed_part"], 2)
        self.assertEqual(err["sent_message_ids"], [1001])
        self.assertIn("--from-part 2", err["hint"])
        # Exact retry resumes at part 2, never resends part 1.
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", text,
            "--operation-id", "op-multi2", "--confirm"])
        self.assertEqual(rc, 0, proc.stderr)
        self.assertEqual(out["message_ids"][0], 1001)
        sent_texts = [c["body"]["text"] for c in fake.calls
                      if c["method"] == "sendMessage"]
        # p1, p2 (failed), p2 (resumed), then any remaining parts;
        # part 1 is never resent.
        self.assertGreaterEqual(len(sent_texts), 3)
        self.assertEqual(sent_texts[1], sent_texts[2])
        self.assertNotEqual(sent_texts[0], sent_texts[1])


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestFileBot(SendBase):
    def test_file_bot_send_typing_ack_via_gateway(self):
        gw_state = base_state()
        self.assert_sequence([
            ["--bot", "file", "typing", "--chat-id", "111"],
            ["--bot", "file", "send", "--chat-id", "111",
             "--text", "از ربات فایل", "--ack-ids", "10", "--confirm"],
            ["--bot", "file", "ack", "--ids", "11"],
        ], bot="file", py_gateway=True, gateway_state=gw_state)

    def test_file_bot_gateway_unconfigured(self):
        # Rust: isolated + override, but no gateway config seeded.
        home, base, env = self.make_home(base_state(), bot="file")
        fake = FakeBotApi({})
        self.fakes.append(fake)
        env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
        rc, out, err, proc = self.run_rust(env, [
            "--bot", "file", "send", "--chat-id", "111", "--text", "x",
            "--confirm"])
        self.assertEqual(rc, 5)
        self.assertIn("ربات فایل وصل نیست", err["error"])
        self.assertEqual(fake.calls, [])


@unittest.skipUnless(BIN, "core binary not built (CI builds it)")
class TestGuardsAndCrash(SendBase):
    def test_override_refused_outside_isolated_home(self):
        home, base, env = self.make_home(base_state())
        fake = FakeBotApi({})
        self.fakes.append(fake)
        env.pop("TELEGRAM_SKILL_HOME", None)
        env["HOME"] = str(base)  # default home under tmp, not isolated
        live = base / "workspace" / "telegram-state"
        live.mkdir(parents=True)
        (live / "state.json").write_text(
            json.dumps(base_state()), encoding="utf-8")
        env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "x", "--confirm"])
        self.assertEqual(rc, 5)
        self.assertIn("TELEGRAM_CORE_API_BASE", err["error"])
        self.assertEqual(fake.calls, [])

    def test_isolated_without_override_refuses_live(self):
        home, base, env = self.make_home(base_state())
        rc, out, err, proc = self.run_rust(env, [
            "typing", "--chat-id", "111"])
        self.assertEqual(rc, 5)
        self.assertIn("refusing live Telegram access (sendChatAction)",
                      err["error"])
        # ack is local: works isolated with no transport at all.
        rc, out, err, proc = self.run_rust(env, ["ack", "--ids", "10"])
        self.assertEqual(rc, 0, proc.stderr)
        self.assertEqual(out["acked"], 1)

    def test_network_error_keeps_started_ledger(self):
        home, base, env = self.make_home(base_state())
        # Closed loopback port: definite network failure, unknown
        # outcome -> started record kept, retry not repeated.
        env["TELEGRAM_CORE_API_BASE"] = "http://127.0.0.1:9"
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "قطع",
            "--ack-ids", "10", "--confirm"])
        self.assertEqual(rc, 1)
        self.assertTrue(err["error"].startswith("network error:"))
        self.assertNotIn("error_code", err)
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "قطع",
            "--ack-ids", "10", "--confirm"])
        self.assertEqual(rc, 1)
        self.assertIn("already started", err["error"])
        # Nothing was acked: the message stays pending, not lost.
        st = self.read_state(home)
        self.assertIn("10", st["delivered"])

    def test_crash_before_ack_no_duplicate(self):
        home, base, env = self.make_home(base_state())
        fake = FakeBotApi({})
        self.fakes.append(fake)
        env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
        env["CORE_TEST_CRASH_POINT"] = "send-before-ack"
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "کرش",
            "--ack-ids", "10,11", "--confirm"])
        self.assertEqual(rc, 101)
        self.assertEqual(
            len([c for c in fake.calls if c["method"] == "sendMessage"]), 1)
        # Retry: duplicate path, ack runs, no second send.
        env.pop("CORE_TEST_CRASH_POINT")
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "کرش",
            "--ack-ids", "10,11", "--confirm"])
        self.assertEqual(rc, 0, proc.stderr)
        self.assertTrue(out["duplicate"])
        self.assertEqual(out["ack"]["acked"], 2)
        self.assertEqual(
            len([c for c in fake.calls if c["method"] == "sendMessage"]), 1)

    def test_crash_after_ledger_begin_not_repeated(self):
        home, base, env = self.make_home(base_state())
        fake = FakeBotApi({})
        self.fakes.append(fake)
        env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
        env["CORE_TEST_CRASH_POINT"] = "send-after-ledger-begin"
        rc, *_ = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "کرش",
            "--ack-ids", "10", "--confirm"])
        self.assertEqual(rc, 101)
        self.assertEqual(fake.calls, [])
        env.pop("CORE_TEST_CRASH_POINT")
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "کرش",
            "--ack-ids", "10", "--confirm"])
        self.assertEqual(rc, 1)
        self.assertIn("already started", err["error"])
        self.assertEqual(fake.calls, [])

    def test_crash_after_api_part_no_duplicate(self):
        home, base, env = self.make_home(base_state())
        fake = FakeBotApi({})
        self.fakes.append(fake)
        env["TELEGRAM_CORE_API_BASE"] = f"http://127.0.0.1:{fake.port}"
        env["CORE_TEST_CRASH_POINT"] = "send-after-api-part"
        rc, *_ = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "کرش",
            "--ack-ids", "10", "--confirm"])
        self.assertEqual(rc, 101)
        self.assertEqual(
            len([c for c in fake.calls if c["method"] == "sendMessage"]), 1)
        env.pop("CORE_TEST_CRASH_POINT")
        rc, out, err, proc = self.run_rust(env, [
            "send", "--chat-id", "111", "--text", "کرش",
            "--ack-ids", "10", "--confirm"])
        # Unknown outcome: refused, never a duplicate send.
        self.assertEqual(rc, 1)
        self.assertIn("already started", err["error"])
        self.assertEqual(
            len([c for c in fake.calls if c["method"] == "sendMessage"]), 1)

    def test_state_lock_blocks_ack(self):
        import fcntl
        home, base, env = self.make_home(base_state())
        lock_path = home / "state.lock"
        fh = open(lock_path, "a+")
        fcntl.flock(fh, fcntl.LOCK_EX)
        proc = subprocess.Popen(
            [str(BIN), "ack", "--ids", "10"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env=env, cwd=self.tmp)
        time.sleep(0.6)
        self.assertIsNone(proc.poll(), "ack ran despite held state.lock")
        fh.close()
        out, _ = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(json.loads(out)["acked"], 1)


if __name__ == "__main__":
    unittest.main()
