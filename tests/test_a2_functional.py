"""Phase A, group 2: functional fixes (items 3 to 7)."""
import http.client
import os
import urllib.error
from unittest import mock

from test_telegram import tg, msg
from test_watch import W

ERR502 = {"ok": False, "error_code": 502, "description": "bad gateway"}
ERR409 = {"ok": False, "error_code": 409, "description": "Conflict"}


class TestPairWaitViaWatchman(W):                          # item 3
    def test_succeeds_if_watchman_already_paired_before_pair_wait_started(self):
        _, res, _ = self.run_cli("pair")
        tg._apply([msg(1, 111, f"/pair {res['code']}")])
        self.assertIsNone(tg.load_state()["pair"])
        with mock.patch.object(tg, "_watch_pid", return_value=4242):
            code, r, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual((code, r["ok"], r["paired_chat_ids"], r["via"]),
                         (0, True, [111], "watchman"))

    def test_repairing_a_group_with_the_same_owner_counts_as_success(self):
        self.pair(chat=-100, uid=1, sender=42)
        _, res, _ = self.run_cli("pair")
        fired = []

        def sleeper(_):
            if not fired:
                fired.append(1)
                tg._apply([msg(2, -100, f"/pair {res['code']}", sender=42)])

        with mock.patch.object(tg, "_watch_pid", return_value=4242), \
                mock.patch.object(tg.time, "sleep", side_effect=sleeper):
            code, r, _ = self.run_cli("pair-wait", "--seconds", "10")
        self.assertEqual((code, r["ok"], r["paired_chat_ids"], r["via"]),
                         (0, True, [-100], "watchman"))

    def test_exits_immediately_with_clear_error_when_watchman_dies_mid_wait(self):
        self.run_cli("pair")
        pids = [4242, None]
        sleeps = []

        def watch_pid():
            return pids.pop(0) if pids else None

        def sleeper(sec):
            sleeps.append(sec)

        with mock.patch.object(tg, "_watch_pid", side_effect=watch_pid), \
                mock.patch.object(tg.time, "sleep", side_effect=sleeper):
            code, r, _ = self.run_cli("pair-wait", "--seconds", "60")
        self.assertEqual((code, r["ok"], r["paired"]), (1, False, False))
        self.assertIn("watchman stopped", r["reason"])
        self.assertEqual(len(sleeps), 1)

    def test_revoke_during_pair_wait_is_not_a_false_success(self):
        self.pair(chat=111, uid=1)
        self.run_cli("pair")
        ticks = {"now": 1000.0, "revoked": False}

        def fake_time():
            return ticks["now"]

        def sleeper(sec):
            ticks["now"] += sec
            if not ticks["revoked"]:
                ticks["revoked"] = True
                self.run_cli("revoke", "--chat-id", "111")

        with mock.patch.object(tg, "_watch_pid", return_value=4242), \
                mock.patch.object(tg.time, "time", side_effect=fake_time), \
                mock.patch.object(tg.time, "sleep", side_effect=sleeper):
            code, r, _ = self.run_cli("pair-wait", "--seconds", "4")
        self.assertEqual((code, r["ok"], r["paired"]), (1, False, False))


class TestWatchErrorsAndOutage(W):                         # item 4
    def test_active_webhook_on_409_stays_alive_unhealthy(self):
        self.fake.webhook_url = "https://example.com/hook"
        self.fake.fail["getUpdates"] = [(409, ERR409)]
        code, res, _ = self.watch(5)
        self.assertEqual((code, res["event"]), (0, "idle"))
        events = self.run_cli("events", "--tail", "20")[1]["events"]
        self.assertTrue(any(e["event"] == "unhealthy"
                            and e.get("fatal_kind") == "webhook"
                            and e.get("staying_alive") for e in events))

    def test_short_409_without_webhook_recovers_and_stays_alive(self):
        now = [1_700_000_000.0]

        def fake_time():
            return now[0]

        def fake_sleep(sec):
            now[0] += sec

        self.fake.fail["getUpdates"] = [(409, ERR409), (409, ERR409), (409, ERR409)]
        with mock.patch.object(tg.time, "time", side_effect=fake_time), \
                mock.patch.object(tg.time, "sleep", side_effect=fake_sleep):
            code, res, _ = self.watch(5)
        self.assertEqual((code, res["event"]), (0, "idle"))

    def test_409_lasting_over_five_minutes_stays_alive(self):
        now = [1_700_000_000.0]

        def fake_time():
            return now[0]

        def fake_sleep(sec):
            now[0] += sec

        self.fake.fail["getUpdates"] = [(409, ERR409)] * 15
        with mock.patch.object(tg.time, "time", side_effect=fake_time), \
                mock.patch.object(tg.time, "sleep", side_effect=fake_sleep):
            code, res, _ = self.watch(15)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertGreaterEqual(now[0] - 1_700_000_000.0, tg.CONFLICT_PERMANENT_SECONDS)

    def test_long_transient_outage_stays_alive_reports_status_logs_and_recovers(self):
        self.pair(chat=111, uid=1)
        now = [1_700_000_000.0]
        orig_open = self.fake.open
        fail_count = {"n": 0}

        def flaky_open(req, timeout):
            if req.full_url.endswith("/getUpdates") and fail_count["n"] < 90:
                fail_count["n"] += 1
                if fail_count["n"] % 3 == 1:
                    raise urllib.error.URLError("dns down")
                if fail_count["n"] % 3 == 2:
                    raise http.client.IncompleteRead(b"partial")
                self.fake.fail["getUpdates"] = [(502, ERR502)]
            return orig_open(req, timeout)

        def fake_time():
            return now[0]

        def fake_sleep(sec):
            now[0] += sec

        tg._open = flaky_open
        with mock.patch.object(tg.time, "time", side_effect=fake_time), \
                mock.patch.object(tg.time, "sleep", side_effect=fake_sleep):
            # Stop mid-outage (>30 min elapsed) to inspect status and long_outage event
            # v3.9.40 fast bounded backoff (cap 30s, was 60s): more
            # loops to pass the same 30-minute long-outage mark.
            code, res, _ = self.watch(75)
            self.assertEqual((code, res["event"]), (0, "idle"))
            with mock.patch.object(tg, "_watch_pid", return_value=os.getpid()):
                _, st, _ = self.run_cli("status")
            self.assertTrue(st["watchman"]["retrying"])
            self.assertGreaterEqual(st["watchman"]["retrying_for_minutes"], 30)
            self.assertIsNotNone(st["watchman"]["last_error"])
            txt = tg.status_text(st)
            self.assertIn("Retrying for", txt)
            events = self.run_cli("events", "--tail", "50")[1]["events"]
            self.assertEqual(len([e for e in events if e["event"] == "long_outage"]), 1)

        # Now run a full outage -> recovery cycle in a single watch call
        fail_count["n"] = 70  # 20 more failures: outage >= 5 min
        sent_before = len(self.fake.sent)
        with mock.patch.object(tg.time, "time", side_effect=fake_time), \
                mock.patch.object(tg.time, "sleep", side_effect=fake_sleep):
            code, res, _ = self.watch(25)
        self.assertEqual((code, res["event"]), (0, "idle"))
        notices = [s["text"] for s in self.fake.sent[sent_before:]
                   if "Connection is back" in s["text"]]
        self.assertEqual(len(notices), 1)
        self.assertIn("minute(s)", notices[0])

    def test_max_errors_zero_is_configurable_and_nonzero_limit_is_respected(self):
        code, res, _ = self.run_cli("config", "set", "max_errors", "3")
        self.assertEqual((code, res["config"]["max_errors"]), (0, 3))
        code, res, _ = self.run_cli("config", "set", "max_errors", "0")
        self.assertEqual((code, res["config"]["max_errors"]), (0, 0))
        self.fake.fail["getUpdates"] = [(502, ERR502)] * 5
        code, res, _ = self.watch(6)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.run_cli("config", "set", "max_errors", "3")
        self.fake.fail["getUpdates"] = [(502, ERR502)] * 3
        code, res, _ = self.watch(5)
        self.assertEqual((code, res["event"]), (0, "idle"))


class TestCleanFilename(W):                                # item 5
    def test_long_persian_pdf_and_xlsx_keep_extension(self):
        pdf = "گزارش مالی سه ماهه سوم شرکت توسعه فناوری اطلاعات پارس.pdf"
        res_pdf = tg._clean_filename(pdf)
        self.assertTrue(res_pdf.endswith(".pdf"), res_pdf)
        self.assertLessEqual(len(res_pdf.encode("utf-8")), 100)
        xlsx = "گزارش مالی سه ماهه سوم شرکت توسعه فناوری اطلاعات پارس و نتایج.xlsx"
        res_xlsx = tg._clean_filename(xlsx)
        self.assertTrue(res_xlsx.endswith(".xlsx"), res_xlsx)
        self.assertLessEqual(len(res_xlsx.encode("utf-8")), 100)

    def test_short_name_and_no_extension_and_multibyte_boundary(self):
        self.assertEqual(tg._clean_filename("گزارش.pdf"), "گزارش.pdf")
        no_ext = tg._clean_filename("الف" * 60)
        self.assertLessEqual(len(no_ext.encode("utf-8")), 100)
        self.assertEqual(no_ext.encode("utf-8").decode("utf-8"), no_ext)
        # 48 Persian chars = 96 bytes + ".pdf" (4 bytes) = 100 bytes; 49 chars = 98 + 4 = 102
        boundary = ("ب" * 49) + ".pdf"
        cleaned = tg._clean_filename(boundary)
        self.assertTrue(cleaned.endswith(".pdf"))
        self.assertLessEqual(len(cleaned.encode("utf-8")), 100)
        self.assertEqual(cleaned, ("ب" * 48) + ".pdf")


class TestFromPart(W):                                     # item 6
    def test_zero_or_negative_from_part_returns_usage_error(self):
        self.pair()
        for bad in ("0", "-1", "-5"):
            code, _, err = self.run_cli("send", "--chat-id", "111", "--text", "hi",
                                        "--from-part", bad, "--confirm")
            self.assertEqual(code, 2, bad)
            self.assertIn("--from-part", err["error"])

    def test_confirm_preview_shows_text_starting_at_from_part(self):
        self.pair()
        text = "A" * 3900 + "\n\n" + "B" * 3900
        code, res, _ = self.run_cli("send", "--chat-id", "111", "--text", text,
                                    "--from-part", "2")
        self.assertEqual(code, 3)
        self.assertTrue(res["preview"]["text_preview"].startswith("B"))
        self.assertNotIn("A", res["preview"]["text_preview"])

    def test_silent_and_reply_to_apply_across_parts_and_from_part(self):
        self.pair()
        text = "A" * 3900 + "\n\n" + "B" * 3900
        sent0 = len(self.fake.sent)
        code, *_ = self.run_cli("send", "--chat-id", "111", "--text", text,
                                "--silent", "--confirm")
        self.assertEqual(code, 0)
        batch1 = self.fake.sent[sent0:]
        self.assertEqual(len(batch1), 2)
        self.assertTrue(all(m.get("disable_notification") is True for m in batch1))

        sent1 = len(self.fake.sent)
        code, *_ = self.run_cli("send", "--chat-id", "111", "--text", text,
                                "--from-part", "2", "--silent", "--reply-to", "55",
                                "--confirm")
        self.assertEqual(code, 0)
        batch2 = self.fake.sent[sent1:]
        self.assertEqual(len(batch2), 1)
        self.assertTrue(batch2[0].get("disable_notification"))
        self.assertEqual(batch2[0]["reply_parameters"]["message_id"], 55)


class TestBotUsernameRefresh(W):                           # item 7
    def test_bot_username_refreshes_when_changed_and_stop_uses_new_name(self):
        self.pair()
        self.assertEqual(tg.load_state()["bot_username"], "mybot")
        self.fake.m_getMe = lambda b: {"id": 1, "username": "newbot", "first_name": "New"}
        self.watch()
        self.assertEqual(tg.load_state()["bot_username"], "newbot")
        # /stop@mybot is now addressed to another bot -> delivered, does NOT stop
        self.fake.updates.append(msg(10, 111, "/stop@mybot"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        self.assertFalse(os.path.exists(tg.spath("watchman.stopped")))
        # /stop@newbot stops the watchman
        self.fake.updates.append(msg(11, 111, "/stop@newbot"))
        _, res, _ = self.watch(3)
        self.assertEqual(res["event"], "stopped")

    def test_doctor_refreshes_bot_username_and_watch_cleans_pid_if_getme_crashes(self):
        self.put_state(bot_username="oldbot")
        self.fake.m_getMe = lambda b: {"id": 1, "username": "freshbot", "first_name": "F"}
        code, *_ = self.run_cli("doctor")
        self.assertEqual(code, 0)
        self.assertEqual(tg.load_state()["bot_username"], "freshbot")
        with mock.patch.object(tg, "_remember_bot_username",
                               side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                self.watch()
        self.assertFalse(os.path.exists(tg.spath("watchman.pid")))
