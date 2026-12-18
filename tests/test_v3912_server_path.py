import importlib.util, json, os, pathlib, sys, tempfile, unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod

tg = load("tg3912", "connectors/telegram/bin/telegram.py")
gw = load("gw3912", "connectors/telegram/bin/file-gateway.py")
TG = (ROOT / "connectors/telegram/bin/telegram.py").read_text()
GW = (ROOT / "connectors/telegram/bin/file-gateway.py").read_text()
SKILL = (ROOT / "connectors/telegram/SKILL.md").read_text()
FB = (ROOT / "connectors/telegram/references/file-bot.md").read_text()

class Versions(unittest.TestCase):
    def test_versions(self):
        self.assertEqual(tg.VERSION, "3.9.55")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.55")
        self.assertIn('RELAY_VERSION = "3.9.55"',
                      (ROOT / "connectors/telegram/server-relay/src/lib/config.ts").read_text())
        self.assertIn("v3.9.55", SKILL)

class GatewayUpload(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        gw.SPOOL_DIR = self.tmp
        gw.OWNER_CHAT_ID = "42"
    def test_chunked_resume_and_duplicate_chunk(self):
        r = gw._upload_init({"chat_id": 42, "upload_id": "up1",
                             "total": 10, "filename": "v.mp4",
                             "method": "sendVideo"})
        self.assertEqual(r["offset"], 0)
        self.assertEqual(gw._upload_chunk("up1", 0, b"12345")["offset"], 5)
        # lost response retry: same chunk again -> duplicate, no growth
        d = gw._upload_chunk("up1", 0, b"12345")
        self.assertTrue(d["duplicate_chunk"]); self.assertEqual(d["offset"], 5)
        # resume from server offset
        self.assertEqual(gw._upload_status("up1")["offset"], 5)
        self.assertEqual(gw._upload_chunk("up1", 5, b"67890")["offset"], 10)
        with self.assertRaises(gw.FetchError):
            gw._upload_chunk("up1", 99, b"x")
    def test_upload_send_video_and_dedupe(self):
        gw._upload_init({"chat_id": 42, "upload_id": "up2", "total": 4,
                         "filename": "v.mp4", "method": "sendVideo"})
        gw._upload_chunk("up2", 0, b"data")
        with mock.patch.object(gw, "_send_media_stream",
                               return_value=({"message_id": 9}, 4, "video", None)) as m:
            r = gw._upload_send({"chat_id": 42, "upload_id": "up2"})
            self.assertEqual(r["sent_as"], "video")
            r2 = gw._upload_send({"chat_id": 42, "upload_id": "up2"})
            self.assertTrue(r2["duplicate"])
            self.assertEqual(m.call_count, 1)  # never resent
    def test_video_fallback_honest(self):
        calls = []
        def fake(chat, cap, fn, ct, total, chunks, op, phase,
                 method="sendDocument", field="document", extra_fields=None):
            calls.append((method, cap))
            list(chunks)
            if method == "sendVideo":
                raise gw.FetchError(422, "telegram error: bad video")
            return {"message_id": 3}, total
        with mock.patch.object(gw, "_send_document_stream", side_effect=fake):
            res, sent, sent_as, reason = gw._send_media_stream(
                "42", "cap", "v.mp4", "video/mp4", 5,
                lambda: iter([b"12345"]), "op", "sending")
        self.assertEqual(sent_as, "document")
        self.assertIn("bad video", reason)
        self.assertEqual([c[0] for c in calls], ["sendVideo", "sendDocument"])
        self.assertIn("به‌صورت سند فرستاده شد", calls[1][1])
    def test_queue_one_at_a_time(self):
        self.assertIn("_LARGE_SEND_SEM = threading.BoundedSemaphore(1)", GW)
        self.assertIn('phase="queued"', GW)
        slot = gw._LargeSlot("op-q")
        slot.__enter__()
        try:
            self.assertFalse(gw._LARGE_SEND_SEM.acquire(timeout=0.1))
        finally:
            slot.__exit__()
        self.assertTrue(gw._LARGE_SEND_SEM.acquire(timeout=0.1))
        gw._LARGE_SEND_SEM.release()

class SkillSide(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        os.environ["TELEGRAM_SKILL_HOME"] = os.path.join(self.tmp, "state")
        os.environ["TELEGRAM_SKILL_FILES_ROOT"] = self.tmp
        tg.BOT_NAME = "main"
    def _file_state(self):
        d = os.path.join(self.tmp, "state", "bots", "file")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "state.json"), "w") as fh:
            json.dump({"allowed_chats": [42], "config": {
                "file_gateway_url": "https://file.example.com:2096",
                "file_gateway_secret": "s" * 32}}, fh)
    def _args(self, path, **kw):
        a = mock.Mock(chat_id="42", file=path, url=None, caption=None,
                      button=None, button_row=None, reply_to=None,
                      thread_id=None, silent=False, operation_id=None,
                      ack_ids=None, ack_upto=None, confirm=True,
                      delete_after_send=False, owner_approval=None,
                      status_task_id=None, as_document=False,
                      duration=None, width=None, height=None,
                      streaming=False)
        for k, v in kw.items():
            setattr(a, k, v)
        return a
    def _big(self, name, size):
        p = os.path.join(self.tmp, name)
        with open(p, "wb") as fh:
            fh.seek(size - 1); fh.write(b"x")
        return p
    def test_gateway_lag_detected(self):
        self.assertTrue(tg._version_tuple("3.9.5") < tg._version_tuple(tg.VERSION))
        self.assertIn("گیت‌وی سرور فایل نسخهٔ قدیمی‌تری داره",
                      tg._gateway_lag_warning_fa({"version": "3.9.5"}))
        self.assertIn("gateway_lag", TG)
    def test_large_video_sent_as_video(self):
        self._file_state()
        p = self._big("movie.mp4", 51 * 1024 * 1024)
        with mock.patch.object(tg, "require_allowed", return_value=42), \
             mock.patch.object(tg, "_maybe_warn_gateway_lag", return_value=False), \
             mock.patch.object(tg, "_gateway_send_file",
                               return_value={"message_id": 7, "sent_as": "video"}) as send, \
             mock.patch.object(tg, "out") as out:
            tg.cmd_send_document(self._args(p))
        self.assertEqual(send.call_args[0][0], "sendVideo")
        self.assertEqual(out.call_args[0][0]["sent_as"], "video")
    def test_large_video_as_document_opt_out(self):
        self._file_state()
        p = self._big("movie2.mp4", 51 * 1024 * 1024)
        with mock.patch.object(tg, "require_allowed", return_value=42), \
             mock.patch.object(tg, "_maybe_warn_gateway_lag", return_value=False), \
             mock.patch.object(tg, "_gateway_send_file",
                               return_value={"message_id": 7}) as send, \
             mock.patch.object(tg, "out"):
            tg.cmd_send_document(self._args(p, as_document=True))
        self.assertEqual(send.call_args[0][0], "sendDocument")
    def test_over_2gb_local_asks_before_upload(self):
        self._file_state()
        p = self._big("huge.bin", tg.FILE_BOT_MAX + 1)
        with mock.patch.object(tg, "require_allowed", return_value=42), \
             mock.patch.object(tg, "_bigfile_ask", return_value=("bid1", 5)) as ask, \
             mock.patch.object(tg, "_gateway_send_file") as send, \
             mock.patch.object(tg, "out") as out:
            tg.cmd_send_document(self._args(p))
        self.assertTrue(ask.called)
        self.assertFalse(send.called)  # nothing uploaded
        self.assertTrue(out.call_args[0][0]["needs_choice"])
    def test_url_probe_over_2gb_asks_no_download(self):
        a = mock.Mock(chat_id="42", url="https://e.example/huge.bin",
                      filename=None, caption=None, ack_ids=None,
                      ack_upto=None, confirm=True)
        probe = {"bytes": tg.FILE_BOT_MAX + 5, "filename": "huge.bin",
                 "over_limit": True, "split_feasible": True,
                 "source": "local-probe"}
        with mock.patch.object(tg, "_require_owner_private_chat",
                               return_value=(42, {})), \
             mock.patch.object(tg, "_local_url_probe", return_value=probe), \
             mock.patch.object(tg, "_bigfile_ask", return_value=("b2", 6)), \
             mock.patch.object(tg, "out") as out:
            tg.cmd_url_probe(a)
        self.assertTrue(out.call_args[0][0]["needs_choice"])
        self.assertFalse(out.call_args[0][0]["downloaded"])
    def test_upload_progress_label(self):
        labels = []
        with mock.patch.object(tg, "_set_status_label",
                               side_effect=lambda t, l: labels.append(l)):
            cb = tg._upload_progress_cb("1:work")
            cb(50_000_000, 100_000_000, "uploading")
        self.assertIn("۵۰٪", labels[0])
        self.assertIn("آپلود می‌کنه", labels[0])
    def test_watchmen_ensure_no_revive_intentional_stop(self):
        os.makedirs(os.path.join(self.tmp, "state"), exist_ok=True)
        pathlib.Path(os.path.join(self.tmp, "state", "watchman.stopped")).write_text("x")
        a = mock.Mock(restart=False, confirm=True, handoff=False)
        with mock.patch.object(tg, "_watch_pid_in", return_value=None), \
             mock.patch.object(tg, "out") as out:
            with self.assertRaises(SystemExit):
                tg.cmd_watchmen_ensure(a)
        self.assertEqual(out.call_args[0][0]["watchmen"]["main"]["action"],
                         "intentionally-stopped")
    def test_docs_rules(self):
        for t in ["url-probe", "watchmen-ensure --restart --handoff --reason update --confirm",
                  "در صف ارساله", "sent_as"]:
            self.assertIn(t, SKILL)
        for t in ["Gateway version lag", "Resumable upload", "Queue (v3.9.13)",
                  "Large video = video"]:
            self.assertIn(t, FB)

if __name__ == "__main__":
    unittest.main()
