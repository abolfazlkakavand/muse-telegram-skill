"""v3.8.5 fixes: usage reset-wake ensure + native alerts, lease
heartbeat, native /checkupdate, native skill-alarm buttons, panel
fast-check basis, wake envelope shrink, read_references routing,
doctor manifest check."""
import json
import os
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from test_telegram import tg, msg, Base
from test_watch import W
from test_c1_callbacks_menu import cb_update

OWNER = 111


def texts(fake):
    return [s.get("text") or "" for s in fake.sent]


class TestRoutingAndWakeSize(W):
    def test_plain_owner_message_has_no_read_references(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        self.assertNotIn("read_references", res)
        self.assertNotIn("count", res)
        self.assertNotIn("ack_upto", res)
        self.assertNotIn("lease_seconds", res)  # default 600 omitted
        self.assertNotIn("should_warn", res["session"])
        self.assertNotIn("should_rotate", res["session"])
        self.assertIn("handled", res["session"])
        # Wake size budget: a plain one-message wake stays small.
        self.assertLess(len(json.dumps(res, ensure_ascii=False)), 1200)

    def test_browser_command_routes_to_browser_reference(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "/browser"))
        _, res, _ = self.watch()
        self.assertEqual(res.get("read_references"),
                         ["references/browser.md"])

    def test_alarms_command_routes_to_alarms_reference(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "/alarms"))
        _, res, _ = self.watch()
        self.assertEqual(res.get("read_references"),
                         ["references/alarms.md"])

    def test_callback_wake_text_is_label_only(self):
        self.pair()
        kb = [[{"text": "Option A", "callback_data": "pick_a"}]]
        self.fake.updates.append(
            cb_update(10, OWNER, "pick_a", buttons=kb, cb_id="cq-10"))
        _, res, _ = self.watch()
        m = res["messages"][0]
        self.assertEqual(m["text"], "Option A")
        self.assertEqual(m["message_id"], 50)
        self.assertNotIn("message_id", m["callback"])
        self.assertNotIn("is_bot", json.dumps(m))


class TestCheckupdateNative(W):
    def _mock_release(self, version):
        return mock.patch.object(
            tg, "_fetch_latest_release",
            return_value={"version": version, "tag": "v" + version,
                          "html_url": "https://example.com/r",
                          "notes": "", "zipball_url": "https://example.com/z"})

    def test_owner_tap_is_native_no_wake_up_to_date(self):
        self.pair()
        with self._mock_release(tg.VERSION):
            self.fake.updates.append(msg(10, OWNER, "/checkupdate"))
            code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(tg.load_state()["delivered"], {})
        sent = texts(self.fake)
        self.assertTrue(any("دارم بررسی می‌کنم" in t for t in sent))
        self.assertTrue(any("آخرین نسخه نصبه" in t
                            and tg.VERSION in t for t in sent))

    def test_second_tap_within_30s_is_coalesced(self):
        self.pair()
        with self._mock_release(tg.VERSION) as fetch:
            self.fake.updates.append(msg(10, OWNER, "/checkupdate"))
            self.watch()
            self.fake.updates.append(msg(11, OWNER, "/checkupdate"))
            _, res, _ = self.watch()
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(res["event"], "idle")
        self.assertTrue(any("همین چند ثانیه پیش بررسی کردم" in t
                            for t in texts(self.fake)))

    def test_failed_check_is_honest(self):
        self.pair()
        with mock.patch.object(
                tg, "_fetch_latest_release",
                side_effect=tg.CliError("offline", 1)):
            self.fake.updates.append(msg(10, OWNER, "/checkupdate"))
            _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertTrue(any("بررسی نسخه انجام نشد" in t
                            for t in texts(self.fake)))

    def test_group_checkupdate_is_ignored(self):
        self.pair(chat=-100, sender=42)
        with self._mock_release(tg.VERSION) as fetch:
            self.fake.updates.append(
                msg(10, -100, "/checkupdate", sender=42))
            _, res, _ = self.watch()
        self.assertEqual(fetch.call_count, 0)
        self.assertNotIn("messages", res)


class TestSkillAlarmButtonsNative(W):
    def _add_alarm(self, sid="a1b2c3d4"):
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["timezone"] = "Asia/Tehran"
            st["schedules"] = [{
                "id": sid, "kind": "daily", "mode": "text",
                "chat_id": OWNER, "text": "دارو بخور",
                "next_run": time.time() + 3600, "spec": "09:00",
                "time_hm": "09:00",
                "fired_at": None, "telegram_delivery": False}]
            tg.save_state(st)
        return sid

    def _tap(self, uid, data, chat=OWNER, sender=None):
        self.fake.updates.append(
            cb_update(uid, chat, data, sender=sender,
                      cb_id=f"cq-{uid}"))
        return self.watch()

    def test_detail_button_is_native_with_markup(self):
        self.pair()
        sid = self._add_alarm()
        _, res, _ = self._tap(10, f"sa:{sid}")
        self.assertEqual(res["event"], "idle")
        detail = [s for s in self.fake.sent
                  if "دارو بخور" in (s.get("text") or "")]
        self.assertEqual(len(detail), 1)
        datas = [b["callback_data"]
                 for row in detail[0]["reply_markup"]["inline_keyboard"]
                 for b in row]
        self.assertEqual(datas, [f"tgf:{sid}", f"sa_del:{sid}",
                                 f"sa_edit:{sid}"])

    def test_delete_button_deletes_and_confirms_once(self):
        self.pair()
        sid = self._add_alarm()
        _, res, _ = self._tap(10, f"sa_del:{sid}")
        self.assertEqual(res["event"], "idle")
        self.assertEqual(tg.load_state()["schedules"], [])
        self.assertEqual(
            texts(self.fake).count("آلارم حذف شد."), 1)
        # Same update redelivered: ledger stops a second confirm.
        _, res, _ = self._tap(10, f"sa_del:{sid}")
        self.assertEqual(
            texts(self.fake).count("آلارم حذف شد."), 1)

    def test_edit_button_asks_natively_then_change_wakes(self):
        self.pair()
        sid = self._add_alarm()
        _, res, _ = self._tap(10, f"sa_edit:{sid}")
        self.assertEqual(res["event"], "idle")
        self.assertIn("تغییراتت را بنویس", texts(self.fake))
        self.assertTrue(tg.load_state().get("alarm_edit_pending"))
        self.fake.updates.append(msg(11, OWNER, "ساعت ۱۰ بشه"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        self.assertEqual(res["messages"][0].get("owner_command"),
                         "alarm_edit")
        self.assertEqual(res.get("read_references"),
                         ["references/alarms.md"])

    def test_stale_and_non_owner_taps_are_silent(self):
        self.pair()
        sid = self._add_alarm()
        _, res, _ = self._tap(10, "sa:deadbeef")
        self.assertEqual(res["event"], "idle")
        _, res, _ = self._tap(11, f"sa_del:{sid}", sender=999)
        self.assertEqual(res["event"], "idle")
        self.assertEqual(len(tg.load_state()["schedules"]), 1)
        self.assertNotIn("آلارم حذف شد.", texts(self.fake))


class TestUsageResetWake(Base):
    def _setup_owner_tz(self):
        self.pair()
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["timezone"] = "Asia/Tehran"
            tg.save_state(st)

    def _record(self, reset, weekly=10, op=None):
        argv = ["usage", "record", "--weekly-pct", str(weekly),
                "--weekly-reset", reset, "--token-pct", "0",
                "--tokens-left", "18B tokens left"]
        if op:
            argv += ["--operation-id", op]
        code, res, _ = self.run_cli(*argv)
        self.assertEqual(code, 0, res)
        return res

    def _reset_wakes(self):
        return [sc for sc in tg.load_state()["schedules"]
                if sc.get("text") == tg.USAGE_RESET_WAKE_TEXT]

    def _future(self, days=3):
        dt = datetime.now(timezone.utc) + timedelta(days=days)
        return dt.strftime("%Y-%m-%dT%H:%M")

    def test_ensure_dedupe_and_replace(self):
        self._setup_owner_tz()
        r1 = self._future(3)
        res = self._record(r1)
        self.assertTrue(res["reset_wake"]["ensured"])
        wakes = self._reset_wakes()
        self.assertEqual(len(wakes), 1)
        self.assertEqual(wakes[0]["chat_id"], OWNER)
        self.assertEqual(wakes[0]["mode"], "wake")
        first_id = wakes[0]["id"]
        # Same reset again: still one, same schedule kept.
        res = self._record(r1)
        self.assertTrue(res["reset_wake"]["ensured"])
        self.assertEqual([w["id"] for w in self._reset_wakes()],
                         [first_id])
        # Changed reset: replaced, still exactly one. (A changed
        # reset also fires the reset alert, sent natively.)
        r2 = self._future(10)
        res = self._record(r2)
        self.assertTrue(res["reset_wake"]["ensured"])
        self.assertEqual(len(self._reset_wakes()), 1)
        self.assertEqual(res["alerts_sent"], ["weekly_reset"])
        self.assertEqual(res["alerts_unsent"], [])

    def test_past_reset_ensures_none(self):
        self._setup_owner_tz()
        self._record(self._future(3))
        self.assertEqual(len(self._reset_wakes()), 1)
        past = (datetime.now(timezone.utc)
                - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M")
        res = self._record(past)
        self.assertFalse(res["reset_wake"]["ensured"])
        self.assertEqual(res["reset_wake"]["reason"], "reset_in_past")
        self.assertEqual(self._reset_wakes(), [])

    def test_full_schedules_never_evicts(self):
        self._setup_owner_tz()
        with tg.state_lock():
            st = tg.load_state()
            st["schedules"] = [{
                "id": f"{i:08x}", "kind": "once", "mode": "text",
                "chat_id": OWNER, "text": f"alarm {i}",
                "next_run": time.time() + 3600, "spec": "09:00",
                "fired_at": None}
                for i in range(tg.SCHEDULE_MAX)]
            tg.save_state(st)
        res = self._record(self._future(3))
        self.assertFalse(res["reset_wake"]["ensured"])
        self.assertEqual(res["reset_wake"]["reason"],
                         "schedules_full")
        self.assertEqual(len(tg.load_state()["schedules"]),
                         tg.SCHEDULE_MAX)
        self.assertEqual(self._reset_wakes(), [])

    def test_alert_sent_natively_and_duplicate_never_resends(self):
        self._setup_owner_tz()
        res = self._record(self._future(3), weekly=25, op="u1")
        self.assertEqual(res["alerts"], ["weekly_20"])
        self.assertEqual(res["alerts_sent"], ["weekly_20"])
        sent = [s for s in self.fake.sent
                if s.get("chat_id") == OWNER
                and "٪" in (s.get("text") or "")]
        self.assertEqual(len(sent), 1)
        self.assertIn("۲۵٪", sent[0]["text"])
        res2 = self._record(self._future(3), weekly=25, op="u1")
        self.assertTrue(res2.get("duplicate"))
        self.assertEqual(
            len([s for s in self.fake.sent
                 if s.get("chat_id") == OWNER
                 and "٪" in (s.get("text") or "")]), 1)

    def test_alert_unsent_without_owner_chat(self):
        res = self._record(self._future(3), weekly=25)
        self.assertEqual(res["alerts_sent"], [])
        self.assertEqual(res["alerts_unsent"], ["weekly_20"])
        self.assertFalse(res["reset_wake"]["ensured"])


class TestLeaseHeartbeat(W):
    def _deliver_one(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "کار طولانی"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        return res["messages"][0]["update_id"]

    def _expire_lease(self, delivered_ago=700):
        now = time.time()
        with tg.state_lock():
            st = tg.load_state()
            for d in st["delivered"].values():
                d["until"] = now - 1
                d["delivered_at"] = now - delivered_ago
            tg.save_state(st)
        return now

    def _set_status(self, task_id, heartbeat):
        with tg.state_lock():
            st = tg.load_state()
            st["live_statuses"] = {task_id: {
                "chat_id": OWNER, "owner_id": OWNER,
                "state": "running", "label": "working",
                "message_id": 55, "started_at": time.time(),
                "updated_at": time.time(),
                "last_edit_at": time.time(),
                "model_heartbeat_at": heartbeat}}
            tg.save_state(st)

    def test_fresh_heartbeat_extends_without_redelivery(self):
        uid = self._deliver_one()
        self._set_status(f"{uid}:work", time.time())
        self._expire_lease()
        due, dropped = tg._due()
        self.assertEqual((due, dropped), ([], []))
        d = list(tg.load_state()["delivered"].values())[0]
        self.assertEqual(d["n"], 1)
        self.assertGreater(d["until"], time.time())

    def test_stale_heartbeat_running_status_still_extends(self):
        # v3.9.6: a running live status extends the lease even with
        # a stale (or absent) model heartbeat — long silent work
        # must not be redelivered mid-job. The 2h cap still applies
        # (test_two_hour_cap_blocks_extension below).
        uid = self._deliver_one()
        self._set_status(f"{uid}:work", time.time() - 10000)
        self._expire_lease()
        due, dropped = tg._due()
        self.assertEqual((due, dropped), ([], []))
        d = list(tg.load_state()["delivered"].values())[0]
        self.assertEqual(d["n"], 1)
        self.assertGreater(d["until"], time.time())

    def test_two_hour_cap_blocks_extension(self):
        uid = self._deliver_one()
        self._set_status(f"{uid}:work", time.time())
        self._expire_lease(delivered_ago=3 * 3600)
        due, _ = tg._due()
        self.assertEqual(len(due), 1)

    def test_status_check_sets_heartbeat(self):
        self.pair()
        self._set_status("10:work", None)
        code, res, _ = self.run_cli("status-check",
                                    "--task-id", "10:work")
        self.assertEqual(code, 0, res)
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertIsNotNone(rec["model_heartbeat_at"])


class TestPanelFastExpiry(Base):
    def _configure(self, **panel):
        self.pair()
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["relays"] = [{
                "name": "سرور خودت",
                "relay_url": "https://browser.example.com:2053",
                "secret": "s3cret"}]
            st["config"]["relay_url"] = \
                "https://browser.example.com:2053"
            st["panel"].update(panel)
            tg.save_state(st)

    def _relay(self, pending=False, requested_at=None):
        def _request(st, method, path, data=None, timeout=15.0,
                     relay=None):
            if path == "/panel/refresh-status":
                return 200, {"ok": True, "panel": True,
                             "pending": pending,
                             "requested_at": requested_at}
            return 200, {"ok": True, "panel": True,
                         "version": tg.VERSION}
        return mock.patch.object(tg, "_relay_request",
                                 side_effect=_request)

    def test_recent_push_alone_is_not_fast(self):
        now = time.time()
        self._configure(last_push_at=now, last_attempt_at=now,
                        last_panel_use_at=None,
                        last_refresh_check_at=now)
        with self._relay():
            self.assertIsNone(tg._panel_watch_tick(now=now + 1))

    def test_recent_use_is_fast_until_use_plus_900(self):
        now = time.time()
        self._configure(last_panel_use_at=now,
                        last_refresh_check_at=now)
        with self._relay():
            fast = tg._panel_watch_tick(now=now + 1)
        self.assertEqual(fast, now + tg.PANEL_FAST_WINDOW_SECONDS)

    def test_old_use_expires(self):
        now = time.time()
        self._configure(
            last_panel_use_at=now - tg.PANEL_FAST_WINDOW_SECONDS - 1,
            last_refresh_check_at=now)
        with self._relay():
            self.assertIsNone(tg._panel_watch_tick(now=now))

    def test_ancient_requested_at_is_not_fast(self):
        now = time.time()
        self._configure(last_refresh_check_at=0)
        with self._relay(pending=False,
                         requested_at="2020-01-01T00:00:00Z"):
            self.assertIsNone(tg._panel_watch_tick(now=now))

    def test_pending_refresh_sets_use_and_fast(self):
        now = time.time()
        self._configure(last_refresh_check_at=0,
                        last_panel_use_at=None)
        with self._relay(pending=True):
            fast = tg._panel_watch_tick(now=now)
        self.assertEqual(fast, now + tg.PANEL_FAST_WINDOW_SECONDS)
        self.assertEqual(
            tg.load_state()["panel"]["last_panel_use_at"], now)


class TestDoctorManifest(Base):
    def test_doctor_checks_skill_files(self):
        code, res, _ = self.run_cli("doctor")
        checks = {c["check"]: c for c in res["checks"]}
        self.assertIn("skill files", checks)
        self.assertTrue(checks["skill files"]["ok"],
                        checks["skill files"])


if __name__ == "__main__":
    unittest.main()


class TestRotationRoutingSpeed(W):
    def test_warned_not_due_plain_message_reads_no_reference(self):
        self.pair()
        with tg.state_lock():
            st = tg.load_state()
            st["session"] = {"id": "test1234", "handled": 314, "rotating_until": 0}
            st["rotation_prompt"] = {
                "state": "warned", "prompt_id": "x",
                "warned_at_handled": 313, "remind_at_handled": None,
                "memory_mode": None}
            tg.save_state(st)
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_rotate"])
        self.assertNotIn("should_warn", res["session"])
        self.assertNotIn("read_references", res)
        self.assertNotIn("Rotation", res["next"])
