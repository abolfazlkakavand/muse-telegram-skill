"""Stage 5: Rust gateway spool store + chunked upload (shadow).

Behavioural tests run the built Rust binary against an in-process
fake local Bot API and a throwaway spool dir. No live bot is ever
polled, no external network is touched, and the only sends go to
the fake. Meta compatibility is checked against the real Python
gateway code loaded as a module (its upload functions only).
"""
import http.client
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GW_DIR = ROOT / "connectors/telegram/native/gateway"
PY_GW = ROOT / "connectors/telegram/bin/file-gateway.py"
CANDIDATES = [
    GW_DIR / "target/x86_64-unknown-linux-musl/release/file-gateway-shadow",
    GW_DIR / "target/release/file-gateway-shadow",
]
BIN = next((p for p in CANDIDATES if p.exists()), None)
SECRET = "stage5-shadow-secret-0123456789"
OWNER = 111


class _FakeLocalBotApi(BaseHTTPRequestHandler):
    calls = []
    lock = threading.Lock()
    delay_next = False
    delay_event = threading.Event()
    reject_video = False
    next_message_id = 1000

    def log_message(self, *a):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        cls = type(self)
        with cls.lock:
            cls.calls.append({"path": self.path, "body": body,
                              "ctype": self.headers.get("Content-Type")})
            delay = cls.delay_next
            cls.delay_next = False
            cls.next_message_id += 1
            message_id = cls.next_message_id
        if delay:
            cls.delay_event.wait(timeout=20)
        if cls.reject_video and self.path.endswith("/sendVideo"):
            payload = {"ok": False, "description": "bad video"}
        else:
            payload = {"ok": True, "result": {"message_id": message_id}}
        data = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Gateway:
    def __init__(self, spool, local_port):
        self.spool = Path(spool)
        self.local_port = local_port
        self.port = None
        self.proc = None

    def start(self):
        self.port = _free_port()
        env = dict(os.environ, BOT_TOKEN="stage5-fake-token",
                   GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                   GATEWAY_PORT=str(self.port),
                   FETCH_SPOOL_DIR=str(self.spool),
                   LOCAL_BOT_API="http://127.0.0.1:%d" % self.local_port)
        self.proc = subprocess.Popen([str(BIN)], env=env,
                                     stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL)
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                status, _ = self.request("GET", "/health", auth=False)
                if status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.05)
        raise RuntimeError("shadow gateway did not come up")

    def stop(self, kill=False):
        if self.proc is None:
            return
        if kill:
            self.proc.kill()  # SIGKILL: crash, no cleanup
        else:
            self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)
        self.proc = None

    def request(self, method, path, body=None, auth=True, headers=None,
                raw=None, timeout=30):
        conn = http.client.HTTPConnection("127.0.0.1", self.port,
                                          timeout=timeout)
        hdrs = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        if auth is True:
            hdrs["Authorization"] = "Bearer " + SECRET
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        try:
            parsed = json.loads(payload)
        except ValueError:
            parsed = None
        return resp.status, parsed

    def init(self, uid, total, **kw):
        body = {"chat_id": OWNER, "upload_id": uid, "total": total,
                "filename": kw.pop("filename", "file.bin"),
                "ctype": kw.pop("ctype", "application/octet-stream"),
                "caption": kw.pop("caption", "")}
        body.update(kw)
        return self.request("POST", "/upload-init", body=body)

    def chunk(self, uid, offset, data):
        return self.request(
            "POST", "/upload-chunk", raw=data,
            headers={"X-Upload-Id": uid, "X-Offset": str(offset),
                     "Content-Type": "application/octet-stream"})

    def status(self, uid):
        return self.request("GET", "/upload-status/" + uid)

    def send(self, uid, chat_id=OWNER):
        return self.request("POST", "/upload-send",
                            body={"chat_id": chat_id, "upload_id": uid})

    def cancel(self, op_id, want=True):
        return self.request("POST", "/fetch-cancel",
                            body={"operation_id": op_id,
                                  "cancel_requested": want})

    def upload_complete(self, uid, data, **kw):
        status, body = self.init(uid, len(data), **kw)
        assert status == 200, body
        status, body = self.chunk(uid, 0, data)
        assert status == 200, body
        return body


@unittest.skipUnless(BIN, "shadow gateway binary not built (CI builds it)")
class TestStage5SpoolUpload(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.local = ThreadingHTTPServer(("127.0.0.1", 0),
                                        _FakeLocalBotApi)
        threading.Thread(target=cls.local.serve_forever,
                         daemon=True).start()
        cls.local_port = cls.local.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.local.shutdown()

    def setUp(self):
        _FakeLocalBotApi.calls = []
        _FakeLocalBotApi.delay_next = False
        _FakeLocalBotApi.delay_event.set()
        _FakeLocalBotApi.reject_video = False
        self.spool = Path(tempfile.mkdtemp(prefix="stage5-spool-"))
        self.gw = _Gateway(self.spool, self.local_port)
        self.gw.start()

    def tearDown(self):
        self.gw.stop()
        _FakeLocalBotApi.delay_event.set()
        shutil.rmtree(self.spool, ignore_errors=True)

    def meta(self, uid):
        path = self.spool / "uploads" / (uid + ".json")
        return json.loads(path.read_text(encoding="utf-8"))

    # -- health: chunked upload + fetch both implemented --------------
    def test_health_chunked_true_fetch_true(self):
        status, body = self.gw.request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        self.assertTrue(body["chunked_upload"])
        # Stage 6 implemented fetch; health honestly reports true.
        self.assertTrue(body["fetch_send"])
        self.assertTrue(body["shadow"])
        self.assertEqual(body["spool_retention_seconds"], 600)
        for path in ("/fetch-send", "/fetch-probe"):
            status, _ = self.gw.request("POST", path, body={})
            self.assertEqual(status, 403, path)  # owner check first
        status, _ = self.gw.request("GET", "/file/abc123")
        self.assertEqual(status, 404)  # getFile finds nothing
        # Only the getFile lookup reached the fake; nothing was sent.
        self.assertEqual([c for c in _FakeLocalBotApi.calls
                          if b"send" in c["path"].encode()], [])

    # -- happy path + exactly-once send ------------------------------
    def test_init_chunk_status_send_exactly_once(self):
        data = b"hello spool " * 100
        status, body = self.gw.init("up1", len(data), filename="a.txt",
                                    ctype="text/plain", caption="سلام")
        self.assertEqual((status, body["offset"], body["resumed"]),
                         (200, 0, False))
        status, body = self.gw.chunk("up1", 0, data[:500])
        self.assertEqual((status, body["offset"]), (200, 500))
        status, body = self.gw.status("up1")
        self.assertEqual((status, body["offset"], body["state"]),
                         (200, 500, "uploading"))
        status, body = self.gw.chunk("up1", 500, data[500:])
        self.assertEqual((status, body["offset"]), (200, len(data)))
        status, body = self.gw.status("up1")
        self.assertEqual(body["state"], "complete")

        status, body = self.gw.send("up1")
        self.assertEqual(status, 200)
        self.assertEqual(body["bytes"], len(data))
        self.assertEqual(body["sent_as"], "document")
        message_id = body["message_id"]
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)
        sent = _FakeLocalBotApi.calls[0]
        self.assertTrue(sent["path"].endswith("/sendDocument"))
        self.assertIn(data, sent["body"])
        self.assertIn("سلام".encode(), sent["body"])
        self.assertIn(b'name="chat_id"\r\n\r\n111\r\n', sent["body"])
        self.assertIn(b'filename="a.txt"', sent["body"])

        # Repeat send: same message_id, duplicate flag, no 2nd call.
        status, body = self.gw.send("up1")
        self.assertEqual(status, 200)
        self.assertTrue(body["duplicate"])
        self.assertEqual(body["message_id"], message_id)
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)

        # Meta on disk is the Python format, ledger says sent.
        meta = self.meta("up1")
        self.assertEqual(meta["state"], "sent")
        self.assertEqual(meta["message_id"], message_id)
        self.assertEqual(meta["chat_id"], str(OWNER))
        self.assertIsInstance(meta["total"], int)
        self.assertIsInstance(meta["created_at"], float)
        self.assertGreater(meta["expires_at"], time.time())
        self.assertLessEqual(meta["expires_at"], time.time() + 601)

        # Re-init of a sent upload reports it; chunking it is refused.
        status, body = self.gw.init("up1", len(data))
        self.assertEqual((status, body["state"], body["message_id"]),
                         (200, "sent", message_id))
        status, _ = self.gw.chunk("up1", 0, b"x")
        self.assertEqual(status, 404)

    # -- validation + invalid resume ---------------------------------
    def test_validation_and_invalid_resume(self):
        gw = self.gw
        status, _ = gw.init("bad id!", 10)
        self.assertEqual(status, 400)
        status, _ = gw.init("ok1", 0)
        self.assertEqual(status, 413)
        status, _ = gw.init("ok1", 2000 * 1000 * 1000 + 1)
        self.assertEqual(status, 413)
        status, _ = gw.init("ok1", 10, method="sendPhoto")
        self.assertEqual(status, 400)
        status, _ = gw.request("POST", "/upload-init", body={
            "chat_id": 999, "upload_id": "ok1", "total": 10})
        self.assertEqual(status, 403)
        status, _ = gw.status("nope")
        self.assertEqual(status, 404)
        status, _ = gw.chunk("nope", 0, b"1234")
        self.assertEqual(status, 404)
        status, _ = gw.send("nope")
        self.assertEqual(status, 404)
        # Deeply nested JSON is a clean 400, never a crash.
        status, _ = gw.request("POST", "/upload-init",
                               raw=b"[" * 60000,
                               headers={"Content-Type":
                                        "application/json"})
        self.assertEqual(status, 400)
        status, _ = gw.request("GET", "/health", auth=False)
        self.assertEqual(status, 200)

        status, _ = gw.init("ok1", 10)
        self.assertEqual(status, 200)
        status, body = gw.chunk("ok1", 5, b"12345")  # gap
        self.assertEqual(status, 409)
        self.assertIn("server has 0", body["description"])
        status, _ = gw.chunk("ok1", 0, b"12345678901")  # over total
        self.assertEqual(status, 413)
        status, _ = gw.send("ok1")  # incomplete
        self.assertEqual(status, 409)
        status, _ = gw.send("ok1", chat_id=999)
        self.assertEqual(status, 403)
        self.assertEqual(_FakeLocalBotApi.calls, [])

        # Resume: re-init same total reports the stored offset.
        status, _ = gw.chunk("ok1", 0, b"1234")
        self.assertEqual(status, 200)
        status, body = gw.init("ok1", 10)
        self.assertEqual((body["offset"], body["resumed"]), (4, True))
        # Re-init with a different total starts over (Python rule).
        status, body = gw.init("ok1", 4)
        self.assertEqual((body["offset"], body["resumed"]), (0, False))
        status, _ = gw.chunk("ok1", 0, b"abcd")
        self.assertEqual(status, 200)
        status, _ = gw.send("ok1")
        self.assertEqual(status, 200)
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)

    # -- duplicate chunks --------------------------------------------
    def test_duplicate_chunk_same_and_different_content(self):
        gw = self.gw
        gw.init("dup", 12)
        status, body = gw.chunk("dup", 0, b"abcdef")
        self.assertEqual((status, body["offset"]), (200, 6))
        # Same bytes at the same offset: acked as duplicate.
        status, body = gw.chunk("dup", 0, b"abcdef")
        self.assertEqual(status, 200)
        self.assertTrue(body["duplicate_chunk"])
        self.assertEqual(body["offset"], 6)
        # Different bytes at an old offset: corruption, rejected.
        status, body = gw.chunk("dup", 0, b"ABCDEF")
        self.assertEqual(status, 409)
        self.assertIn("mismatch", body["description"])
        # Overlap running past the stored end: also rejected.
        status, _ = gw.chunk("dup", 4, b"efghij")
        self.assertEqual(status, 409)
        # Stored content untouched; the real tail still completes it.
        status, _ = gw.chunk("dup", 6, b"ghijkl")
        self.assertEqual(status, 200)
        status, _ = gw.send("dup")
        self.assertEqual(status, 200)
        self.assertIn(b"abcdefghijkl", _FakeLocalBotApi.calls[0]["body"])

    # -- cancel --------------------------------------------------------
    def test_cancel_before_send_then_uncancel(self):
        gw = self.gw
        gw.upload_complete("cx", b"cancel me please")
        status, body = gw.cancel("upload:cx")
        self.assertEqual((status, body["cancel_requested"]), (200, True))
        status, _ = gw.send("cx")
        self.assertEqual(status, 499)
        self.assertEqual(_FakeLocalBotApi.calls, [])
        self.assertEqual(self.meta("cx")["state"], "cancelled")
        status, body = gw.request("GET", "/fetch-progress/upload:cx")
        self.assertEqual((status, body["phase"]), (200, "cancelled"))
        # Uncancel and the same spool sends without re-upload.
        gw.cancel("upload:cx", want=False)
        status, _ = gw.send("cx")
        self.assertEqual(status, 200)
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)

    def test_cancel_while_queued_behind_large_send(self):
        gw = self.gw
        gw.upload_complete("first", b"A" * 1000)
        gw.upload_complete("second", b"B" * 1000)
        _FakeLocalBotApi.delay_event.clear()
        _FakeLocalBotApi.delay_next = True
        results = {}
        t1 = threading.Thread(
            target=lambda: results.__setitem__("first", gw.send("first")))
        t1.start()
        deadline = time.time() + 10
        while not _FakeLocalBotApi.calls and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)
        t2 = threading.Thread(
            target=lambda: results.__setitem__("second", gw.send("second")))
        t2.start()
        # Wait until the second send is really queued, then cancel it.
        phase = None
        deadline = time.time() + 10
        while time.time() < deadline:
            status, body = gw.request("GET",
                                      "/fetch-progress/upload:second")
            if status == 200:
                phase = body["phase"]
                if phase == "queued":
                    break
            time.sleep(0.05)
        self.assertEqual(phase, "queued")
        gw.cancel("upload:second")
        t2.join(timeout=10)
        self.assertFalse(t2.is_alive())
        self.assertEqual(results["second"][0], 499)
        self.assertEqual(self.meta("second")["state"], "cancelled")
        _FakeLocalBotApi.delay_event.set()
        t1.join(timeout=10)
        self.assertEqual(results["first"][0], 200)
        # Only the first file was ever sent.
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)
        gw.cancel("upload:second", want=False)
        status, _ = gw.send("second")
        self.assertEqual(status, 200)
        self.assertEqual(len(_FakeLocalBotApi.calls), 2)

    # -- concurrency: per-upload lock ----------------------------------
    def test_concurrent_chunk_and_send_dedupe(self):
        gw = self.gw
        data = b"concurrent-data" * 10
        gw.init("race", len(data))
        results = []
        threads = [threading.Thread(
            target=lambda: results.append(gw.chunk("race", 0, data)))
            for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertEqual([r[0] for r in results], [200, 200])
        self.assertEqual(gw.status("race")[1]["offset"], len(data))

        sends = []
        threads = [threading.Thread(
            target=lambda: sends.append(gw.send("race")))
            for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertEqual([s[0] for s in sends], [200, 200])
        self.assertEqual(sends[0][1]["message_id"],
                         sends[1][1]["message_id"])
        self.assertEqual(
            sum(1 for s in sends if s[1].get("duplicate")), 1)
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)

    # -- crash recovery --------------------------------------------------
    def test_crash_kill9_mid_upload_resume_and_orphans(self):
        gw = self.gw
        data = b"crash-resume-" * 50
        gw.init("crash", len(data))
        status, _ = gw.chunk("crash", 0, data[:200])
        self.assertEqual(status, 200)
        gw.stop(kill=True)

        # Orphans left by the crash: old ones pruned on startup,
        # young ones kept, corrupt meta treated as orphan.
        old = time.time() - 700
        uploads = self.spool / "uploads"
        (uploads / "stale.tmp").write_bytes(b"x")
        os.utime(uploads / "stale.tmp", (old, old))
        (uploads / "young.tmp").write_bytes(b"x")
        (uploads / "bad.json").write_text("{not json")
        (uploads / "bad.bin").write_bytes(b"junk")
        os.utime(uploads / "bad.json", (old, old))
        os.utime(uploads / "bad.bin", (old, old))

        gw.start()
        self.assertFalse((uploads / "stale.tmp").exists())
        self.assertTrue((uploads / "young.tmp").exists())
        self.assertFalse((uploads / "bad.json").exists())
        self.assertFalse((uploads / "bad.bin").exists())
        # The partial upload survived the kill and resumes.
        status, body = gw.status("crash")
        self.assertEqual((status, body["offset"]), (200, 200))
        status, body = gw.init("crash", len(data))
        self.assertEqual((body["offset"], body["resumed"]), (200, True))
        status, _ = gw.chunk("crash", 200, data[200:])
        self.assertEqual(status, 200)
        status, _ = gw.send("crash")
        self.assertEqual(status, 200)
        self.assertEqual(len(_FakeLocalBotApi.calls), 1)
        self.assertIn(data, _FakeLocalBotApi.calls[0]["body"])

    # -- retention + cap prune protecting active -------------------------
    def _plant_upload(self, uid, state, size, expires, finished_at):
        uploads = self.spool / "uploads"
        uploads.mkdir(exist_ok=True)
        with open(uploads / (uid + ".bin"), "wb") as fh:
            fh.truncate(size)  # sparse: cap math without real IO
        meta = {"upload_id": uid, "chat_id": str(OWNER), "total": size,
                "filename": uid + ".bin",
                "ctype": "application/octet-stream", "caption": "",
                "method": "sendDocument", "state": state,
                "created_at": finished_at, "finished_at": finished_at,
                "expires_at": expires, "message_id": None,
                "sent_as": None}
        (uploads / (uid + ".json")).write_text(json.dumps(meta))

    def _plant_fetch(self, op, state, size, expires, finished_at):
        with open(self.spool / (op + ".bin"), "wb") as fh:
            fh.truncate(size)
        meta = {"operation_id": op, "chat_id": str(OWNER),
                "url_sha256": "x", "state": state,
                "created_at": finished_at, "finished_at": finished_at,
                "expires_at": expires, "bytes": size, "total": size,
                "filename": op + ".bin", "ctype": "application/octet-stream",
                "caption": "", "message_id": 7}
        (self.spool / (op + ".json")).write_text(json.dumps(meta))

    def test_retention_and_cap_prune_protect_active(self):
        now = time.time()
        past, future = now - 10, now + 600
        gb = 1000 * 1000 * 1000
        # Retention: expired finished/uploading deleted...
        self._plant_fetch("fetch-expired", "sent", 100, past, now - 700)
        self._plant_upload("up-complete-expired", "complete", 100,
                           past, now - 700)
        self._plant_upload("up-uploading-expired", "uploading", 100,
                           past, now - 700)
        # ...but a sending upload and unexpired entries survive.
        self._plant_upload("up-sending", "sending", 100, past, now)
        self._plant_fetch("fetch-kept", "sent", 100, future, now)
        # Cap: 6 GB active uploading + 3+3 GB finished = over 10 GB.
        self._plant_upload("up-active", "uploading", 6 * gb, future, now)
        self._plant_upload("up-old-finished", "sent", 3 * gb, future, 100)
        self._plant_upload("up-new-finished", "sent", 3 * gb, future, 200)

        # Any upload-init runs the opportunistic prune.
        status, _ = self.gw.init("trigger", 4)
        self.assertEqual(status, 200)

        uploads = self.spool / "uploads"
        self.assertFalse((self.spool / "fetch-expired.bin").exists())
        self.assertFalse((uploads / "up-complete-expired.bin").exists())
        self.assertFalse((uploads / "up-uploading-expired.bin").exists())
        self.assertTrue((uploads / "up-sending.bin").exists())
        self.assertTrue((self.spool / "fetch-kept.bin").exists())
        # Cap pruned only the oldest finished; active + newer kept.
        self.assertFalse((uploads / "up-old-finished.bin").exists())
        self.assertFalse((uploads / "up-old-finished.json").exists())
        self.assertTrue((uploads / "up-active.bin").exists())
        self.assertEqual((uploads / "up-active.bin").stat().st_size,
                         6 * gb)
        self.assertTrue((uploads / "up-new-finished.bin").exists())

    # -- meta compatibility with the Python gateway ----------------------
    def _python_gateway(self, script, stdin=b""):
        env = dict(os.environ, BOT_TOKEN="stage5-fake-token",
                   GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                   FETCH_SPOOL_DIR=str(self.spool))
        proc = subprocess.run(
            [sys.executable, "-c", script], input=stdin, env=env,
            capture_output=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        return json.loads(proc.stdout.decode().strip().splitlines()[-1])

    _PY_LOAD = (
        "import importlib.util, json, sys\n"
        "spec = importlib.util.spec_from_file_location('gw', %r)\n"
        "gw = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(gw)\n" % str(PY_GW))

    def test_python_meta_read_by_rust_and_vice_versa(self):
        data = b"meta-compat-" * 40
        half = len(data) // 2
        # Python creates + partially uploads; Rust resumes + sends.
        out = self._python_gateway(
            self._PY_LOAD +
            "print(json.dumps(gw._upload_init({"
            "'chat_id': %d, 'upload_id': 'pyup', 'total': %d,"
            "'filename': 'py.bin', 'ctype': 'application/octet-stream',"
            "'caption': 'from python', 'method': 'sendDocument'})))\n"
            "print(json.dumps(gw._upload_chunk('pyup', 0,"
            " bytes.fromhex(sys.stdin.read()))))\n" % (OWNER, len(data)),
            stdin=data[:half].hex().encode())
        self.assertEqual(out["offset"], half)
        status, body = self.gw.status("pyup")
        self.assertEqual((status, body["offset"]), (200, half))
        status, body = self.gw.init("pyup", len(data))
        self.assertEqual((body["offset"], body["resumed"]), (half, True))
        status, _ = self.gw.chunk("pyup", half, data[half:])
        self.assertEqual(status, 200)
        status, body = self.gw.send("pyup")
        self.assertEqual(status, 200)
        self.assertIn(data, _FakeLocalBotApi.calls[-1]["body"])
        # Python reads the Rust-updated ledger back.
        out = self._python_gateway(
            self._PY_LOAD +
            "print(json.dumps(gw._upload_status('pyup')))\n")
        self.assertEqual(out["state"], "sent")
        self.assertEqual(out["message_id"], body["message_id"])
        self.assertEqual(out["offset"], len(data))

        # Rust creates + partially uploads; Python finishes the
        # chunk; Rust sends exactly once.
        status, _ = self.gw.init("rustup", len(data), filename="rs.bin")
        self.assertEqual(status, 200)
        status, _ = self.gw.chunk("rustup", 0, data[:half])
        self.assertEqual(status, 200)
        out = self._python_gateway(
            self._PY_LOAD +
            "print(json.dumps(gw._upload_status('rustup')))\n"
            "print(json.dumps(gw._upload_chunk('rustup', %d,"
            " bytes.fromhex(sys.stdin.read()))))\n" % half,
            stdin=data[half:].hex().encode())
        self.assertEqual(out["offset"], len(data))
        calls_before = len(_FakeLocalBotApi.calls)
        status, _ = self.gw.send("rustup")
        self.assertEqual(status, 200)
        self.assertEqual(len(_FakeLocalBotApi.calls), calls_before + 1)
        self.assertIn(data, _FakeLocalBotApi.calls[-1]["body"])

    # -- differential: same inputs, Python vs Rust outcomes -------------
    def test_differential_python_vs_rust(self):
        spec = importlib.util.spec_from_file_location("py_gw_stage5",
                                                      PY_GW)
        py = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(py)
        py_spool = Path(tempfile.mkdtemp(prefix="stage5-py-spool-"))
        self.addCleanup(shutil.rmtree, py_spool, ignore_errors=True)
        py.SPOOL_DIR = str(py_spool)
        py.OWNER_CHAT_ID = str(OWNER)
        py.TOKEN = "stage5-fake-token"
        py.LOCAL = "http://127.0.0.1:%d" % self.local_port

        def py_call(fn, *args):
            try:
                return 200, fn(*args)
            except py.FetchError as exc:
                return exc.code, {"description": exc.description}

        data = b"differential-data"
        init_body = {"chat_id": OWNER, "upload_id": "diff",
                     "total": len(data), "filename": "d.bin",
                     "ctype": "application/octet-stream", "caption": "",
                     "method": "sendDocument"}
        steps = [
            ("init-wrong-owner",
             lambda: py_call(py._upload_init,
                             dict(init_body, chat_id=999)),
             lambda: self.gw.request(
                 "POST", "/upload-init",
                 body=dict(init_body, chat_id=999))),
            ("init-bad-id",
             lambda: py_call(py._upload_init,
                             dict(init_body, upload_id="bad id!")),
             lambda: self.gw.request(
                 "POST", "/upload-init",
                 body=dict(init_body, upload_id="bad id!"))),
            ("init",
             lambda: py_call(py._upload_init, dict(init_body)),
             lambda: self.gw.request("POST", "/upload-init",
                                     body=dict(init_body))),
            ("chunk-gap",
             lambda: py_call(py._upload_chunk, "diff", 4, data[:4]),
             lambda: self.gw.chunk("diff", 4, data[:4])),
            ("chunk",
             lambda: py_call(py._upload_chunk, "diff", 0, data[:8]),
             lambda: self.gw.chunk("diff", 0, data[:8])),
            ("chunk-dup-same",
             lambda: py_call(py._upload_chunk, "diff", 0, data[:8]),
             lambda: self.gw.chunk("diff", 0, data[:8])),
            ("chunk-dup-different",
             lambda: py_call(py._upload_chunk, "diff", 0, b"XXXXXXXX"),
             lambda: self.gw.chunk("diff", 0, b"XXXXXXXX")),
            ("status",
             lambda: py_call(py._upload_status, "diff"),
             lambda: self.gw.status("diff")),
            ("send-incomplete",
             lambda: py_call(py._upload_send,
                             {"chat_id": OWNER, "upload_id": "diff"}),
             lambda: self.gw.send("diff")),
            ("chunk-tail",
             lambda: py_call(py._upload_chunk, "diff", 8, data[8:]),
             lambda: self.gw.chunk("diff", 8, data[8:])),
            ("send",
             lambda: py_call(py._upload_send,
                             {"chat_id": OWNER, "upload_id": "diff"}),
             lambda: self.gw.send("diff")),
            ("send-duplicate",
             lambda: py_call(py._upload_send,
                             {"chat_id": OWNER, "upload_id": "diff"}),
             lambda: self.gw.send("diff")),
        ]
        keys = ("offset", "total", "state", "resumed",
                "duplicate_chunk", "duplicate", "bytes", "sent_as")
        for name, py_fn, rs_fn in steps:
            py_status, py_body = py_fn()
            rs_status, rs_body = rs_fn()
            self.assertEqual(py_status, rs_status, name)
            for key in keys:
                if key in py_body or key in rs_body:
                    self.assertEqual(py_body.get(key), rs_body.get(key),
                                     "%s:%s" % (name, key))
        # One real send per implementation, duplicates sent nothing.
        self.assertEqual(len(_FakeLocalBotApi.calls), 2)


    # -- video fallback --------------------------------------------------
    def test_video_rejection_falls_back_to_document(self):
        _FakeLocalBotApi.reject_video = True
        self.gw.upload_complete("vid", b"not-really-a-video",
                                filename="clip.mp4", ctype="video/mp4",
                                method="sendVideo")
        status, body = self.gw.send("vid")
        self.assertEqual(status, 200)
        self.assertEqual(body["sent_as"], "document")
        self.assertIn("telegram error", body["video_fallback_reason"])
        paths = [c["path"] for c in _FakeLocalBotApi.calls]
        self.assertTrue(paths[0].endswith("/sendVideo"))
        self.assertTrue(paths[1].endswith("/sendDocument"))
        status, body = self.gw.send("vid")
        self.assertTrue(body["duplicate"])
        self.assertEqual(len(_FakeLocalBotApi.calls), 2)

    # -- streaming / memory ------------------------------------------------
    def test_large_upload_streams_bounded_memory(self):
        chunk = bytes(range(256)) * (16 * 1024 * 1024 // 256)
        total = len(chunk) * 2
        status, _ = self.gw.init("big", total, filename="big.bin")
        self.assertEqual(status, 200)
        # A chunk over the 16 MiB cap is refused from the header.
        conn = http.client.HTTPConnection("127.0.0.1", self.gw.port,
                                          timeout=10)
        conn.putrequest("POST", "/upload-chunk")
        conn.putheader("Authorization", "Bearer " + SECRET)
        conn.putheader("X-Upload-Id", "big")
        conn.putheader("X-Offset", "0")
        conn.putheader("Content-Length", str(16 * 1024 * 1024 + 1))
        conn.endheaders()
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 413)

        status, body = self.gw.chunk("big", 0, chunk)
        self.assertEqual((status, body["offset"]), (200, len(chunk)))
        status, body = self.gw.chunk("big", len(chunk), chunk)
        self.assertEqual((status, body["offset"]), (200, total))
        status, body = self.gw.send("big")
        self.assertEqual((status, body["bytes"]), (200, total))
        self.assertIn(chunk + chunk, _FakeLocalBotApi.calls[-1]["body"])
        # Peak RSS of the gateway stays bounded far below the file
        # size: chunk write and send both stream in fixed blocks.
        status_path = Path("/proc/%d/status" % self.gw.proc.pid)
        if status_path.exists():
            hwm = [line for line in status_path.read_text().splitlines()
                   if line.startswith("VmHWM:")][0]
            peak_kb = int(hwm.split()[1])
            self.assertLess(peak_kb, 96 * 1024,
                            "gateway peak RSS %d KiB" % peak_kb)


if __name__ == "__main__":
    unittest.main()
