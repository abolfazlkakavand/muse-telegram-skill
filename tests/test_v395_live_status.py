"""v3.9.5 live-status fix.

Root cause: an owner download/work message was tagged PLAIN (fast
path, no read_references), status-start was manual only, and the
agent missed it — no live status appeared. Fix: work-like
owner-private messages are never plain (tasks.md + WORK directive,
status-start FIRST parallel with the background watch), the watchman
auto-starts the same `<update_id>:work` status after 6s unacked
(15s for any owner-private message), and ack auto-deletes it unless
cancel was tapped.
"""
import os
import time
import unittest

from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update

OWNER = 111
HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.join(HERE, "..", "connectors", "telegram")


def read(*parts):
    with open(os.path.join(SKILL_DIR, *parts), encoding="utf-8") as fh:
        return fh.read()


def owner_msg(text, **kw):
    m = {"update_id": 10, "chat_id": OWNER, "chat_type": "private",
         "from_owner": True, "text": text}
    m.update(kw)
    return m


class TestWorkDetection(unittest.TestCase):
    def test_persian_work_words(self):
        cases = {
            "اینو دانلود کن https://example.com/app.apk":
                "فایل رو دانلود می‌کنه",
            "فایل رو بفرست": "فایل رو می‌فرسته",
            "این برنامه رو نصب کن": "نصب می‌کنه",
            "یه اسکریپت بساز": "می‌سازه",
            "این باگ رو درست کن": "درستش می‌کنه",
            "درباره‌ش تحقیق کن": "تحقیق می‌کنه",
            "تو اینترنت جستجو کن": "تو وب جستجو می‌کنه",
            "اینو بررسی کن": "بررسی می‌کنه",
            "اسکیل رو آپدیت کن": "به‌روز می‌کنه",
            "این لینک رو ببین": "کار می‌کنه",
        }
        for text, label in cases.items():
            self.assertEqual(tg._work_label(owner_msg(text)), label, text)

    def test_english_work_words_and_bare_url(self):
        self.assertEqual(
            tg._work_label(owner_msg("download this file")),
            "فایل رو دانلود می‌کنه")
        self.assertEqual(
            tg._work_label(owner_msg("please fix the build")),
            "درستش می‌کنه")
        self.assertEqual(
            tg._work_label(owner_msg("https://example.com/x")),
            "کار می‌کنه")
        self.assertEqual(
            tg._work_label(owner_msg("t.me/somechannel")), "کار می‌کنه")

    def test_plain_and_non_owner_never_work(self):
        self.assertIsNone(tg._work_label(owner_msg("سلام، خوبی؟")))
        self.assertIsNone(tg._work_label(owner_msg("مرسی ❤️")))
        self.assertIsNone(tg._work_label(
            owner_msg("دانلود کن", chat_type="supergroup")))
        self.assertIsNone(tg._work_label(
            owner_msg("دانلود کن", from_owner=False)))
        self.assertIsNone(tg._work_label(
            owner_msg("دانلود کن", forward_origin={"type": "channel"})))
        self.assertIsNone(tg._work_label(
            owner_msg("/task", owner_command="task")))


class V395(W):
    def calls(self, method):
        return [b for m, b, _ in self.fake.calls if m == method]

    def deliver(self, text, uid=10):
        self.pair()
        self.fake.updates.append(msg(uid, OWNER, text))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"), res)
        return res

    def backdate(self, uid, seconds):
        with tg.state_lock():
            st = tg.load_state()
            d = st["delivered"][str(uid)]
            d["delivered_at"] = time.time() - seconds
            d["until"] = time.time() + 600
            tg.save_state(st)


class TestWorkWake(V395):
    def test_download_message_is_work_not_plain(self):
        res = self.deliver(
            "اینو دانلود کن https://example.com/app.apk و بفرست")
        self.assertNotIn("PLAIN fast path", res["next"])
        self.assertEqual(res.get("read_references"),
                         ["references/tasks.md"])
        self.assertIn("WORK, not plain", res["next"])
        self.assertIn("FIRST parallel block = background watch + "
                      "status-start --chat-id 111 "
                      "--task-id 10:work "
                      "--label 'فایل رو دانلود می‌کنه' --confirm",
                      res["next"])
        self.assertIn("auto-starts the same status after 6s",
                      res["next"])
        self.assertIn("ack auto-deletes the status", res["next"])

    def test_plain_greeting_stays_plain(self):
        res = self.deliver("سلام")
        self.assertIn("PLAIN fast path", res["next"])
        self.assertNotIn("read_references", res)


class TestAutoStart(V395):
    def test_work_auto_starts_at_6s_once_with_cancel(self):
        self.deliver("اینو دانلود کن https://example.com/app.apk")
        self.backdate(10, 5)
        wait = tg._auto_start_live_statuses()
        self.assertIsNotNone(wait)
        self.assertLessEqual(wait, 1.1)
        self.assertEqual(tg.load_state()["live_statuses"], {})
        self.backdate(10, 7)
        tg._auto_start_live_statuses()
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertTrue(rec["auto"])
        self.assertEqual(rec["state"], "running")
        self.assertEqual(rec["label"], "فایل رو دانلود می‌کنه")
        # No model heartbeat is recorded; since v3.9.6 the running
        # auto status itself extends the lease (capped at 2h).
        self.assertIsNone(rec["model_heartbeat_at"])
        sent = [b for b in self.calls("sendMessage")
                if "میوز داره فایل رو دانلود می‌کنه" in b.get("text", "")]
        self.assertEqual(len(sent), 1)
        self.assertIn("زمان گذشته: ۰۰:۰۷", sent[0]["text"])
        button = sent[0]["reply_markup"]["inline_keyboard"][0][0]
        self.assertEqual(button["callback_data"], "stcancel:10:work")
        # No duplicates on later loops or a late manual start.
        tg._auto_start_live_statuses()
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER),
            "--task-id", "10:work", "--label", "فایل رو دانلود می‌کنه",
            "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["duplicate"])
        sent = [b for b in self.calls("sendMessage")
                if "میوز داره فایل رو دانلود می‌کنه" in b.get("text", "")]
        self.assertEqual(len(sent), 1)

    def test_any_owner_private_auto_starts_at_15s(self):
        self.deliver("سلام، یه سؤال دارم")
        self.backdate(10, 14)
        tg._auto_start_live_statuses()
        self.assertEqual(tg.load_state()["live_statuses"], {})
        self.backdate(10, 16)
        tg._auto_start_live_statuses()
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertEqual(rec["label"], "کار می‌کنه")
        self.assertTrue(rec["auto"])

    def test_acked_message_gets_no_auto_status(self):
        self.deliver("اینو دانلود کن")
        code, res, _ = self.run_cli("ack", "--ids", "10")
        self.assertEqual((code, res["acked"]), (0, 1))
        tg._auto_start_live_statuses()
        self.assertEqual(tg.load_state()["live_statuses"], {})

    def test_cancel_tap_on_auto_status_wakes(self):
        self.deliver("اینو دانلود کن")
        self.backdate(10, 7)
        tg._auto_start_live_statuses()
        mid = tg.load_state()["live_statuses"]["10:work"]["message_id"]
        self.fake.updates.append(cb_update(
            20, OWNER, "stcancel:10:work", sender=OWNER,
            message_id=mid, cb_id="cq-auto-cancel"))
        code, res, _ = self.watch(3)
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "messages")
        wake = res["messages"][0]
        self.assertEqual(wake["live_status_cancel"]["task_id"],
                         "10:work")
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertTrue(rec["cancel_requested"])


class TestAckAutoDelete(V395):
    def start_auto(self):
        self.deliver("اینو دانلود کن")
        self.backdate(10, 7)
        tg._auto_start_live_statuses()
        self.assertIn("10:work", tg.load_state()["live_statuses"])

    def test_ack_deletes_status_without_status_done(self):
        self.start_auto()
        mid = tg.load_state()["live_statuses"]["10:work"]["message_id"]
        code, res, _ = self.run_cli(
            "send", "--chat-id", str(OWNER), "--text", "تمام شد ✅",
            "--ack-ids", "10", "--confirm")
        self.assertEqual(code, 0, res)
        deletes = self.calls("deleteMessage")
        self.assertEqual(len(deletes), 1)
        self.assertEqual(deletes[0]["message_id"], mid)
        self.assertNotIn("10:work", tg.load_state()["live_statuses"])

    def test_ack_keeps_cancel_requested_status(self):
        self.start_auto()
        with tg.state_lock():
            st = tg.load_state()
            rec = st["live_statuses"]["10:work"]
            rec["cancel_requested"] = True
            rec["state"] = "cancel_requested"
            st["live_statuses"]["10:work"] = rec
            tg.save_state(st)
        code, res, _ = self.run_cli("ack", "--ids", "10")
        self.assertEqual(code, 0)
        self.assertEqual(self.calls("deleteMessage"), [])
        self.assertIn("10:work", tg.load_state()["live_statuses"])

    def test_ack_keeps_error_status(self):
        self.start_auto()
        code, res, _ = self.run_cli(
            "status-error", "--task-id", "10:work",
            "--text", "download failed", "--confirm")
        self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("ack", "--ids", "10")
        self.assertEqual(code, 0)
        self.assertEqual(self.calls("deleteMessage"), [])
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertEqual(rec["state"], "error")


class TestDocsAndVersion(unittest.TestCase):
    def test_version_bumped_both(self):
        self.assertEqual(tg.VERSION, "3.9.8")
        self.assertIn('RELAY_VERSION = "3.9.8"',
                      read("server-relay", "server.js"))
        self.assertIn("version 3.9.8", read("SKILL.md"))

    def test_docs_carry_work_rule(self):
        core = read("SKILL.md")
        self.assertIn("A work-like owner message is NEVER plain", core)
        self.assertIn("unacked work auto-starts the same status "
                      "after 6s", core)
        tasks = read("references", "tasks.md")
        self.assertIn("Work messages are never PLAIN", tasks)
        self.assertIn("FIRST, in parallel with the background "
                      "`watch`", tasks)
        self.assertIn("Acking the update auto-deletes its status",
                      tasks)


if __name__ == "__main__":
    unittest.main()


class TestCompletedTombstones(V395):
    def test_ack_tombstones_update_and_status(self):
        self.deliver("اینو دانلود کن")
        self.backdate(10, 7)
        tg._auto_start_live_statuses()
        code, res, _ = self.run_cli("ack", "--ids", "10")
        self.assertEqual(code, 0)
        st = tg.load_state()
        self.assertIn("10", st["completed_updates"])
        self.assertIn("10:work", st["status_tombstones"])
        # completed-check says done; pending/unknown split is honest.
        code, res, _ = self.run_cli("completed-check", "--ids", "10,999")
        self.assertEqual(res["completed"], [10])
        self.assertEqual(res["unknown"], [999])
        # status-start after completion sends nothing new.
        before = len(self.calls("sendMessage"))
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER),
            "--task-id", "10:work", "--label", "کار می‌کنه",
            "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["already_done"])
        self.assertEqual(len(self.calls("sendMessage")), before)
        # status-check reports completed.
        code, res, _ = self.run_cli("status-check",
                                    "--task-id", "10:work")
        self.assertTrue(res["completed"])

    def test_status_done_tombstone_blocks_restart(self):
        self.pair()
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER),
            "--task-id", "10:work", "--label", "کار می‌کنه",
            "--confirm")
        self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("status-done",
                                    "--task-id", "10:work", "--confirm")
        self.assertEqual(code, 0, res)
        before = len(self.calls("sendMessage"))
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER),
            "--task-id", "10:work", "--label", "کار می‌کنه",
            "--confirm")
        self.assertTrue(res["already_done"])
        self.assertEqual(len(self.calls("sendMessage")), before)

    def test_completed_update_never_redelivered(self):
        self.deliver("اینو دانلود کن")
        self.run_cli("ack", "--ids", "10")
        # Simulate a lease redelivery of the same update.
        with tg.state_lock():
            st = tg.load_state()
            st["delivered"]["10"] = {
                "msg": {"update_id": 10, "chat_id": OWNER,
                        "chat_type": "private", "from_owner": True,
                        "text": "اینو دانلود کن"},
                "n": 1, "until": 0, "delivered_at": time.time() - 700}
            tg.save_state(st)
        code, res, _ = self.watch(2)
        self.assertEqual(res["event"], "idle")
        self.assertNotIn("10", tg.load_state()["delivered"])

    def test_file_resend_after_completion_refused(self):
        self.deliver("فایل رو بفرست")
        self.run_cli("ack", "--ids", "10")
        path = os.path.join(self.ws, "app.apk")
        with open(path, "wb") as fh:
            fh.write(b"x" * 1024)
        before = len(self.calls("sendDocument"))
        code, res, _ = self.run_cli(
            "send-document", "--chat-id", str(OWNER), "--file", path,
            "--ack-ids", "10", "--confirm")
        self.assertEqual(code, 0, res)
        self.assertTrue(res["already_completed"])
        self.assertEqual(len(self.calls("sendDocument")), before)


class TestPersianStatusAndTimer(V395):
    def test_timer_refresh_5s_and_persian_text(self):
        self.assertEqual(tg.STATUS_TIMER_REFRESH, 5.0)
        self.pair()
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER),
            "--task-id", "10:work",
            "--label", "فایل رو دانلود می‌کنه (۴۵٪)", "--confirm")
        self.assertEqual(code, 0, res)
        sent = self.calls("sendMessage")[-1]
        self.assertIn("⏳ میوز داره فایل رو دانلود می‌کنه (۴۵٪)…",
                      sent["text"])
        self.assertIn("زمان گذشته: ۰۰:۰۰", sent["text"])
        # Legacy English label displays in Persian.
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER),
            "--task-id", "11:work", "--label", "searching the web",
            "--confirm")
        self.assertEqual(code, 0, res)
        self.assertIn("میوز داره تو وب جستجو می‌کنه",
                      self.calls("sendMessage")[-1]["text"])


class TestFetchSendSkill(V395):
    def test_fetch_send_once_then_duplicate_refused(self):
        from unittest import mock
        self.deliver("اینو دانلود کن https://example.com/app.apk")
        with mock.patch.object(
                tg, "_gateway_fetch_send",
                return_value={"ok": True, "message_id": 55,
                              "bytes": 128_000_000,
                              "filename": "app.apk"}) as fetch:
            code, res, _ = self.run_cli(
                "fetch-send", "--chat-id", str(OWNER),
                "--url", "https://example.com/app.apk",
                "--ack-ids", "10", "--status-task-id", "10:work",
                "--confirm")
            self.assertEqual(code, 0, res)
            self.assertEqual(res["message_id"], 55)
            self.assertEqual(res["via_bot"], "file")
            # Repeat after completion: never re-execute/resend.
            code, res, _ = self.run_cli(
                "fetch-send", "--chat-id", str(OWNER),
                "--url", "https://example.com/app.apk",
                "--ack-ids", "10", "--status-task-id", "10:work",
                "--confirm")
            self.assertEqual(code, 0, res)
            self.assertTrue(res["duplicate"])
            self.assertEqual(fetch.call_count, 1)


class TestGatewayFetchGuards(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "file_gateway", os.path.join(SKILL_DIR, "bin",
                                         "file-gateway.py"))
        cls.gw = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.gw)

    def test_ssrf_guards(self):
        gw = self.gw
        for url in ("http://example.com/app.apk",
                    "https://127.0.0.1/app.apk",
                    "https://10.0.0.5/app.apk",
                    "https://192.168.1.1/app.apk",
                    "https://169.254.169.254/latest/meta-data/",
                    "https://example.com:8443/app.apk",
                    "https://user:pass@example.com/app.apk"):
            with self.assertRaises(gw.FetchError, msg=url):
                gw._validate_public_https(url)

    def test_public_host_validates_to_ip(self):
        from unittest import mock
        gw = self.gw
        infos = [(2, 1, 6, "", ("93.184.216.34", 443))]
        with mock.patch.object(gw.socket, "getaddrinfo",
                               return_value=infos):
            host, ip, path = gw._validate_public_https(
                "https://example.com/app.apk?x=1")
        self.assertEqual((host, ip, path),
                         ("example.com", "93.184.216.34",
                          "/app.apk?x=1"))

    def test_fetch_send_owner_only_and_duplicate(self):
        gw = self.gw
        old = gw.OWNER_CHAT_ID
        try:
            gw.OWNER_CHAT_ID = "111"
            with self.assertRaises(gw.FetchError):
                gw._fetch_send({"chat_id": 999,
                                "url": "https://example.com/a.apk"})
            gw._progress_set("op-done", phase="done",
                             result={"ok": True, "message_id": 7})
            out = gw._fetch_send({"chat_id": 111,
                                  "url": "https://example.com/a.apk",
                                  "operation_id": "op-done"})
            self.assertTrue(out["duplicate"])
            self.assertEqual(out["message_id"], 7)
        finally:
            gw.OWNER_CHAT_ID = old


class TestSpoolRetention(V395):
    def test_vm_spool_expires_and_cap_prunes_oldest_with_warning(self):
        self.pair()
        spool = os.path.join(self.ws, "browser-downloads")
        os.makedirs(spool, exist_ok=True)
        paths = []
        for i in range(3):
            p = os.path.join(spool, f"f{i}.bin")
            with open(p, "wb") as fh:
                fh.write(b"x" * 1000)
            paths.append(p)
            tg._retain_spool_file(p, kind="sent")
        # Not yet expired: all kept.
        tg._spool_tick()
        self.assertTrue(all(os.path.exists(p) for p in paths))
        # Cap exceeded (test cap): warn owner, prune oldest first.
        old_cap = tg.SPOOL_CAP_BYTES
        try:
            tg.SPOOL_CAP_BYTES = 1500
            tg._spool_tick()
        finally:
            tg.SPOOL_CAP_BYTES = old_cap
        self.assertFalse(os.path.exists(paths[0]))
        self.assertFalse(os.path.exists(paths[1]))
        self.assertTrue(os.path.exists(paths[2]))
        warns = [b for b in self.calls("sendMessage")
                 if "spool" in b.get("text", "")]
        self.assertTrue(warns)
        # Expiry: verified deleted from disk.
        tg._spool_tick(now=time.time() + 601)
        self.assertFalse(os.path.exists(paths[2]))
        self.assertEqual(tg.load_state()["spool_retention"], [])

    def test_gateway_spool_expiry_cap_and_no_mid_send_prune(self):
        import tempfile
        gw = TestGatewayFetchGuards.gw
        old_dir, old_cap, old_owner = gw.SPOOL_DIR, gw.SPOOL_CAP_BYTES, \
            gw.OWNER_CHAT_ID
        try:
            gw.SPOOL_DIR = tempfile.mkdtemp()
            gw.OWNER_CHAT_ID = "111"
            now = time.time()
            for i, state in enumerate(("sent", "partial", "sending")):
                op = f"op{i}"
                data_path, _ = gw._spool_paths(op)
                os.makedirs(gw.SPOOL_DIR, exist_ok=True)
                with open(data_path, "wb") as fh:
                    fh.write(b"x" * 1000)
                gw._spool_write_meta(op, {
                    "operation_id": op, "chat_id": "111",
                    "url_sha256": str(i), "state": state,
                    "created_at": now - 100 + i,
                    "finished_at": now - 100 + i,
                    "expires_at": now - 1 if i == 0 else now + 600,
                    "bytes": 1000, "total": 1000,
                    "filename": "a.bin",
                    "ctype": "application/octet-stream"})
            # Expired sent file deleted; partial + in-progress kept.
            gw._spool_prune(now=now)
            self.assertFalse(os.path.exists(
                gw._spool_paths("op0")[0]))
            self.assertTrue(os.path.exists(gw._spool_paths("op1")[0]))
            self.assertTrue(os.path.exists(gw._spool_paths("op2")[0]))
            # Over cap: oldest finished pruned, in-progress never.
            gw.SPOOL_CAP_BYTES = 1500
            gw._spool_prune(now=now)
            self.assertFalse(os.path.exists(
                gw._spool_paths("op1")[0]))
            self.assertTrue(os.path.exists(gw._spool_paths("op2")[0]))
        finally:
            gw.SPOOL_DIR, gw.SPOOL_CAP_BYTES, gw.OWNER_CHAT_ID = \
                old_dir, old_cap, old_owner


class TestKeptItemsPresent(V395):
    def test_rich_code_block_language_preserved(self):
        self.pair()
        text = "# گزارش\n\n```bash\ngit pull\n```\n"
        code, res, _ = self.run_cli(
            "send-rich", "--chat-id", str(OWNER), "--text", text,
            "--confirm")
        self.assertEqual(code, 0, res)
        body = self.calls("sendRichMessage")[0]
        self.assertIn("```bash\ngit pull\n```",
                      body["rich_message"]["markdown"])
        # Classic path: language class = title/coloring/tap-to-copy.
        html = tg.md_to_html("```bash\ngit pull\n```")
        self.assertIn('<pre><code class="language-bash">', html)

    def test_kept_items_documented(self):
        import pathlib
        root = pathlib.Path(SKILL_DIR)
        browser = (root / "references" / "browser.md").read_text()
        self.assertIn("Re-entering after leaving to chat", browser)
        self.assertIn("Notte", browser)
        commands = (root / "references" / "commands.md").read_text()
        self.assertIn("Rich code blocks (owner rule)", commands)
        self.assertIn("COPY button", commands)
        tasks = (root / "references" / "tasks.md").read_text()
        self.assertIn("زمان گذشته", tasks)          # timer
        self.assertIn("Live logs", tasks)           # log
        update = (root / "references" / "update-data.md").read_text()
        self.assertIn("Balanced update report", update)
