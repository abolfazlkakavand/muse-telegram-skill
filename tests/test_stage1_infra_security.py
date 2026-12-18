"""Stage 1: version visibility, owner confirmation, idempotency ledger."""
import io
import json
import os
import re
import sys
from unittest import mock

from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")


class TestVersion(W):
    def test_python_and_relay_versions_match(self):
        with open(os.path.join(
                ROOT, "connectors", "telegram", "server-relay",
                "src", "lib", "config.ts"), encoding="utf-8") as fh:
            relay = fh.read()
        m = re.search(r'RELAY_VERSION = "([^"]+)"', relay)
        self.assertIsNotNone(m)
        self.assertEqual(m.group(1), tg.VERSION)
        self.assertEqual(tg.VERSION, "3.9.55")

    def test_doctor_shows_skill_and_relay_version(self):
        self.pair()
        self.put_state(config={"relays": [{
            "name": "srv", "relay_url": "https://browser.example.com:2053",
            "secret": "do-not-print-this-secret"}]})
        health = {"ok": True, "version": tg.VERSION, "chrome": True,
                  "chrome_mode": "headed"}
        with mock.patch.object(tg, "_relay_health", return_value=health):
            code, res, _ = self.run_cli("doctor")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["version"], tg.VERSION)
        self.assertEqual(res["relay_versions"][0]["version"], tg.VERSION)
        self.assertNotIn("do-not-print-this-secret", json.dumps(res))

    def test_doctor_relay_without_version_is_honest(self):
        self.pair()
        self.put_state(config={"relays": [{
            "name": "srv", "relay_url": "https://browser.example.com:2053",
            "secret": "x" * 20}]})
        health = {"ok": True, "version": None, "chrome": True,
                  "chrome_mode": None}
        with mock.patch.object(tg, "_relay_health", return_value=health):
            code, res, _ = self.run_cli("doctor")
        self.assertEqual(code, 5)
        check = [c for c in res["checks"]
                 if c["check"].startswith("relay version")][0]
        self.assertFalse(check["ok"])
        self.assertIn("needs updating", check["detail"])

    def test_doctor_unreachable_relay_is_honest(self):
        self.pair()
        self.put_state(config={"relays": [{
            "name": "srv", "relay_url": "https://browser.example.com:2053",
            "secret": "x" * 20}]})
        with mock.patch.object(
                tg, "_relay_health",
                side_effect=tg.CliError("relay unreachable: down", 5)):
            code, res, _ = self.run_cli("doctor")
        self.assertEqual(code, 5)
        self.assertFalse(res["relay_versions"][0]["reachable"])
        self.assertIn("unreachable", res["relay_versions"][0]["error"])


class TestOwnerConfirmation(W):
    def request_config(self, value="30"):
        return self.run_cli("config", "set", "rotate_after", value,
                            auto_owner_approve=False)

    def tap(self, cid, uid=10, chat=111, sender=None, approve=True):
        data = f"{'ownok' if approve else 'ownno'}:{cid}"
        self.fake.updates.append(cb_update(uid, chat, data, sender=sender))
        return self.watch()

    def test_sensitive_op_asks_owner_and_does_not_run(self):
        self.pair()
        sent_before = len(self.fake.sent)
        code, res, _ = self.request_config()
        self.assertEqual(code, 3)
        self.assertTrue(res["owner_confirmation_required"])
        self.assertEqual(tg.cfg(tg.load_state(), "rotate_after"), 50)
        prompt = self.fake.sent[-1]
        self.assertEqual(prompt["chat_id"], 111)
        self.assertIn("تأیید مالک لازم است", prompt["text"])
        self.assertIn("rotate_after", prompt["text"])
        buttons = prompt["reply_markup"]["inline_keyboard"][0]
        self.assertEqual([b["text"] for b in buttons],
                         ["تأیید می‌کنم ✅", "نه، انجام نده ❌"])
        self.assertEqual(len(self.fake.sent), sent_before + 1)
        # Asking again for the exact same operation reuses the request.
        code2, res2, _ = self.request_config()
        self.assertEqual(code2, 3)
        self.assertEqual(res2["confirmation_id"], res["confirmation_id"])
        self.assertEqual(len(self.fake.sent), sent_before + 1)

    def test_owner_tap_approves_exactly_once(self):
        self.pair()
        _, res, _ = self.request_config()
        cid = res["confirmation_id"]
        code, watch_res, _ = self.tap(cid)
        self.assertEqual((code, watch_res["event"]), (0, "idle"))
        code, res2, _ = self.run_cli(
            "config", "set", "rotate_after", "30",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 0, res2)
        self.assertEqual(tg.cfg(tg.load_state(), "rotate_after"), 30)
        # Replay of the same approval is rejected.
        code, _, err = self.run_cli(
            "config", "set", "rotate_after", "31",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertIn("does not match", err["error"])
        code, _, err = self.run_cli(
            "config", "set", "rotate_after", "30",
            "--owner-approval", cid, auto_owner_approve=False)
        # 30 is now a no-op, so use a different sensitive op for replay:
        self.assertIn(code, (0, 3))

    def test_replay_same_operation_after_change_rejected(self):
        self.pair()
        _, res, _ = self.request_config("30")
        cid = res["confirmation_id"]
        self.tap(cid)
        self.run_cli("config", "set", "rotate_after", "30",
                     "--owner-approval", cid, auto_owner_approve=False)
        self.run_cli("config", "set", "rotate_after", "40")
        code, _, err = self.run_cli(
            "config", "set", "rotate_after", "30",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertIn("already used", err["error"])
        self.assertEqual(tg.cfg(tg.load_state(), "rotate_after"), 40)

    def test_wrong_operation_approval_not_consumed(self):
        self.pair()
        _, res, _ = self.request_config("30")
        cid = res["confirmation_id"]
        self.tap(cid)
        code, _, err = self.run_cli(
            "config", "set", "rotate_after", "31",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertIn("does not match", err["error"])
        code, _, _ = self.run_cli(
            "config", "set", "rotate_after", "30",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 0)

    def test_non_owner_and_group_taps_rejected(self):
        self.pair()
        _, res, _ = self.request_config()
        cid = res["confirmation_id"]
        self.tap(cid, uid=10, sender=999)
        self.assertEqual(
            tg.load_state()["owner_confirmations"][cid]["status"], "pending")
        self.tap(cid, uid=11, chat=-100, sender=111)
        self.assertEqual(
            tg.load_state()["owner_confirmations"][cid]["status"], "pending")
        code, _, _ = self.run_cli(
            "config", "set", "rotate_after", "30",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertEqual(tg.cfg(tg.load_state(), "rotate_after"), 50)

    def test_expired_approval_rejected(self):
        self.pair()
        _, res, _ = self.request_config()
        cid = res["confirmation_id"]
        with tg.state_lock():
            st = tg.load_state()
            st["owner_confirmations"][cid]["expires"] = tg.time.time() - 1
            tg.save_state(st)
        self.tap(cid)
        code, _, err = self.run_cli(
            "config", "set", "rotate_after", "30",
            "--owner-approval", cid, auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertIn("expired", err["error"])

    def test_rejected_tap_blocks_and_does_not_reask(self):
        self.pair()
        _, res, _ = self.request_config()
        cid = res["confirmation_id"]
        self.tap(cid, approve=False)
        sent = len(self.fake.sent)
        code, _, err = self.request_config()
        self.assertEqual(code, 3)
        self.assertIn("rejected", err["error"])
        self.assertEqual(len(self.fake.sent), sent)
        self.assertEqual(tg.cfg(tg.load_state(), "rotate_after"), 50)

    def test_bootstrap_before_pairing_and_noop_config(self):
        code, res, _ = self.run_cli("config", "set", "timezone",
                                    "Asia/Tehran",
                                    auto_owner_approve=False)
        self.assertEqual(code, 0, res)
        self.pair()
        code, res, _ = self.run_cli("config", "set", "rotation_warning",
                                    "true", auto_owner_approve=False)
        self.assertEqual(code, 0)
        self.assertTrue(res["unchanged"])

    def test_no_private_owner_chat_fails_closed_for_memory(self):
        self.pair(chat=-100, sender=42)
        with mock.patch("sys.stdin", io.StringIO("Stable: tea")):
            code, _, err = self.run_cli("memory", "write",
                                        auto_owner_approve=False)
        self.assertEqual(code, 4)
        self.assertIn("no paired owner private chat", err["error"])

    def test_confirm_wait_without_watchman_processes_tap(self):
        self.pair()
        _, res, _ = self.request_config()
        cid = res["confirmation_id"]
        self.fake.updates.append(cb_update(10, 111, f"ownok:{cid}"))
        code, res2, _ = self.run_cli("confirm-wait", "--id", cid,
                                     "--seconds", "5")
        self.assertEqual((code, res2["status"]), (0, "approved"))


class TestIdempotency(W):
    def test_send_redelivery_with_ack_ids_does_not_resend(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hello"))
        self.watch()
        args = ("send", "--chat-id", "111", "--text", "hi",
                "--confirm", "--ack-ids", "10")
        code, res, _ = self.run_cli(*args)
        self.assertEqual(code, 0, res)
        sent = len([c for c in self.fake.calls if c[0] == "sendMessage"])
        code, res2, _ = self.run_cli(*args)
        self.assertEqual(code, 0)
        self.assertTrue(res2["duplicate"])
        self.assertEqual(res2["message_ids"], res["message_ids"])
        self.assertEqual(
            len([c for c in self.fake.calls if c[0] == "sendMessage"]), sent)

    def test_media_redelivery_does_not_resend(self):
        self.pair()
        path = os.path.join(self.ws, "note.txt")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("hello")
        args = ("send-document", "--chat-id", "111", "--file", path,
                "--confirm", "--operation-id", "10:file:1")
        code, res, _ = self.run_cli(*args)
        self.assertEqual(code, 0, res)
        code, res2, _ = self.run_cli(*args)
        self.assertTrue(res2["duplicate"])
        docs = [c for c in self.fake.calls if c[0] == "sendDocument"]
        self.assertEqual(len(docs), 1)

    def test_schedule_add_redelivery_no_duplicate_alarm(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "Asia/Tehran")
        args = ("schedule", "add", "--daily", "08:00", "--text", "wake up",
                "--confirm", "--operation-id", "10:schedule-add:1")
        code, res, _ = self.run_cli(*args)
        self.assertEqual(code, 0, res)
        code, res2, _ = self.run_cli(*args)
        self.assertEqual(code, 0)
        self.assertTrue(res2["duplicate"])
        self.assertEqual(res2["schedule"]["id"], res["schedule"]["id"])
        self.assertEqual(len(tg.load_state()["schedules"]), 1)

    def test_config_redelivery_does_not_reask(self):
        self.pair()
        args = ("config", "set", "rotate_after", "30",
                "--operation-id", "10:config:1")
        code, _, _ = self.run_cli(*args)
        self.assertEqual(code, 0)
        sent = len(self.fake.sent)
        code, res, _ = self.run_cli(*args, auto_owner_approve=False)
        self.assertEqual(code, 0)
        self.assertTrue(res["duplicate"])
        self.assertEqual(len(self.fake.sent), sent)

    def test_browser_post_redelivery_does_not_repeat(self):
        self.pair()
        self.put_state(config={"relays": [{
            "name": "srv", "relay_url": "https://browser.example.com:2053",
            "secret": "x" * 20}]})
        calls = []

        def fake_relay(st, method, path, data=None, timeout=15.0, relay=None):
            calls.append((method, path, data))
            return 200, {"session_id": "s1", "token": "secret-token",
                         "app_url": "https://example.com/app?t=secret"}

        args = ("server-browser", "call", "--method", "POST",
                "--path", "/sessions", "--data", '{"url":"https://e.com"}',
                "--operation-id", "10:browser:1")
        with mock.patch.object(tg, "_relay_request", fake_relay):
            code, res, _ = self.run_cli(*args)
            self.assertEqual(code, 0, res)
            code, res2, _ = self.run_cli(*args)
        self.assertTrue(res2["duplicate"])
        self.assertEqual(len(calls), 1)
        self.assertNotIn("secret-token", json.dumps(res2))

    def test_operation_id_reuse_for_different_action_errors(self):
        self.pair()
        self.run_cli("config", "set", "rotate_after", "30",
                     "--operation-id", "10:config:1")
        code, _, err = self.run_cli("config", "set", "rotate_after", "31",
                                    "--operation-id", "10:config:1")
        self.assertEqual(code, 2)
        self.assertIn("different operation", err["error"])

    def test_started_operation_not_repeated(self):
        self.pair()
        tg._ledger_begin("10:send:1", "send", {"chat_id": 111, "text": "hi",
                                               "format": "plain",
                                               "buttons": [],
                                               "reply_to": None,
                                               "thread_id": None,
                                               "silent": False,
                                               "no_preview": False})
        code, _, err = self.run_cli(
            "send", "--chat-id", "111", "--text", "hi", "--confirm",
            "--operation-id", "10:send:1")
        self.assertEqual(code, 1)
        self.assertIn("outcome is unknown", err["error"])

    def test_ledger_pruning_bounds_completed_keeps_started(self):
        st = tg._blank_state()
        now = tg.time.time()
        for i in range(tg.LEDGER_MAX + 20):
            st["operation_ledger"][f"op{i}"] = {
                "op": "x", "fingerprint": "f", "status": "completed",
                "created": now + i, "updated": now + i, "result": {}}
        st["operation_ledger"]["started-old"] = {
            "op": "x", "fingerprint": "f", "status": "started",
            "created": now - 100, "updated": now - 100, "result": {}}
        tg._prune_ledger(st, now + tg.LEDGER_MAX + 30)
        self.assertLessEqual(len(st["operation_ledger"]), tg.LEDGER_MAX + 1)
        self.assertIn("started-old", st["operation_ledger"])

    def test_skill_alarm_delete_tap_is_native_no_agent_remove(self):
        # v3.8.5: sa_del: deletes in the watchman handler itself
        # (ledger-keyed by update id) and confirms natively; the
        # agent never wakes and never runs schedule remove for it.
        self.pair()
        self.run_cli("config", "set", "timezone", "Asia/Tehran")
        _, res, _ = self.run_cli("schedule", "add", "--daily", "08:00",
                                 "--text", "wake", "--confirm")
        sid = res["schedule"]["id"]
        self.fake.updates.append(cb_update(10, 111, f"sa_del:{sid}"))
        code, watch_res, _ = self.watch()
        self.assertEqual((code, watch_res["event"]), (0, "idle"))
        self.assertEqual(tg.load_state()["schedules"], [])
        self.assertIn("آلارم حذف شد.",
                      [s.get("text") for s in self.fake.sent])
        # A redelivered same tap neither deletes nor confirms again.
        self.fake.updates.append(cb_update(10, 111, f"sa_del:{sid}"))
        self.watch()
        self.assertEqual(
            [s.get("text") for s in self.fake.sent].count(
                "آلارم حذف شد."), 1)
