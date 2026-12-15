import importlib.util, os
from unittest import mock
from test_file_bot import FileBot, tg, ROOT

spec = importlib.util.spec_from_file_location(
    "file_gateway", os.path.join(ROOT, "bin", "file-gateway.py"))
gw = importlib.util.module_from_spec(spec); spec.loader.exec_module(gw)


class TestStage3(FileBot):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.52")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.52")

    def _send(self, p, send_mock, **kw):
        with mock.patch.object(tg, "require_allowed", return_value=42), \
             mock.patch.object(tg, "_gateway_send_file", send_mock), \
             mock.patch.object(tg, "_maybe_warn_gateway_lag"), \
             mock.patch.object(tg, "out") as out:
            tg.cmd_send_document(self._args(p, status_task_id=None, **kw))
        return out.call_args[0][0]

    def test_auto_operation_id_dedupes_exact_retry(self):
        self._file_state(); p = self._big()
        send = mock.Mock(return_value={"message_id": 7})
        first = self._send(p, send)
        second = self._send(p, send)
        self.assertEqual(send.call_count, 1)
        self.assertTrue(second.get("duplicate"))
        self.assertEqual(second["message_id"], 7)
        self.assertFalse(first.get("duplicate"))

    def test_same_file_new_caption_is_distinct_upload(self):
        self._file_state(); p = self._big()
        send = mock.Mock(return_value={"message_id": 7})
        self._send(p, send, caption="one")
        self._send(p, send, caption="two")
        self.assertEqual(send.call_count, 2)
        ids = [c.kwargs["upload_id"] for c in send.call_args_list]
        self.assertNotEqual(ids[0], ids[1])

    def test_definite_gateway_error_releases_ledger(self):
        self._file_state(); p = self._big()
        bad = mock.Mock(side_effect=tg.CliError(
            "gateway error", 1, extra={"error_code": 413,
                                       "gateway_http": 413}))
        with self.assertRaises(tg.CliError):
            self._send(p, bad)
        self.assertEqual(tg.load_state()["operation_ledger"], {})
        ok = mock.Mock(return_value={"message_id": 9})
        self.assertEqual(self._send(p, ok)["message_id"], 9)

    def test_unknown_outcome_resumes_not_wedges(self):
        self._file_state(); p = self._big()
        bad = mock.Mock(side_effect=tg.CliError("gateway unreachable", 1))
        with self.assertRaises(tg.CliError):
            self._send(p, bad)
        ledger = tg.load_state()["operation_ledger"]
        self.assertEqual([r["status"] for r in ledger.values()],
                         ["started"])
        # Exact retry resumes the started record (gateway dedupes by
        # upload_id) instead of failing forever on "already started".
        ok = mock.Mock(return_value={"message_id": 9,
                                     "duplicate": True})
        self.assertEqual(self._send(p, ok)["message_id"], 9)

    def _cancel_state(self, task="t1"):
        with tg.state_lock():
            st = tg.load_state()
            st.setdefault("live_statuses", {})[task] = {
                "chat_id": 42, "owner_id": 42, "label": "x",
                "state": "cancel_requested", "started_at": 1.0,
                "updated_at": 1.0, "cancel_requested": True}
            tg.save_state(st)

    def test_cancel_during_chunked_upload(self):
        p = self._big(size=1024)
        self._cancel_state()
        with mock.patch.object(tg, "_gateway_json",
                               return_value={"ok": True,
                                             "offset": 0}) as gj:
            with self.assertRaises(tg.CliError) as cm:
                tg._gateway_chunked_send(
                    "sendDocument", {"chat_id": 42}, p, "big.bin",
                    1024, 0, "up-test", task_id="t1")
        self.assertTrue(cm.exception.extra.get("cancelled"))
        gj.assert_not_called()  # stopped before any upload

    def test_cancel_before_final_send_notifies_gateway(self):
        p = self._big(size=1024)
        calls = []
        def fake_json(path, body, timeout=60.0):
            calls.append(path)
            if path == "/upload-init":
                return {"ok": True, "offset": 1024}
            return {"ok": True}
        # Cancel lands after upload completes, before upload-send.
        orig = tg._cancel_requested
        seq = iter([False, True])
        with mock.patch.object(tg, "_gateway_json", fake_json), \
             mock.patch.object(tg, "_cancel_requested",
                               side_effect=lambda t: next(seq, True)):
            with self.assertRaises(tg.CliError) as cm:
                tg._gateway_chunked_send(
                    "sendDocument", {"chat_id": 42}, p, "big.bin",
                    1024, 0, "up-test2", task_id="t1")
        self.assertTrue(cm.exception.extra.get("cancelled"))
        self.assertNotIn("/upload-send", calls)

    def test_fetch_definite_error_releases_ledger(self):
        a = mock.Mock(chat_id="42", url="https://example.com/f.bin",
                      filename=None, caption=None, ack_ids=None,
                      ack_upto=None, confirm=True, operation_id=None,
                      status_task_id=None, owner_approval=None)
        bad = tg.CliError("gateway fetch-send failed: nope", 1,
                          extra={"definite": True, "error_code": 502})
        with mock.patch.object(tg, "_require_owner_private_chat",
                               return_value=(42, {})), \
             mock.patch.object(tg, "_gateway_fetch_probe",
                               return_value=None), \
             mock.patch.object(tg, "_maybe_warn_gateway_lag"), \
             mock.patch.object(tg, "_gateway_fetch_send",
                               side_effect=bad):
            with self.assertRaises(tg.CliError):
                tg.cmd_fetch_send(a)
        self.assertEqual(tg.load_state()["operation_ledger"], {})

    def test_gateway_preserves_precancel(self):
        gw.SPOOL_DIR = os.path.join(self.tmp, "spool")
        gw.OWNER_CHAT_ID = "42"
        meta = {"upload_id": "up-pre", "chat_id": "42", "total": 3,
                "filename": "f.bin", "ctype": "application/octet-stream",
                "caption": "", "method": "sendDocument",
                "state": "complete", "message_id": None}
        gw._upload_write_meta(meta)
        dp, _ = gw._upload_paths("up-pre")
        with open(dp, "wb") as fh: fh.write(b"abc")
        gw._progress_set("upload:up-pre", cancel_requested=True)
        with self.assertRaises(gw.FetchError) as cm:
            gw._upload_send({"chat_id": "42", "upload_id": "up-pre"})
        self.assertEqual(cm.exception.code, 499)
        self.assertEqual(gw._upload_meta("up-pre")["state"],
                         "cancelled")
