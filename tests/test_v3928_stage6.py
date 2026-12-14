import http.client, importlib.util, io, json, os, threading, time
from http.server import ThreadingHTTPServer
from unittest import mock
from test_file_bot import FileBot, tg, ROOT

spec = importlib.util.spec_from_file_location(
    "file_gateway6", os.path.join(ROOT, "bin", "file-gateway.py"))
gw = importlib.util.module_from_spec(spec); spec.loader.exec_module(gw)


class Resp:
    def __init__(self, status, body=b"", headers=None):
        self.status = status
        self._body = io.BytesIO(body)
        self._headers = headers or {}
    def getheader(self, name):
        return self._headers.get(name)
    def read(self, n=-1):
        return self._body.read(n)


class Conn:
    def close(self):
        pass


class TestStage6(FileBot):
    def setUp(self):
        super().setUp()
        d = os.path.join(self.tmp, "spool")
        os.makedirs(os.path.join(d, "uploads"), exist_ok=True)
        gw.SPOOL_DIR = d
        gw.OWNER_CHAT_ID = "42"
        gw._PROGRESS.clear()

    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.35")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.35")

    def test_resume_validation(self):
        ok = Resp(206, headers={"Content-Range": "bytes 4-9/10",
                                "Content-Length": "6", "ETag": '"a"'})
        self.assertTrue(gw._resume_response_ok(ok, 4, 10, '"a"'))
        for headers in (
                {"Content-Range": "bytes 0-9/10"},          # wrong start
                {"Content-Range": "bytes 4-9/11"},          # total changed
                {"Content-Range": "bytes 4-9/10",
                 "Content-Length": "5"},                    # length lies
                {"Content-Range": "bytes 4-9/10", "ETag": '"b"'},
                {}):                                        # no range
            self.assertFalse(gw._resume_response_ok(
                Resp(206, headers=headers), 4, 10, '"a"'), headers)
        self.assertEqual(gw._parse_content_range("bytes */10"),
                         (None, None, 10))

    def _partial(self, op="op1", data=b"0123", total=10, caption="c"):
        meta = {"operation_id": op, "chat_id": "42",
                "url_sha256": __import__("hashlib").sha256(
                    b"https://example.com/f.bin").hexdigest(),
                "state": "partial", "created_at": time.time(),
                "finished_at": time.time(),
                "expires_at": time.time() + 600,
                "bytes": len(data), "total": total,
                "filename": "f.bin", "ctype": "application/octet-stream",
                "caption": caption, "etag": '"a"'}
        gw._spool_write_meta(op, meta)
        path, _ = gw._spool_paths(op)
        open(path, "wb").write(data)
        return meta

    def _send_capture(self, captured):
        def fake(chat, caption, filename, ctype, total, factory,
                 op_id, phase, want_video=None):
            data = b"".join(factory())
            captured.append(data)
            return {"message_id": 99}, len(data), "document", None
        return fake

    def test_invalid_206_restarts_from_zero(self):
        self._partial()
        bad = Resp(206, b"XXXXXX", {"Content-Range": "bytes 0-5/10",
                                    "Content-Length": "6"})
        full = Resp(200, b"0123456789", {"Content-Length": "10",
                                         "ETag": '"a"'})
        captured = []
        with mock.patch.object(gw, "_open_fetch",
                               side_effect=[(bad, Conn(), "u"),
                                            (full, Conn(), "u")]) as op, \
             mock.patch.object(gw, "_send_media_stream",
                               side_effect=self._send_capture(captured)):
            out = gw._fetch_send_inner(
                {"chat_id": "42", "url": "https://example.com/f.bin",
                 "caption": "c", "operation_id": "op2"})
        self.assertEqual(op.call_count, 2)
        self.assertEqual(captured, [b"0123456789"])
        self.assertEqual(out["message_id"], 99)

    def test_416_complete_sends_from_spool(self):
        self._partial(data=b"0123456789", total=10)
        # partial bytes == total is not picked as resume; emulate the
        # drop-after-last-byte case via a partial meta below total
        meta = gw._spool_read_all()[0]
        meta["bytes"] = 10
        captured = []
        with mock.patch.object(
                gw, "_open_fetch",
                side_effect=gw.FetchError(416, "bytes */10")), \
             mock.patch.object(gw, "_send_media_stream",
                               side_effect=self._send_capture(captured)):
            # resume_from requires bytes<total, so set total 11 in meta
            meta["total"] = 11
            gw._spool_write_meta("op1", meta)
            out = gw._fetch_send_inner(
                {"chat_id": "42", "url": "https://example.com/f.bin",
                 "caption": "c", "operation_id": "op3"})
        self.assertEqual(captured, [b"0123456789"])
        self.assertEqual(out["bytes"], 10)

    def test_split_resume_appends_and_verifies(self):
        self._partial()
        tail = Resp(206, b"456789",
                    {"Content-Range": "bytes 4-9/10",
                     "Content-Length": "6", "ETag": '"a"'})
        captured = []
        with mock.patch.object(gw, "_open_fetch",
                               return_value=(tail, Conn(), "u")), \
             mock.patch.object(gw, "_send_media_stream",
                               side_effect=self._send_capture(captured)):
            out = gw._fetch_send_inner(
                {"chat_id": "42", "url": "https://example.com/f.bin",
                 "caption": "c", "operation_id": "op4", "split": True})
        self.assertEqual(captured, [b"0123456789"])
        self.assertEqual(out["bytes"], 10)

    def test_split_incomplete_never_sent(self):
        self._partial()
        tail = Resp(206, b"45", {"Content-Range": "bytes 4-9/10",
                                 "Content-Length": "6", "ETag": '"a"'})
        with mock.patch.object(gw, "_open_fetch",
                               return_value=(tail, Conn(), "u")), \
             mock.patch.object(gw, "_send_media_stream") as send:
            with self.assertRaises(gw.FetchError):
                gw._fetch_send_inner(
                    {"chat_id": "42",
                     "url": "https://example.com/f.bin",
                     "caption": "c", "operation_id": "op5",
                     "split": True})
        send.assert_not_called()

    def test_fetch_dedupe_different_operation_same_caption(self):
        meta = self._partial(data=b"0123456789", total=10)
        meta.update(state="sent", message_id=77, sent_as="document")
        gw._spool_write_meta("op1", meta)
        with mock.patch.object(gw, "_send_media_stream") as send:
            out = gw._fetch_send_inner(
                {"chat_id": "42", "url": "https://example.com/f.bin",
                 "caption": "c", "operation_id": "other-op"})
        send.assert_not_called()
        self.assertTrue(out["duplicate"])
        self.assertEqual(out["message_id"], 77)
        # new caption = legitimate new send from spool
        captured = []
        with mock.patch.object(
                gw, "_send_media_stream",
                side_effect=self._send_capture(captured)):
            out = gw._fetch_send_inner(
                {"chat_id": "42", "url": "https://example.com/f.bin",
                 "caption": "new", "operation_id": "op6"})
        self.assertEqual(captured, [b"0123456789"])
        self.assertFalse(out.get("duplicate"))

    def _upload(self, uid="u1", data=b"0123456789"):
        gw._upload_init({"chat_id": "42", "upload_id": uid,
                         "total": len(data), "filename": "f.bin"})
        gw._upload_chunk(uid, 0, data)

    def test_concurrent_upload_send_delivers_once(self):
        self._upload()
        calls = []
        def fake(*a, **k):
            calls.append(1)
            time.sleep(0.3)
            return {"message_id": 55}, 10, "document", None
        results, errors = [], []
        def run():
            try:
                results.append(gw._upload_send(
                    {"chat_id": "42", "upload_id": "u1"}))
            except Exception as exc:  # noqa
                errors.append(exc)
        with mock.patch.object(gw, "_send_media_stream",
                               side_effect=fake):
            ts = [threading.Thread(target=run) for _ in range(2)]
            [t.start() for t in ts]; [t.join() for t in ts]
        self.assertEqual(errors, [])
        self.assertEqual(len(calls), 1)
        self.assertEqual([r["message_id"] for r in results], [55, 55])
        self.assertEqual(sum(1 for r in results if r.get("duplicate")), 1)

    def test_concurrent_chunk_and_duplicate_content_check(self):
        gw._upload_init({"chat_id": "42", "upload_id": "u2",
                         "total": 10, "filename": "f.bin"})
        results = []
        def run():
            results.append(gw._upload_chunk("u2", 0, b"01234"))
        ts = [threading.Thread(target=run) for _ in range(2)]
        [t.start() for t in ts]; [t.join() for t in ts]
        dp, _ = gw._upload_paths("u2")
        self.assertEqual(open(dp, "rb").read(), b"01234")
        self.assertEqual(sorted(r["offset"] for r in results), [5, 5])
        with self.assertRaises(gw.FetchError):
            gw._upload_chunk("u2", 0, b"XXXXX")

    def test_owner_restriction_multipart_and_other_methods(self):
        gw.SECRET = "s" * 32
        sent = []
        class FakeConn:
            def putrequest(self, *a): pass
            def putheader(self, *a): pass
            def endheaders(self): pass
            def send(self, data): sent.append(data)
            def getresponse(self):
                return Resp(200, b'{"ok":true,"result":{}}')
            def close(self): pass
        srv = ThreadingHTTPServer(("127.0.0.1", 0), gw.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        port = srv.server_address[1]
        def post(path, body, ctype):
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            c.request("POST", path, body,
                      {"Authorization": "Bearer " + gw.SECRET,
                       "Content-Type": ctype})
            r = c.getresponse(); r.read(); c.close()
            return r.status
        try:
            with mock.patch.object(gw, "_local_conn",
                                   return_value=FakeConn()):
                bnd = "----x"
                mp = (f"--{bnd}\r\nContent-Disposition: form-data; "
                      f'name="chat_id"\r\n\r\n999\r\n--{bnd}\r\n'
                      f'Content-Disposition: form-data; '
                      f'name="document"; filename="f"\r\n\r\nDATA'
                      f"\r\n--{bnd}--\r\n").encode()
                self.assertEqual(post("/api/sendDocument", mp,
                                      f"multipart/form-data; "
                                      f"boundary={bnd}"), 403)
                mp_ok = mp.replace(b"\r\n999\r\n", b"\r\n42\r\n")
                self.assertEqual(post("/api/sendDocument", mp_ok,
                                      f"multipart/form-data; "
                                      f"boundary={bnd}"), 200)
                self.assertEqual(post(
                    "/api/editMessageText",
                    json.dumps({"chat_id": 999, "text": "x"}).encode(),
                    "application/json"), 403)
                big = json.dumps({"chat_id": 999,
                                  "text": "x" * 100000}).encode()
                self.assertEqual(post("/api/sendMessage", big,
                                      "application/json"), 403)
                self.assertEqual(post(
                    "/api/sendMessage",
                    json.dumps({"chat_id": 42, "text": "x"}).encode(),
                    "application/json"), 200)
        finally:
            srv.shutdown()
