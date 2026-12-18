"""Stage 6: Rust gateway fetch/split/cancel + server swap script.

Everything is fake and local: a TLS origin on loopback (test hooks
resolve fake hostnames to it, refused on the live port), a fake
local Bot API, throwaway spool dirs, and a sandbox root with PATH
stubs for the swap script. No live server/bot is touched, nothing
is polled, and the only sends go to the fake Bot API.
"""
import hashlib
import http.client
import json
import os
import shutil
import signal
import socket
import socketserver
import ssl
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
HOOKS = ROOT / "connectors/telegram/hooks"
PY_GW = ROOT / "connectors/telegram/bin/file-gateway.py"
CANDIDATES = [
    GW_DIR / "target/x86_64-unknown-linux-musl/release/file-gateway-shadow",
    GW_DIR / "target/release/file-gateway-shadow",
]
BIN = next((p for p in CANDIDATES if p.exists()), None)
SECRET = "stage6-test-secret-0123456789"
OWNER = 111


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ------------------------------------------------------------------
# Fake local Bot API with definite-reject / drop / delay behaviours.
# ------------------------------------------------------------------
class _FakeBotApi(BaseHTTPRequestHandler):
    calls = []            # completed request bodies
    lock = threading.Lock()
    next_message_id = 2000
    reject_video = False
    fail_document_calls = set()   # 1-based sendDocument call numbers
    drop_document_calls = set()   # read body, close with no answer
    delay_document_calls = set()  # wait on delay_event before answering
    delay_event = threading.Event()
    getfile_path = None
    document_calls = 0

    def log_message(self, *a):
        pass

    @classmethod
    def reset(cls):
        with cls.lock:
            cls.calls = []
            cls.reject_video = False
            cls.fail_document_calls = set()
            cls.drop_document_calls = set()
            cls.delay_document_calls = set()
            cls.getfile_path = None
            cls.document_calls = 0
        cls.delay_event.set()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        cls = type(self)
        with cls.lock:
            cls.calls.append({"path": self.path, "body": body,
                              "complete": len(body) == length})
            cls.next_message_id += 1
            message_id = cls.next_message_id
            doc_no = None
            if self.path.endswith("/sendDocument"):
                cls.document_calls += 1
                doc_no = cls.document_calls
        if self.path.endswith("/getFile"):
            payload = {"ok": True, "result": {
                "file_path": cls.getfile_path or ""}}
        elif doc_no in cls.drop_document_calls:
            self.connection.close()
            return
        elif doc_no in cls.fail_document_calls:
            payload = {"ok": False, "description": "definite reject"}
        elif cls.reject_video and self.path.endswith("/sendVideo"):
            payload = {"ok": False, "description": "bad video"}
        else:
            payload = {"ok": True, "result": {"message_id": message_id}}
        if doc_no in cls.delay_document_calls:
            cls.delay_event.wait(timeout=20)
        data = json.dumps(payload).encode()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    @classmethod
    def documents(cls):
        return [c for c in cls.calls if c["path"].endswith("/sendDocument")]

    @classmethod
    def complete_documents(cls):
        return [c for c in cls.documents() if c["complete"]]


# ------------------------------------------------------------------
# Fake TLS origin. Routes are callables(handler, headers) that write
# a raw HTTP response; every request is recorded.
# ------------------------------------------------------------------
class _OriginHandler(socketserver.StreamRequestHandler):
    routes = {}
    requests = []
    lock = threading.Lock()

    def handle(self):
        try:
            line = self.rfile.readline(8192).decode("latin1").strip()
            headers = {}
            while True:
                h = self.rfile.readline(8192).decode("latin1")
                if h in ("\r\n", "\n", ""):
                    break
                if ":" in h:
                    k, v = h.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            parts = line.split(" ")
            path = parts[1] if len(parts) > 1 else "/"
            with type(self).lock:
                type(self).requests.append(
                    {"path": path, "headers": headers})
            route = type(self).routes.get(path.split("?")[0])
            if route is None:
                self.wfile.write(b"HTTP/1.1 404 Not Found\r\n"
                                 b"Content-Length: 0\r\n\r\n")
                return
            route(self, headers)
        except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
            pass


def _respond(handler, status=200, body=b"", ctype="application/octet-stream",
             extra=None, chunked=False, drip=0.0, truncate=None):
    lines = [f"HTTP/1.1 {status} X",
             f"Content-Type: {ctype}",
             "Connection: close"]
    if chunked:
        lines.append("Transfer-Encoding: chunked")
    else:
        lines.append(f"Content-Length: {len(body)}")
    for k, v in (extra or {}).items():
        lines.append(f"{k}: {v}")
    handler.wfile.write(("\r\n".join(lines) + "\r\n\r\n").encode())
    data = body if truncate is None else body[:truncate]
    if chunked:
        for i in range(0, len(data), 100):
            piece = data[i:i + 100]
            handler.wfile.write(b"%x\r\n%s\r\n" % (len(piece), piece))
            if drip:
                time.sleep(drip)
        handler.wfile.write(b"0\r\n\r\n")
    elif drip:
        for i in range(0, len(data), 100):
            handler.wfile.write(data[i:i + 100])
            handler.wfile.flush()
            time.sleep(drip)
    else:
        handler.wfile.write(data)
    handler.wfile.flush()


def _redirect(location):
    def route(handler, headers):
        _respond(handler, 302, b"", extra={"Location": location})
    return route


class _Gateway:
    def __init__(self, spool, local_port, origin_port, ca_file,
                 limits=None, extra_resolve="", hooks=True,
                 data_dir=None):
        self.spool = Path(spool)
        self.local_port = local_port
        self.origin_port = origin_port
        self.ca_file = ca_file
        self.limits = limits
        self.extra_resolve = extra_resolve
        self.hooks = hooks
        self.data_dir = data_dir
        self.port = None
        self.proc = None

    def start(self):
        self.port = _free_port()
        env = dict(os.environ, BOT_TOKEN="123456:fake-token",
                   GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                   GATEWAY_PORT=str(self.port),
                   FETCH_SPOOL_DIR=str(self.spool),
                   LOCAL_BOT_API="http://127.0.0.1:%d" % self.local_port)
        if self.data_dir:
            env["BOT_API_DATA_DIR"] = str(self.data_dir)
        if self.hooks:
            resolve = ",".join(
                f"{h}=127.0.0.1:{self.origin_port}"
                for h in ("origin.test", "other.test", "redir.test"))
            if self.extra_resolve:
                resolve += "," + self.extra_resolve
            env.update(FETCH_TEST_RESOLVE=resolve,
                       FETCH_TEST_ALLOW_PRIVATE="1",
                       FETCH_TEST_CA_FILE=str(self.ca_file))
            if self.limits:
                env["FETCH_TEST_LIMITS"] = self.limits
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
        raise RuntimeError("gateway did not come up")

    def stop(self):
        if self.proc is None:
            return
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)
        self.proc = None

    def request(self, method, path, body=None, auth=True, timeout=30):
        conn = http.client.HTTPConnection("127.0.0.1", self.port,
                                          timeout=timeout)
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if auth:
            headers["Authorization"] = "Bearer " + SECRET
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        try:
            parsed = json.loads(payload)
        except ValueError:
            parsed = payload
        return resp.status, parsed

    def fetch(self, url, op, **kw):
        body = {"chat_id": OWNER, "url": url, "operation_id": op}
        body.update(kw)
        return self.request("POST", "/fetch-send", body=body)

    def cancel(self, op):
        return self.request("POST", "/fetch-cancel",
                            body={"operation_id": op})

    def progress(self, op):
        return self.request("GET", f"/fetch-progress/{op}")

    def meta(self, op):
        return json.loads((self.spool / (op + ".json")).read_text())


@unittest.skipUnless(BIN, "gateway binary not built (CI builds it)")
@unittest.skipUnless(shutil.which("openssl"), "openssl CLI needed")
class Stage6Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="stage6-"))
        # CA + origin certificate (SANs for the fake hostnames).
        def sh(*args):
            subprocess.run(args, check=True, capture_output=True,
                           cwd=cls.tmp)
        sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
           "-keyout", "ca.key", "-out", "ca.crt", "-days", "2",
           "-subj", "/CN=stage6-test-ca")
        sh("openssl", "req", "-newkey", "rsa:2048", "-nodes",
           "-keyout", "origin.key", "-out", "origin.csr",
           "-subj", "/CN=origin.test")
        (cls.tmp / "san.cnf").write_text(
            "subjectAltName=DNS:origin.test,DNS:other.test,"
            "DNS:redir.test\n")
        sh("openssl", "x509", "-req", "-in", "origin.csr",
           "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial",
           "-out", "origin.crt", "-days", "2",
           "-extfile", "san.cnf")
        cls.ca_file = cls.tmp / "ca.crt"
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cls.tmp / "origin.crt",
                            cls.tmp / "origin.key")
        cls.origin = socketserver.ThreadingTCPServer(
            ("127.0.0.1", 0), _OriginHandler)
        cls.origin.daemon_threads = True
        cls.origin.socket = ctx.wrap_socket(cls.origin.socket,
                                            server_side=True)
        cls.origin_port = cls.origin.server_address[1]
        threading.Thread(target=cls.origin.serve_forever,
                         daemon=True).start()
        cls.local = ThreadingHTTPServer(("127.0.0.1", 0), _FakeBotApi)
        cls.local_port = cls.local.server_address[1]
        threading.Thread(target=cls.local.serve_forever,
                         daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.origin.shutdown()
        cls.local.shutdown()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        _FakeBotApi.reset()
        _OriginHandler.routes = {}
        _OriginHandler.requests = []
        self.spool = Path(tempfile.mkdtemp(prefix="stage6-spool-"))
        self.gw = self.make_gateway()
        self.gw.start()

    def tearDown(self):
        self.gw.stop()
        _FakeBotApi.delay_event.set()
        shutil.rmtree(self.spool, ignore_errors=True)

    def make_gateway(self, **kw):
        return _Gateway(self.spool, self.local_port, self.origin_port,
                        self.ca_file, **kw)

    def restart_gateway(self, **kw):
        self.gw.stop()
        self.gw = self.make_gateway(**kw)
        self.gw.start()

    def origin_hits(self, path=None):
        reqs = _OriginHandler.requests
        if path:
            reqs = [r for r in reqs if r["path"].split("?")[0] == path]
        return reqs


class TestHealthAndHooks(Stage6Base):
    def test_health_fetch_send_true(self):
        status, body = self.gw.request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        self.assertTrue(body["fetch_send"])
        self.assertTrue(body["chunked_upload"])
        self.assertEqual(body["implementation"], "rust")
        self.assertTrue(body["shadow"])  # random test port, not 2054
        self.assertIn("fetch-send", body["capabilities"])
        self.assertIn("fetch-split", body["capabilities"])

    def test_hooks_refused_on_live_port(self):
        env = dict(os.environ, BOT_TOKEN="123456:fake-token",
                   GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                   GATEWAY_PORT="2054", FETCH_TEST_ALLOW_PRIVATE="1",
                   FETCH_SPOOL_DIR=str(self.spool))
        proc = subprocess.run([str(BIN)], env=env, capture_output=True,
                              timeout=10)
        self.assertEqual(proc.returncode, 2)
        self.assertIn(b"refused on the live port", proc.stderr)

    def test_tls_check_subcommand(self):
        proc = subprocess.run([str(BIN), "tls-check"],
                              capture_output=True, timeout=10)
        self.assertEqual(proc.returncode, 0)


class TestSsrf(Stage6Base):
    def test_scheme_userinfo_port_and_private_literal_refused(self):
        for url, want in [
                ("http://origin.test/f.bin", 400),
                ("https://user:pass@origin.test/f.bin", 400),
                ("https://origin.test:8443/f.bin", 400),
                ("https://127.0.0.1/f.bin", 403),
                ("https://10.0.0.9/f.bin", 403),
                ("https://[::1]/f.bin", 403),
                ("https://100.64.0.1/f.bin", 403),   # CGNAT shared
                ("https://192.0.2.1/f.bin", 403),    # TEST-NET-1
                ("https://[fe80::1]/f.bin", 403),
                ("not a url", 400)]:
            status, _ = self.gw.fetch(url, "ssrf-op")
            self.assertEqual(status, want, url)
        self.assertEqual(_FakeBotApi.calls, [])
        self.assertEqual(self.origin_hits(), [])

    def test_private_dns_answer_refused_without_test_map(self):
        # A hostname resolving (via the hook map, but without the
        # allow-private flag) to a private address is refused.
        self.restart_gateway(hooks=False)
        env_note = "hooks off: real DNS would be used"
        status, _ = self.gw.fetch("https://127.0.0.1.nip.io/f.bin",
                                  "ssrf-dns")
        # Either DNS fails (502, offline sandbox) or the private
        # answer is refused (403); it must never connect/send.
        self.assertIn(status, (403, 502), env_note)
        self.assertEqual(_FakeBotApi.calls, [])

    def test_rebinding_second_resolution_never_happens(self):
        data = b"rebind-proof" * 50
        _OriginHandler.routes["/f.bin"] = lambda h, hd: _respond(
            h, body=data)
        # First resolution of origin.test: the fake origin. A second
        # resolution would land on an unreachable private address;
        # success with exactly one origin hit proves the gateway
        # connects to the validated IP and never re-resolves.
        self.gw.stop()
        gw = _Gateway(self.spool, self.local_port, self.origin_port,
                      self.ca_file,
                      extra_resolve="|10.0.0.9:443")
        # _Gateway builds "origin.test=127.0.0.1:PORT" first in its
        # map; append the rebinding answer to that entry instead:
        gw.extra_resolve = ""
        orig_env_resolve = (
            f"origin.test=127.0.0.1:{self.origin_port}|10.0.0.9:443,"
            f"other.test=127.0.0.1:{self.origin_port}")
        def start():
            gw.port = _free_port()
            env = dict(os.environ, BOT_TOKEN="123456:fake-token",
                       GATEWAY_SECRET=SECRET, OWNER_CHAT_ID=str(OWNER),
                       GATEWAY_PORT=str(gw.port),
                       FETCH_SPOOL_DIR=str(self.spool),
                       LOCAL_BOT_API="http://127.0.0.1:%d"
                       % self.local_port,
                       FETCH_TEST_RESOLVE=orig_env_resolve,
                       FETCH_TEST_ALLOW_PRIVATE="1",
                       FETCH_TEST_CA_FILE=str(self.ca_file))
            gw.proc = subprocess.Popen([str(BIN)], env=env,
                                       stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL)
            deadline = time.time() + 15
            while time.time() < deadline:
                try:
                    if gw.request("GET", "/health", auth=False)[0] == 200:
                        return
                except OSError:
                    pass
                time.sleep(0.05)
            raise RuntimeError("gateway did not come up")
        gw.start = start
        self.gw = gw
        self.gw.start()
        status, body = self.gw.fetch("https://origin.test/f.bin",
                                     "rebind-op")
        self.assertEqual(status, 200, body)
        self.assertEqual(len(self.origin_hits("/f.bin")), 1)
        self.assertIn(data, _FakeBotApi.complete_documents()[0]["body"])

    def test_redirects_revalidated_each_hop(self):
        data = b"redirected" * 40
        _OriginHandler.routes.update({
            "/final.bin": lambda h, hd: _respond(h, body=data),
            "/rel": _redirect("/final.bin"),
            "/abs": _redirect("https://other.test/final.bin"),
            "/to-private": _redirect("https://127.0.0.1/final.bin"),
            "/to-http": _redirect("http://origin.test/final.bin"),
            "/loop": _redirect("/loop"),
        })
        for path, want in [("/rel", 200), ("/abs", 200),
                           ("/to-private", 403), ("/to-http", 400),
                           ("/loop", 502)]:
            _FakeBotApi.reset()
            status, _ = self.gw.fetch(
                f"https://origin.test{path}", f"redir-{path[1:]}",
                caption=path)  # distinct caption: no dedupe
            self.assertEqual(status, want, path)
            if want == 200:
                self.assertIn(
                    data, _FakeBotApi.complete_documents()[0]["body"])
            else:
                self.assertEqual(_FakeBotApi.complete_documents(), [])

    def test_certificate_hostname_and_ca_verified(self):
        _OriginHandler.routes["/f.bin"] = lambda h, hd: _respond(
            h, body=b"x" * 10)
        # Hostname not in the certificate SAN -> TLS refusal.
        self.restart_gateway(
            extra_resolve=f"wrong.test=127.0.0.1:{self.origin_port}")
        status, _ = self.gw.fetch("https://wrong.test/f.bin", "cert1")
        self.assertEqual(status, 502)
        # Right hostname but CA not trusted (no CA hook) -> refusal.
        self.gw.stop()
        gw = self.make_gateway()
        gw.ca_file = self.tmp / "nonexistent-ca.crt"
        self.gw = gw
        self.gw.start()
        status, _ = self.gw.fetch("https://origin.test/f.bin", "cert2")
        self.assertEqual(status, 502)
        self.assertEqual(_FakeBotApi.calls, [])


class TestProbeAndFetch(Stage6Base):
    def test_probe_reports_size_limit_and_split_feasibility(self):
        data = b"p" * 1500
        _OriginHandler.routes["/big.bin"] = lambda h, hd: _respond(
            h, body=data, extra={
                "Content-Disposition": 'attachment; filename="big file.bin"'})
        self.restart_gateway(limits="1000,400,100000")
        status, body = self.gw.request(
            "POST", "/fetch-probe",
            body={"chat_id": OWNER, "url": "https://origin.test/big.bin"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["bytes"], 1500)
        self.assertTrue(body["over_limit"])
        # Feasibility is free-disk based (total + 500 MB headroom);
        # assert it tracks the real spool filesystem either way.
        self.assertEqual(
            body["split_feasible"],
            shutil.disk_usage(self.spool).free > 1500 + 500_000_000)
        self.assertEqual(body["limit_bytes"], 1000)
        self.assertEqual(body["filename"], "big file.bin")
        self.assertEqual(_FakeBotApi.calls, [])

    def test_fetch_send_exactly_once_and_dedupe(self):
        data = b"hello fetch " * 200
        _OriginHandler.routes["/f.bin"] = lambda h, hd: _respond(
            h, body=data, extra={"ETag": '"v1"'})
        status, body = self.gw.fetch("https://origin.test/f.bin",
                                     "op1", caption="سلام")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["bytes"], len(data))
        self.assertFalse(body["from_spool"])
        self.assertEqual(len(self.origin_hits("/f.bin")), 1)
        docs = _FakeBotApi.complete_documents()
        self.assertEqual(len(docs), 1)
        self.assertIn(data, docs[0]["body"])
        # Meta ledger: sha matches Python hashlib, state sent.
        meta = self.gw.meta("op1")
        self.assertEqual(meta["state"], "sent")
        self.assertEqual(
            meta["url_sha256"],
            hashlib.sha256(b"https://origin.test/f.bin").hexdigest())
        # Same operation retry: duplicate, no origin, no second send.
        status, body2 = self.gw.fetch("https://origin.test/f.bin",
                                      "op1", caption="سلام")
        self.assertEqual(status, 200)
        self.assertTrue(body2["duplicate"])
        self.assertEqual(body2["message_id"], body["message_id"])
        # Different operation, same URL+caption: still duplicate.
        status, body3 = self.gw.fetch("https://origin.test/f.bin",
                                      "op2", caption="سلام")
        self.assertTrue(body3["duplicate"])
        self.assertEqual(len(self.origin_hits("/f.bin")), 1)
        self.assertEqual(len(_FakeBotApi.complete_documents()), 1)
        # New caption is a legitimate resend, from spool (no origin).
        status, body4 = self.gw.fetch("https://origin.test/f.bin",
                                      "op3", caption="دوباره")
        self.assertEqual(status, 200)
        self.assertTrue(body4["from_spool"])
        self.assertEqual(len(self.origin_hits("/f.bin")), 1)
        self.assertEqual(len(_FakeBotApi.complete_documents()), 2)
        status, prog = self.gw.progress("op1")
        self.assertEqual(prog["phase"], "done")
        self.assertNotIn("result", prog)

    def test_video_fallback_after_tee_no_redownload(self):
        data = b"\x00\x00\x00\x18ftypmp42" + b"v" * 500
        _OriginHandler.routes["/clip.mp4"] = lambda h, hd: _respond(
            h, body=data, ctype="video/mp4")
        _FakeBotApi.reject_video = True
        status, body = self.gw.fetch("https://origin.test/clip.mp4",
                                     "vid1")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["sent_as"], "document")
        self.assertIn("telegram error", body["video_fallback_reason"])
        self.assertEqual(len(self.origin_hits("/clip.mp4")), 1)
        paths = [c["path"] for c in _FakeBotApi.calls]
        self.assertTrue(paths[0].endswith("/sendVideo"))
        self.assertTrue(paths[1].endswith("/sendDocument"))
        self.assertIn(data, _FakeBotApi.complete_documents()[0]["body"])

    def test_unknown_size_chunked_spools_first(self):
        data = b"chunked-data-" * 100
        _OriginHandler.routes["/c.bin"] = lambda h, hd: _respond(
            h, body=data, chunked=True)
        status, body = self.gw.fetch("https://origin.test/c.bin",
                                     "chunk1")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["bytes"], len(data))
        self.assertIn(data, _FakeBotApi.complete_documents()[0]["body"])

    def test_over_cap_refused_before_send(self):
        _OriginHandler.routes["/big.bin"] = lambda h, hd: _respond(
            h, body=b"b" * 1500)
        self.restart_gateway(limits="1000,400,100000")
        status, _ = self.gw.fetch("https://origin.test/big.bin", "cap1")
        self.assertEqual(status, 413)
        self.assertEqual(_FakeBotApi.calls, [])

    def test_unknown_outcome_not_resent_without_flag(self):
        data = b"unknown-outcome" * 50
        _OriginHandler.routes["/u.bin"] = lambda h, hd: _respond(
            h, body=data)
        _FakeBotApi.drop_document_calls = {1}
        status, body = self.gw.fetch("https://origin.test/u.bin", "unk1")
        self.assertEqual(status, 502)
        self.assertIn("unknown", body["description"])
        self.assertEqual(self.gw.meta("unk1")["state"], "unknown")
        # Retry (new op, same URL): refused, no second delivery.
        status, _ = self.gw.fetch("https://origin.test/u.bin", "unk2")
        self.assertEqual(status, 409)
        self.assertEqual(len(_FakeBotApi.documents()), 1)
        # Explicit resend is the owner's decision: goes from spool.
        status, body = self.gw.fetch("https://origin.test/u.bin",
                                     "unk3", resend=True)
        self.assertEqual(status, 200, body)
        self.assertTrue(body["from_spool"])
        self.assertEqual(len(_FakeBotApi.documents()), 2)
        self.assertEqual(len(self.origin_hits("/u.bin")), 1)


class TestResume(Stage6Base):
    def _partial_first_attempt(self, data, op="res1"):
        # Origin declares the full length but drops after half:
        # tee send fails short, partial stays in spool.
        _OriginHandler.routes["/r.bin"] = lambda h, hd: _respond(
            h, body=data, truncate=len(data) // 2,
            extra={"ETag": '"v1"'})
        status, _ = self.gw.fetch("https://origin.test/r.bin", op)
        self.assertEqual(status, 502)
        meta = self.gw.meta(op)
        self.assertEqual(meta["state"], "partial")
        self.assertEqual(meta["bytes"], len(data) // 2)
        _FakeBotApi.reset()

    def test_resume_with_if_range_validated_206(self):
        data = bytes(range(256)) * 20
        self._partial_first_attempt(data)
        half = len(data) // 2
        def tail(handler, headers):
            self.assertEqual(headers.get("range"), f"bytes={half}-")
            self.assertEqual(headers.get("if-range"), '"v1"')
            _respond(handler, 206, data[half:], extra={
                "ETag": '"v1"',
                "Content-Range":
                    f"bytes {half}-{len(data)-1}/{len(data)}"})
        _OriginHandler.routes["/r.bin"] = tail
        status, body = self.gw.fetch("https://origin.test/r.bin",
                                     "res2")
        self.assertEqual(status, 200, body)
        docs = _FakeBotApi.complete_documents()
        self.assertEqual(len(docs), 1)
        self.assertIn(data, docs[0]["body"])

    def test_invalid_206_restarts_from_zero(self):
        data = b"z" * 2000
        self._partial_first_attempt(data)
        calls = []
        def route(handler, headers):
            calls.append(headers.get("range"))
            if headers.get("range"):
                # Wrong start: must never be spliced onto partial.
                _respond(handler, 206, data[10:], extra={
                    "Content-Range": f"bytes 10-{len(data)-1}/{len(data)}"})
            else:
                _respond(handler, body=data)
        _OriginHandler.routes["/r.bin"] = route
        status, body = self.gw.fetch("https://origin.test/r.bin",
                                     "res3")
        self.assertEqual(status, 200, body)
        self.assertEqual(calls, ["bytes=1000-", None])
        self.assertIn(data, _FakeBotApi.complete_documents()[0]["body"])

    def test_etag_changed_200_restarts(self):
        data = b"new-version" * 200
        self._partial_first_attempt(b"old-version" * 200)
        def route(handler, headers):
            # If-Range mismatch on a real origin answers 200 whole.
            _respond(handler, body=data, extra={"ETag": '"v2"'})
        _OriginHandler.routes["/r.bin"] = route
        status, body = self.gw.fetch("https://origin.test/r.bin",
                                     "res4")
        self.assertEqual(status, 200, body)
        self.assertIn(data, _FakeBotApi.complete_documents()[0]["body"])

    def test_416_partial_already_complete_sends_from_spool(self):
        data = b"complete-partial" * 60
        url = "https://origin.test/r.bin"
        # Plant a partial whose bytes are the whole file but whose
        # meta total claims more (crash before meta caught up).
        (self.spool / "plant1.bin").write_bytes(data)
        meta = {"operation_id": "plant1", "chat_id": str(OWNER),
                "url_sha256": hashlib.sha256(url.encode()).hexdigest(),
                "state": "partial", "created_at": time.time(),
                "finished_at": time.time(),
                "expires_at": time.time() + 600,
                "bytes": len(data), "total": len(data) + 100,
                "filename": "r.bin",
                "ctype": "application/octet-stream", "caption": "",
                "etag": '"v1"', "message_id": None}
        (self.spool / "plant1.json").write_text(json.dumps(meta))
        def route(handler, headers):
            _respond(handler, 416, b"", extra={
                "Content-Range": f"bytes */{len(data)}"})
        _OriginHandler.routes["/r.bin"] = route
        status, body = self.gw.fetch(url, "res5")
        self.assertEqual(status, 200, body)
        self.assertIn(data, _FakeBotApi.complete_documents()[0]["body"])


class TestSplit(Stage6Base):
    LIMITS = "1000,400,100000"  # max_fetch, part_size, max_split

    def setUp(self):
        super().setUp()
        self.restart_gateway(limits=self.LIMITS)
        self.data = bytes((i * 7) % 256 for i in range(1500))
        _OriginHandler.routes["/big.bin"] = lambda h, hd: _respond(
            h, body=self.data)

    def part_bodies(self):
        return [c["body"] for c in _FakeBotApi.complete_documents()]

    def test_split_parts_and_resume_next_part_after_failure(self):
        _FakeBotApi.fail_document_calls = {2}  # part 2 definite reject
        status, _ = self.gw.fetch("https://origin.test/big.bin",
                                  "split1", split=True)
        self.assertEqual(status, 502)
        meta = self.gw.meta("split1")
        states = [p["state"] for p in meta["split_parts"]]
        self.assertEqual(states, ["sent", "failed", "pending",
                                  "pending"])
        self.assertEqual(len(self.part_bodies()), 2)
        _FakeBotApi.reset()
        # Retry: resumes at part 2, part 1 is never repeated, and
        # the complete spool means no re-download either.
        status, body = self.gw.fetch("https://origin.test/big.bin",
                                     "split2", split=True)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["parts"], 4)
        self.assertEqual(len(body["message_ids"]), 4)
        self.assertEqual(len(self.origin_hits("/big.bin")), 1)
        bodies = self.part_bodies()
        self.assertEqual(len(bodies), 3)  # parts 2,3,4 only
        self.assertIn(self.data[400:800], bodies[0])
        self.assertIn(self.data[800:1200], bodies[1])
        self.assertIn(self.data[1200:], bodies[2])
        self.assertIn(b"big.bin.part002", bodies[0])
        meta = self.gw.meta("split1")
        self.assertEqual([p["state"] for p in meta["split_parts"]],
                         ["sent"] * 4)
        # Whole thing again same caption: duplicate, nothing sent.
        _FakeBotApi.reset()
        status, body = self.gw.fetch("https://origin.test/big.bin",
                                     "split3", split=True)
        self.assertTrue(body["duplicate"])
        self.assertEqual(_FakeBotApi.calls, [])

    def test_split_unknown_part_stops_retry(self):
        _FakeBotApi.drop_document_calls = {2}  # part 2 outcome unknown
        status, _ = self.gw.fetch("https://origin.test/big.bin",
                                  "splitu1", split=True)
        self.assertEqual(status, 502)
        meta = self.gw.meta("splitu1")
        self.assertEqual([p["state"] for p in meta["split_parts"]],
                         ["sent", "unknown", "pending", "pending"])
        _FakeBotApi.reset()
        status, _ = self.gw.fetch("https://origin.test/big.bin",
                                  "splitu2", split=True)
        self.assertEqual(status, 409)
        self.assertEqual(_FakeBotApi.calls, [])  # nothing repeated
        # Explicit resend: part 2 again, then the rest.
        status, body = self.gw.fetch("https://origin.test/big.bin",
                                     "splitu3", split=True,
                                     resend=True)
        self.assertEqual(status, 200, body)
        self.assertEqual(len(self.part_bodies()), 3)
        self.assertIn(self.data[400:800], self.part_bodies()[0])

    def test_python_ledger_compat_rollback(self):
        # A ledger left by Rust is honoured by the Python gateway
        # (rollback mid-split must not repeat sent parts), and an
        # unknown part is refused there too.
        spool = self.spool
        (spool / "pyop.bin").write_bytes(self.data)
        ledger = [{"index": 1, "state": "sent", "message_id": 55,
                   "bytes": 400},
                  {"index": 2, "state": "unknown", "message_id": None,
                   "bytes": 400},
                  {"index": 3, "state": "pending", "message_id": None,
                   "bytes": 400},
                  {"index": 4, "state": "pending", "message_id": None,
                   "bytes": 300}]
        meta = {"operation_id": "pyop", "chat_id": str(OWNER),
                "url_sha256": "x", "state": "unknown",
                "split_parts": ledger, "split_part_size": 400,
                "split_total": 1500}
        (spool / "pyop.json").write_text(json.dumps(meta))
        script = (
            "import importlib.util, json\n"
            "spec = importlib.util.spec_from_file_location('gw', %r)\n"
            "gw = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(gw)\n"
            "gw.PART_SIZE = 400\n"
            "sent = []\n"
            "def fake_send(chat, cap, name, ctype, total, chunks, op,"
            " phase, **kw):\n"
            "    data = b''.join(chunks)\n"
            "    sent.append([name, len(data)])\n"
            "    return {'message_id': 900 + len(sent)}, len(data)\n"
            "gw._send_document_stream = fake_send\n"
            "meta = json.load(open(%r))\n"
            "try:\n"
            "    gw._send_split_parts(111, meta, %r, 1500, 'big.bin',"
            " 'application/octet-stream', 'pyop')\n"
            "    print(json.dumps({'refused': False, 'sent': sent}))\n"
            "except gw.FetchError as e:\n"
            "    print(json.dumps({'refused': e.code, 'sent': sent}))\n"
            "result, total = gw._send_split_parts(\n"
            "    111, meta, %r, 1500, 'big.bin',"
            " 'application/octet-stream', 'pyop', resend=True)\n"
            "print(json.dumps({'sent': sent, 'ids':"
            " result['message_ids']}))\n"
            % (str(PY_GW), str(spool / "pyop.json"),
               str(spool / "pyop.bin"), str(spool / "pyop.bin")))
        env = dict(os.environ, BOT_TOKEN="123456:fake-token",
                   GATEWAY_SECRET=SECRET, FETCH_SPOOL_DIR=str(spool))
        proc = subprocess.run([sys.executable, "-c", script], env=env,
                              capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [json.loads(l) for l in proc.stdout.strip().splitlines()]
        self.assertEqual(lines[0], {"refused": 409, "sent": []})
        self.assertEqual([s[0] for s in lines[1]["sent"]],
                         ["big.bin.part002", "big.bin.part003",
                          "big.bin.part004"])
        self.assertEqual(lines[1]["ids"][0], 55)  # part 1 kept


class TestCancelAndQueue(Stage6Base):
    def test_cancel_before_start(self):
        _OriginHandler.routes["/f.bin"] = lambda h, hd: _respond(
            h, body=b"x" * 100)
        self.gw.cancel("pre1")
        status, _ = self.gw.fetch("https://origin.test/f.bin", "pre1")
        self.assertEqual(status, 499)
        self.assertEqual(_FakeBotApi.complete_documents(), [])

    def test_cancel_while_queued(self):
        # Occupy the one large slot with a delayed upload send.
        data = b"q" * 500
        self.gw.request("POST", "/upload-init", body={
            "chat_id": OWNER, "upload_id": "qup", "total": len(data),
            "filename": "q.bin", "method": "sendDocument"})
        conn = http.client.HTTPConnection("127.0.0.1", self.gw.port,
                                          timeout=30)
        conn.request("POST", "/upload-chunk", body=data, headers={
            "Authorization": "Bearer " + SECRET,
            "X-Upload-Id": "qup", "X-Offset": "0"})
        conn.getresponse().read()
        conn.close()
        _FakeBotApi.delay_document_calls = {1}
        _FakeBotApi.delay_event.clear()
        results = {}
        def run(name, fn):
            results[name] = fn()
        t1 = threading.Thread(target=run, args=("upload", lambda:
            self.gw.request("POST", "/upload-send", body={
                "chat_id": OWNER, "upload_id": "qup"})))
        t1.start()
        time.sleep(0.5)
        _OriginHandler.routes["/f.bin"] = lambda h, hd: _respond(
            h, body=b"y" * 100)
        t2 = threading.Thread(target=run, args=("fetch", lambda:
            self.gw.fetch("https://origin.test/f.bin", "qfetch")))
        t2.start()
        deadline = time.time() + 10
        phase = None
        while time.time() < deadline:
            _, prog = self.gw.progress("qfetch")
            if isinstance(prog, dict):
                phase = prog.get("phase")
            if phase == "queued":
                break
            time.sleep(0.05)
        self.assertEqual(phase, "queued")
        self.gw.cancel("qfetch")
        t2.join(timeout=10)
        self.assertEqual(results["fetch"][0], 499)
        _FakeBotApi.delay_event.set()
        t1.join(timeout=10)
        self.assertEqual(results["upload"][0], 200)
        # The cancelled fetch never reached the origin or the bot.
        self.assertEqual(self.origin_hits("/f.bin"), [])

    def test_cancel_while_downloading_keeps_partial(self):
        data = b"d" * 5000
        _OriginHandler.routes["/slow.bin"] = lambda h, hd: _respond(
            h, body=data, chunked=True, drip=0.05)
        results = {}
        t = threading.Thread(target=lambda: results.update(
            r=self.gw.fetch("https://origin.test/slow.bin", "dl1")))
        t.start()
        time.sleep(0.6)
        self.gw.cancel("dl1")
        t.join(timeout=15)
        self.assertEqual(results["r"][0], 499)
        meta = self.gw.meta("dl1")
        self.assertEqual(meta["state"], "cancelled")
        self.assertGreater(meta["bytes"], 0)
        self.assertLess(meta["bytes"], len(data))
        self.assertEqual(_FakeBotApi.complete_documents(), [])

    def test_cancel_while_fetching_tee(self):
        data = b"t" * 5000
        _OriginHandler.routes["/tee.bin"] = lambda h, hd: _respond(
            h, body=data, drip=0.05)
        results = {}
        t = threading.Thread(target=lambda: results.update(
            r=self.gw.fetch("https://origin.test/tee.bin", "tee1")))
        t.start()
        time.sleep(0.6)
        _, prog = self.gw.progress("tee1")
        self.assertEqual(prog["phase"], "fetching")
        self.gw.cancel("tee1")
        t.join(timeout=15)
        self.assertEqual(results["r"][0], 499)
        self.assertEqual(_FakeBotApi.complete_documents(), [])
        meta = self.gw.meta("tee1")
        self.assertEqual(meta["state"], "cancelled")
        self.assertLess(meta["bytes"], len(data))

    def test_cancel_between_split_parts_then_resume(self):
        self.restart_gateway(limits="1000,400,100000")
        data = b"s" * 1500
        _OriginHandler.routes["/big.bin"] = lambda h, hd: _respond(
            h, body=data)
        _FakeBotApi.delay_document_calls = {1}  # hold part 1 answer
        _FakeBotApi.delay_event.clear()
        results = {}
        t = threading.Thread(target=lambda: results.update(
            r=self.gw.fetch("https://origin.test/big.bin", "spc1",
                            split=True)))
        t.start()
        time.sleep(0.8)
        self.gw.cancel("spc1")
        _FakeBotApi.delay_event.set()
        t.join(timeout=15)
        self.assertEqual(results["r"][0], 499)
        meta = self.gw.meta("spc1")
        self.assertEqual([p["state"] for p in meta["split_parts"]],
                         ["sent", "pending", "pending", "pending"])
        _FakeBotApi.reset()
        status, body = self.gw.fetch("https://origin.test/big.bin",
                                     "spc2", split=True)
        self.assertEqual(status, 200, body)
        self.assertEqual(len(_FakeBotApi.complete_documents()), 3)

    def test_one_large_transfer_at_a_time(self):
        data = b"o" * 3000
        _OriginHandler.routes["/a.bin"] = lambda h, hd: _respond(
            h, body=data, drip=0.03)
        _OriginHandler.routes["/b.bin"] = lambda h, hd: _respond(
            h, body=data)
        results = {}
        t1 = threading.Thread(target=lambda: results.update(
            a=self.gw.fetch("https://origin.test/a.bin", "one1")))
        t1.start()
        time.sleep(0.3)
        t2 = threading.Thread(target=lambda: results.update(
            b=self.gw.fetch("https://origin.test/b.bin", "one2",
                            caption="b")))
        t2.start()
        saw_queued = False
        deadline = time.time() + 10
        while time.time() < deadline and t2.is_alive():
            _, prog = self.gw.progress("one2")
            if isinstance(prog, dict) and prog.get("phase") == "queued":
                saw_queued = True
                break
            time.sleep(0.05)
        t1.join(timeout=20)
        t2.join(timeout=20)
        self.assertTrue(saw_queued)
        self.assertEqual(results["a"][0], 200)
        self.assertEqual(results["b"][0], 200)
        self.assertEqual(len(_FakeBotApi.complete_documents()), 2)


class TestFileDownload(Stage6Base):
    def test_file_download_streams_and_deletes(self):
        data_dir = Path(tempfile.mkdtemp(prefix="stage6-data-"))
        self.addCleanup(shutil.rmtree, data_dir, True)
        payload = b"downloaded-file" * 100
        target = data_dir / "file.bin"
        target.write_bytes(payload)
        _FakeBotApi.getfile_path = str(target)
        self.restart_gateway(data_dir=data_dir)
        status, body = self.gw.request("GET", "/file/abc123")
        self.assertEqual(status, 200)
        self.assertEqual(body, payload)
        self.assertFalse(target.exists())  # deleted after delivery

    def test_file_download_outside_data_dir_refused(self):
        data_dir = Path(tempfile.mkdtemp(prefix="stage6-data-"))
        self.addCleanup(shutil.rmtree, data_dir, True)
        outside = Path(tempfile.mktemp(prefix="stage6-outside-"))
        outside.write_bytes(b"secret-ish")
        self.addCleanup(lambda: outside.exists() and outside.unlink())
        _FakeBotApi.getfile_path = str(outside)
        self.restart_gateway(data_dir=data_dir)
        status, _ = self.gw.request("GET", "/file/abc123")
        self.assertEqual(status, 404)
        self.assertTrue(outside.exists())


class TestSwapScript(unittest.TestCase):
    """Sandbox only: MUSE_SERVER_ROOT + systemctl/curl PATH stubs."""

    def setUp(self):
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        self.tmp = Path(tempfile.mkdtemp(prefix="stage6-swap-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.root = self.tmp / "root"
        self.stub_bin = self.tmp / "bin"
        self.stub_bin.mkdir(parents=True)
        self.log = self.tmp / "stub.log"
        # systemctl stub: records calls, and marks the gateway
        # "rust" while the drop-in exists, "python" otherwise.
        (self.stub_bin / "systemctl").write_text(
            "#!/bin/sh\n"
            'echo "systemctl $*" >> "$STUB_LOG"\n'
            'case "$*" in *restart*)\n'
            '  if [ -f "$MUSE_SERVER_ROOT/etc/systemd/system/'
            'muse-file-gateway.service.d/rust-gateway.conf" ]; then\n'
            '    echo rust > "$STUB_STATE"\n'
            "  else\n"
            '    echo python > "$STUB_STATE"\n'
            "  fi;;\n"
            "esac\n"
            "exit 0\n")
        # curl stub: health body follows the stub state; STUB_BAD=1
        # makes the Rust health check fail (rollback exercise).
        (self.stub_bin / "curl").write_text(
            "#!/bin/sh\n"
            'echo "curl $*" >> "$STUB_LOG"\n'
            'state="$(cat "$STUB_STATE" 2>/dev/null || echo python)"\n'
            'if [ "$state" = rust ] && [ "${STUB_BAD:-0}" != 1 ]; then\n'
            '  echo \'{"ok":true,"service":"file-gateway",'
            '"fetch_send":true,"implementation":"rust"}\'\n'
            "else\n"
            '  echo \'{"ok": true, "service": "file-gateway", '
            '"fetch_send": true}\'\n'
            "fi\n"
            "exit 0\n")
        for name in ("systemctl", "curl"):
            os.chmod(self.stub_bin / name, 0o755)
        self.state = self.tmp / "state"
        self.state.write_text("python")
        # Fake Rust binary: version + tls-check only.
        self.fake_bin = self.tmp / "file-gateway-shadow"
        self.fake_bin.write_text(
            "#!/bin/sh\n"
            'case "$1" in\n'
            '  version) echo "file-gateway-shadow 3.9.55";;\n'
            '  tls-check) echo "tls ok (libssl)";;\n'
            "  *) exit 2;;\n"
            "esac\n")
        os.chmod(self.fake_bin, 0o755)
        # Seed the sandbox server: unit, env (secret), python gw.
        self.write_root("/etc/systemd/system/muse-file-gateway.service",
                        "[Service]\nExecStart=/usr/bin/python3 "
                        "/usr/local/bin/file-gateway.py\n")
        self.write_root("/etc/muse-file-bot/env",
                        "BOT_TOKEN=fake\nGATEWAY_SECRET=fake\n", 0o600)
        self.write_root("/usr/local/bin/file-gateway.py",
                        "# python gateway\n", 0o755)
        self.env = dict(
            os.environ,
            PATH=str(self.stub_bin) + os.pathsep + os.environ["PATH"],
            MUSE_SERVER_ROOT=str(self.root),
            STUB_LOG=str(self.log), STUB_STATE=str(self.state),
            GATEWAY_BIN_SRC=str(self.fake_bin),
            HEALTH_RETRIES="2", HEALTH_DELAY="0")

    def write_root(self, path, content, mode=None):
        full = self.root / path.lstrip("/")
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_text(content)
        if mode is not None:
            os.chmod(full, mode)
        return full

    def read_root(self, path):
        return (self.root / path.lstrip("/")).read_text()

    def exists_root(self, path):
        return (self.root / path.lstrip("/")).exists()

    def run_swap(self, args=(), env=None):
        e = dict(self.env)
        if env:
            e.update(env)
        return subprocess.run(
            ["bash", str(HOOKS / "file-gateway-rust-swap.sh"), *args],
            env=e, capture_output=True, text=True, timeout=60)

    DROPIN = ("/etc/systemd/system/muse-file-gateway.service.d"
              "/rust-gateway.conf")

    def test_swap_success_and_manual_rollback(self):
        r = self.run_swap()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Rust gateway is live", r.stdout)
        self.assertTrue(self.exists_root("/usr/local/bin/file-gateway-rust"))
        dropin = self.read_root(self.DROPIN)
        self.assertIn("ExecStart=/usr/local/bin/file-gateway-rust",
                      dropin)
        self.assertIn("Environment=GATEWAY_PORT=2054", dropin)
        # Python gateway and secret env untouched.
        self.assertEqual(self.read_root("/usr/local/bin/file-gateway.py"),
                         "# python gateway\n")
        self.assertIn("GATEWAY_SECRET=fake",
                      self.read_root("/etc/muse-file-bot/env"))
        latest = (self.root / "var/backups/muse-file-gateway-rust"
                  / "latest")
        self.assertTrue(latest.is_symlink())
        # Manual rollback restores Python (drop-in + binary gone).
        r = self.run_swap(args=("--rollback",))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Python gateway is live again", r.stdout)
        self.assertFalse(self.exists_root(self.DROPIN))
        self.assertFalse(
            self.exists_root("/usr/local/bin/file-gateway-rust"))

    def test_swap_health_failure_rolls_back_automatically(self):
        r = self.run_swap(env={"STUB_BAD": "1"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("rolling back", r.stdout + r.stderr)
        self.assertFalse(self.exists_root(self.DROPIN))
        self.assertFalse(
            self.exists_root("/usr/local/bin/file-gateway-rust"))
        self.assertEqual(self.state.read_text().strip(), "python")

    def test_swap_dry_run_writes_nothing(self):
        r = self.run_swap(env={"DRY_RUN": "1"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("DRY-RUN", r.stdout)
        self.assertFalse(self.exists_root(self.DROPIN))
        self.assertFalse(
            self.exists_root("/usr/local/bin/file-gateway-rust"))
        self.assertFalse(
            (self.root / "var/backups").exists())

    def test_swap_refuses_active_transfer_and_bad_sha(self):
        self.write_root("/tmp/muse-fetch-spool/op1.json", json.dumps(
            {"operation_id": "op1", "state": "sending"}))
        r = self.run_swap()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("active", r.stdout + r.stderr)
        self.assertFalse(self.exists_root(self.DROPIN))
        r = self.run_swap(env={"GATEWAY_BIN_SHA256": "0" * 64})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("SHA256 mismatch", r.stdout + r.stderr)
        self.assertFalse(self.exists_root(self.DROPIN))


if __name__ == "__main__":
    unittest.main()
