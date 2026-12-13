"""Phase B: network/Bot API, files/CLI, lease --upto, buttons, monotonic & >1MB
(items 16, 17, 23, 25, 27)."""
import io
import os
from unittest import mock

from test_telegram import tg, msg
from test_watch import W


class TestNetworkAndBotAPI(W):                             # item 16
    def test_429_none_retry_after_and_long_retry_after_in_watch(self):
        self.pair()
        # retry_after: None must not raise TypeError
        self.fake.fail["sendMessage"] = [(429, {
            "ok": False, "error_code": 429, "description": "slow",
            "parameters": {"retry_after": None}})]
        code, *_ = self.run_cli("send", "--chat-id", "111", "--text", "ok", "--confirm")
        self.assertEqual(code, 0)

        # retry_after > 20 fails api() immediately with retry_after in extra,
        # and cmd_watch sleeps that exact duration
        self.fake.fail["getUpdates"] = [(429, {
            "ok": False, "error_code": 429, "description": "slow",
            "parameters": {"retry_after": 35}})]
        slept = []
        with mock.patch.object(tg.time, "sleep", side_effect=lambda s: slept.append(s)):
            code, res, _ = self.watch(2)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(sum(slept), 35)

    def test_batch_wait_loops_until_quiet_and_caps_at_ten_seconds(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        self.fake.script = [
            [msg(10, 111, "one")],
            [msg(11, 111, "two")],
            [msg(12, 111, "three")],
            [],
        ]
        _, res, _ = self.watch()
        self.assertEqual(res["ack_ids"], [10, 11, 12])

        # Continuous stream is capped at 10 seconds
        now = [100.0]
        seq = {"n": 20}

        def endless_updates(b):
            seq["n"] += 1
            now[0] += 4.0
            return [msg(seq["n"], 111, f"m{seq['n']}")]

        self.fake.script = None
        self.fake.m_getUpdates = endless_updates
        with mock.patch.object(tg.time, "monotonic", side_effect=lambda: now[0]):
            _, res2, _ = self.watch()
        self.assertEqual(res2["event"], "messages")
        self.assertLessEqual(len(res2["messages"]), 4)

    def test_no_typing_or_react_when_batch_contains_stop(self):
        self.pair()
        self.run_cli("config", "set", "ack", "react")
        c0 = len(self.fake.calls)
        self.fake.updates += [msg(10, 111, "hello"), msg(11, 111, "/stop")]
        _, res, _ = self.watch(3)
        self.assertEqual(res["event"], "stopped")
        after = [m for m, _, _ in self.fake.calls[c0:]]
        self.assertNotIn("sendChatAction", after)
        self.assertNotIn("setMessageReaction", after)

    def test_gif_animation_and_document_same_file_id_is_deduplicated(self):
        self.pair()
        gif = {"file_id": "GIF1", "file_name": "cat.mp4", "mime_type": "video/mp4", "file_size": 9}
        self.fake.updates.append(msg(10, 111, "", animation=gif, document=gif))
        _, r, _ = self.run_cli("poll")
        atts = r["messages"][0]["attachments"]
        self.assertEqual(len(atts), 1)
        self.assertEqual((atts[0]["type"], atts[0]["file_id"]), ("animation", "GIF1"))

    def test_migrate_to_chat_id_moves_chat_owner_delivered_and_files(self):
        self.pair(chat=-100, uid=1, sender=42)
        self.fake.updates.append(msg(
            10, -100, "/muse doc", sender=42,
            document={"file_id": "F1", "file_name": "a.pdf", "file_size": 5}))
        self.watch()
        mig = msg(11, -100, "", sender=42, migrate_to_chat_id=-100999)
        mig["message"].pop("text")
        self.fake.updates.append(mig)
        self.watch()
        st = tg.load_state()
        self.assertEqual(st["allowed_chats"], [-100999])
        self.assertEqual(st["owner_of"], {"-100999": 42})
        self.assertEqual(st["delivered"]["10"]["msg"]["chat_id"], -100999)
        self.assertEqual(st["seen_files"]["F1"]["chat_id"], -100999)
        # New message in migrated supergroup is delivered
        self.fake.updates.append(msg(12, -100999, "/muse after migration", sender=42))
        _, res, _ = self.watch()
        self.assertEqual(res["messages"][-1]["text"], "/muse after migration")

    def test_edit_falls_back_to_plain_on_parse_entities_error(self):
        self.pair()
        self.fake.fail["editMessageText"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: can't parse entities"})]
        code, res, _ = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "5",
            "--text", "<b>broken", "--format", "html", "--confirm")
        self.assertEqual((code, res["parse_fallback"]), (0, True))
        edit_calls = [b for m, b, _ in self.fake.calls if m == "editMessageText"]
        self.assertNotIn("parse_mode", edit_calls[-1])

    def test_webhook_info_scrubs_last_error_message(self):
        raw_tok = "123456789:AAH0123456789abcdefGHIJKLMNOPQRSTUV"
        self.fake.m_getWebhookInfo = lambda b: {
            "url": "https://example.com/hook",
            "pending_update_count": 0,
            "last_error_message": f"failed calling https://x/{raw_tok}",
        }
        code, res, _ = self.run_cli("webhook-info")
        self.assertEqual(code, 0)
        self.assertNotIn(raw_tok, res["last_error_message"])
        self.assertIn("[redacted]", res["last_error_message"])


class TestFilesTextAndCLI(W):                              # item 17
    def test_split_text_never_produces_empty_or_tab_only_chunks(self):
        chunks = tg.split_text("   \t\t" + "a" * 50 + "\t" * 30 + "b" * 50, limit=60)
        self.assertTrue(all(c.strip() for c in chunks), chunks)
        self.assertEqual(len(chunks), 2)

    def test_send_confirm_preview_includes_button_labels_and_urls(self):
        self.pair()
        code, res, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", "hi",
            "--button", "Docs|https://example.com/docs")
        self.assertEqual(code, 3)
        self.assertEqual(res["preview"]["buttons"],
                         [{"label": "Docs", "url": "https://example.com/docs"}])

    def test_safe_file_blocks_secret_directory_names(self):
        self.pair()
        p = os.path.join(self.ws, "secrets", "report.txt")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as fh:
            fh.write("data")
        code, _, err = self.run_cli(
            "send-document", "--chat-id", "111", "--file", p, "--confirm")
        self.assertEqual(code, 4)
        self.assertIn("secret", err["error"])

    def test_download_unique_0600_meta_size_and_path_validation(self):
        self.pair()
        self.fake.updates.append(msg(
            10, 111, "", document={"file_id": "D1", "file_name": "a.jpg"}))
        self.run_cli("poll")
        self.fake.files["photos/file_1.jpg"] = b"IMG"

        # Two downloads in the same second produce distinct 0600 files
        with mock.patch.object(tg.time, "time", return_value=1_700_000_000.0):
            c1, d1, _ = self.run_cli("download", "--file-id", "D1")
            c2, d2, _ = self.run_cli("download", "--file-id", "D1")
        self.assertEqual((c1, c2), (0, 0))
        self.assertNotEqual(d1["path"], d2["path"])
        self.assertEqual(os.stat(d1["path"]).st_mode & 0o777, 0o600)

        # meta.file_size > 20 MB rejected before fetching file bytes
        self.fake.m_getFile = lambda b: {
            "file_path": "photos/big.bin", "file_size": tg.DOWNLOAD_MAX + 1}
        code, _, err = self.run_cli("download", "--file-id", "D1")
        self.assertEqual(code, 2)
        self.assertIn("20 MB", err["error"])

        # Bad file_path patterns rejected; nested relative path accepted
        for bad_path in ("/etc/passwd", "a/../b", "./a.jpg", "a//b.jpg"):
            self.fake.m_getFile = lambda b, bp=bad_path: {"file_path": bp}
            self.assertEqual(self.run_cli("download", "--file-id", "D1")[0], 1, bad_path)
        self.fake.m_getFile = lambda b: {"file_path": "nested/dir/ok.jpg"}
        self.fake.files["nested/dir/ok.jpg"] = b"OK"
        self.assertEqual(self.run_cli("download", "--file-id", "D1")[0], 0)

    def test_temp_files_cleaned_up_on_write_failure(self):
        sdir = tg.state_dir()
        with mock.patch.object(tg.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                tg._write_json_file(tg.spath("x.json"), {"a": 1})
            with mock.patch("sys.stdin", io.StringIO("note")):
                with self.assertRaises(OSError):
                    self.run_cli("memory", "write")
            tg.log_event("x")
        leftovers = [f for f in os.listdir(sdir)
                     if f.startswith((".tmp.", ".mem.", ".events."))]
        self.assertEqual(leftovers, [])

    def test_rotate_begin_sets_rotating_before_kill_and_resets_if_watchman_survives(self):
        observed = []

        def fake_kill(pid):
            observed.append(tg.load_state()["session"]["rotating_until"])
            return None

        # Phase 4 item 2: rotate-begin needs the owner's confirmation first.
        self.run_cli("session", "set-rotation-prompt", "--state", "confirmed")
        with mock.patch.object(tg, "_watch_pid", return_value=4242), \
                mock.patch.object(tg, "_kill_watch", side_effect=fake_kill):
            _, res, _ = self.run_cli("session", "rotate-begin")
        self.assertTrue(observed and observed[0] > 0)
        self.assertTrue(res["watchman_still_running"])
        self.assertEqual(tg.load_state()["session"]["rotating_until"], 0)

    def test_stop_reports_still_running_and_fails_when_watchman_cannot_be_killed(self):
        with mock.patch.object(tg, "_watch_pid", return_value=4242), \
                mock.patch.object(tg, "_kill_watch", return_value=None):
            code, res, _ = self.run_cli("stop")
        self.assertEqual((code, res["ok"], res["still_running"]), (1, False, True))

    def test_session_handoff_uses_absolute_path_and_conditional_watchdog(self):
        _, res, _ = self.run_cli("session", "handoff")
        self.assertIn(os.path.abspath(tg.__file__), res["message"])
        self.assertIn("If a watchdog hook exists", res["message"])


class TestLeaseUptoScope(W):                               # item 23
    def test_lease_upto_only_extends_same_batch_and_validates_bounds(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=222, uid=2)
        base = 1_700_000_000.0
        with mock.patch.object(tg.time, "time", return_value=base):
            self.fake.updates += [msg(10, 111, "c1"), msg(11, 222, "c2")]
            self.watch()
        with mock.patch.object(tg.time, "time", return_value=base + 500):
            code, res, _ = self.run_cli("lease", "--upto", "11")
        self.assertEqual((code, res["extended"]), (0, 1))
        st = tg.load_state()
        self.assertEqual(st["delivered"]["10"]["until"], base + 600)
        self.assertEqual(st["delivered"]["11"]["until"], base + 1100)
        # Out-of-bounds --upto is refused with exit code 2
        self.assertEqual(self.run_cli("lease", "--upto", "999999")[0], 2)


class TestButtonsValidation(W):                            # item 25
    def test_buttons_rejects_empty_host_spaces_newlines_and_cleans_label(self):
        self.pair()
        for bad in ("A|https://", "A|https://exa mple.com", "A|https://a.com\nb"):
            code, *_ = self.run_cli(
                "send", "--chat-id", "111", "--text", "x", "--button", bad, "--confirm")
            self.assertEqual(code, 2, bad)
        code, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "x",
            "--button", "Do\x00\u202ecs|https://example.com", "--confirm")
        self.assertEqual(code, 0)
        self.assertEqual(
            self.fake.sent[-1]["reply_markup"]["inline_keyboard"][0][0]["text"], "Docs")


class TestMonotonicAndLargeText(W):                        # item 27
    def test_pair_wait_uses_monotonic_clock(self):
        _, res, _ = self.run_cli("pair")
        mono = [100.0]

        def adv(s):
            mono[0] += s

        with mock.patch.object(tg, "_watch_pid", return_value=4242), \
                mock.patch.object(tg.time, "monotonic", side_effect=lambda: mono[0]), \
                mock.patch.object(tg.time, "time", return_value=1.0), \
                mock.patch.object(tg.time, "sleep", side_effect=adv):
            code, r, _ = self.run_cli("pair-wait", "--seconds", "4")
        self.assertEqual((code, r["paired"]), (1, False))
        self.assertGreaterEqual(mono[0], 104.0)

    def test_send_rejects_text_over_one_megabyte_instead_of_truncating(self):
        self.pair()
        big = "a" * (10 ** 6 + 10)
        with mock.patch("sys.stdin", io.StringIO(big)):
            code, _, err = self.run_cli(
                "send", "--chat-id", "111", "--text", "-", "--confirm")
        self.assertEqual(code, 2)
        self.assertIn("1 MB", err["error"])
        self.assertEqual(len(self.fake.sent), 1)             # only "Paired." was sent
