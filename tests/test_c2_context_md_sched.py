"""Phase C: reply/forward/album context (feature 3), Markdown-to-HTML (feature 4),
and scheduled reminders & wakeups (feature 2)."""
from datetime import datetime
from unittest import mock
from zoneinfo import ZoneInfo

from test_telegram import tg, msg
from test_watch import W


class TestReplyForwardAlbum(W):                            # Feature 3
    def test_reply_to_with_quote_forward_origin_and_media_group_id(self):
        self.pair()
        u1 = msg(
            10, 111, "summarize this",
            reply_to_message={
                "message_id": 5,
                "from": {"id": 111, "first_name": "Sara", "username": "sara"},
                "text": "Old\x00 message\u202e text from yesterday",
            },
            quote={"text": "message text"},
            forward_origin={
                "type": "channel",
                "date": 1700000100,
                "chat": {"id": -100555, "title": "News Channel", "username": "news"},
                "message_id": 88,
            },
        )
        u2 = msg(
            11, 111, "", caption="Album caption", media_group_id="alb-42",
            photo=[{"file_id": "PH1", "width": 100, "height": 100, "file_size": 10}],
        )
        u3 = msg(
            12, 111, "", media_group_id="alb-42",
            photo=[{"file_id": "PH2", "width": 100, "height": 100, "file_size": 10}],
        )
        self.fake.updates += [u1, u2, u3]
        code, res, _ = self.watch()
        self.assertEqual((code, res["count"]), (0, 3))
        m0, m1, m2 = res["messages"]
        self.assertEqual(m0["reply_to"]["message_id"], 5)
        self.assertEqual(m0["reply_to"]["from"]["name"], "Sara")
        self.assertEqual(m0["reply_to"]["text"], "Old message text from yesterday")
        self.assertEqual(m0["reply_to"]["quote"], "message text")
        self.assertEqual(m0["forward_origin"]["type"], "channel")
        self.assertEqual(m0["forward_origin"]["title"], "News Channel")
        self.assertEqual(m0["forward_origin"]["message_id"], 88)
        self.assertEqual((m1["media_group_id"], m2["media_group_id"]), ("alb-42", "alb-42"))


class TestMarkdownToHtml(W):                               # Feature 4
    def test_md_to_html_converts_bold_italic_code_blocks_links_persian_and_escapes(self):
        md = (
            "سلام **دنیا** و *متن* با `x < y & z`\n"
            "[Docs](https://example.com/a?x=1&y=2) و [Bad](javascript:alert(1))\n"
            "```python\n"
            "if a < b and c > d:\n"
            "    print('سلام')\n"
            "```\n"
            "raw <b>tag</b> & text"
        )
        h = tg.md_to_html(md)
        self.assertIn("<b>دنیا</b>", h)
        self.assertIn("<i>متن</i>", h)
        self.assertIn("<code>x &lt; y &amp; z</code>", h)
        self.assertIn('<a href="https://example.com/a?x=1&amp;y=2">Docs</a>', h)
        self.assertNotIn("javascript:", h.split("Bad")[0])
        self.assertNotIn('<a href="javascript:', h)
        self.assertIn('<pre><code class="language-python">if a &lt; b and c &gt; d:', h)
        self.assertIn("raw &lt;b&gt;tag&lt;/b&gt; &amp; text", h)

    def test_send_format_md_splits_9000_char_message_with_code_block_and_fallback(self):
        self.pair()
        p1 = ("پاراگراف اول با **تأکید** و متن فارسی. " * 120).strip()
        code_blk = "```python\n" + "\n".join(f"x_{i} = {i}  # line" for i in range(70)) + "\n```"
        p2 = ("پاراگراف دوم پس از بلوک کد. " * 150).strip()
        full = f"{p1}\n\n{code_blk}\n\n{p2}"
        self.assertGreater(len(full), 9000)

        s0 = len(self.fake.sent)
        code, res, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", full, "--format", "md", "--confirm")
        self.assertEqual(code, 0)
        self.assertGreaterEqual(res["parts"], 3)
        sent_parts = self.fake.sent[s0:]
        self.assertTrue(all(p["parse_mode"] == "HTML" for p in sent_parts))
        self.assertTrue(all(tg.ulen(p["text"]) <= tg.TEXT_LIMIT for p in sent_parts))
        self.assertTrue(any("<pre><code" in p["text"] for p in sent_parts))

        # Parse error fallback sends original raw Markdown without parse_mode
        self.fake.fail["sendMessage"] = [(400, {
            "ok": False, "error_code": 400, "description": "can't parse entities"})]
        code2, res2, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", "**hi**", "--format", "md", "--confirm")
        self.assertEqual((code2, res2["parse_fallback"]), (0, True))
        self.assertNotIn("parse_mode", self.fake.sent[-1])
        self.assertEqual(self.fake.sent[-1]["text"], "**hi**")


class TestSchedules(W):                                    # Feature 2
    def test_schedule_requires_timezone_and_confirm_and_rejects_past_and_cap_20(self):
        self.pair()
        # Missing timezone -> exit 2 with hint
        code, _, err = self.run_cli(
            "schedule", "add", "--daily", "09:00", "--text", "take meds", "--confirm")
        self.assertEqual(code, 2)
        self.assertIn("timezone", err["error"])

        # Set valid timezone
        code, res, _ = self.run_cli("config", "set", "timezone", "Asia/Tehran")
        self.assertEqual((code, res["config"]["timezone"]), (0, "Asia/Tehran"))

        # Without --confirm -> exit 3 with preview
        code, prev, _ = self.run_cli(
            "schedule", "add", "--daily", "09:00", "--text", "take meds")
        self.assertEqual(code, 3)
        self.assertTrue(prev["confirmation_required"])
        self.assertEqual(prev["preview"]["mode"], "text")

        # Past --at time rejected
        tz = ZoneInfo("Asia/Tehran")
        now_ts = datetime(2026, 12, 1, 10, 0, tzinfo=tz).timestamp()
        with mock.patch.object(tg.time, "time", return_value=now_ts):
            code_past, *_ = self.run_cli(
                "schedule", "add", "--at", "2026-12-01T09:00", "--text", "late", "--confirm")
        self.assertEqual(code_past, 2)

        # Cap at 20 schedules
        with mock.patch.object(tg.time, "time", return_value=now_ts):
            for i in range(tg.SCHEDULE_MAX):
                c, _, _ = self.run_cli(
                    "schedule", "add", "--weekly", "Sat", "08:00",
                    "--text", f"rem {i}", "--confirm")
                self.assertEqual(c, 0)
            c_over, _, err_over = self.run_cli(
                "schedule", "add", "--daily", "08:00", "--text", "extra", "--confirm")
        self.assertEqual(c_over, 2)
        self.assertIn("20", err_over["error"])
        _, lst, _ = self.run_cli("schedule", "list")
        self.assertEqual(lst["count"], 20)
        rm_id = lst["schedules"][0]["id"]
        c_rm, rm_res, _ = self.run_cli("schedule", "remove", "--id", rm_id)
        self.assertEqual((c_rm, rm_res["remaining"]), (0, 19))

    def test_static_text_wake_delay_limit_and_short_poll_timeout(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()

        # 1. Short poll timeout shrinks to seconds until next due schedule
        with mock.patch.object(tg.time, "time", return_value=base):
            self.assertEqual(self.run_cli(
                "schedule", "add", "--at", "2026-12-01T10:00:10",
                "--text", "ping", "--confirm")[0], 0)
            c0 = len(self.fake.calls)
            self.watch(1)
            touts = [b["timeout"] for m, b, _ in self.fake.calls[c0:] if m == "getUpdates"]
            self.assertEqual(touts[0], 10)

        # 2. Due static reminder sends directly (0 tokens, watch stays idle) and removes once-schedule
        s0 = len(self.fake.sent)
        with mock.patch.object(tg.time, "time", return_value=base + 15):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(self.fake.sent[s0]["text"], "⏰ یادآوری\n\nping")
        self.assertEqual(tg.load_state()["schedules"], [])

        # 3. Delayed within 6h gets [Delayed] tag; delayed > 6h is dropped/skipped
        with mock.patch.object(tg.time, "time", return_value=base):
            self.run_cli("schedule", "add", "--at", "2026-12-01T11:00",
                         "--text", "within 6h", "--confirm")
            self.run_cli("schedule", "add", "--at", "2026-12-01T11:00",
                         "--text", "too late", "--confirm")
        # Fire first one at +1 hour (within 6h)
        st = tg.load_state()
        st["schedules"][1]["next_run"] = base - 7 * 3600    # > 6h late
        tg.save_state(st)
        s1 = len(self.fake.sent)
        with mock.patch.object(tg.time, "time", return_value=base + 4000):
            self.watch(1)
        texts = [s["text"] for s in self.fake.sent[s1:]]
        self.assertEqual(texts, ["⏰ یادآوری (با تأخیر)\n\nwithin 6h"])
        self.assertEqual(tg.load_state()["schedules"], [])

        # 4. Wake schedule exits watch with event: scheduled and advances daily next_run
        with mock.patch.object(tg.time, "time", return_value=base):
            self.run_cli("schedule", "add", "--daily", "10:05",
                         "--wake", "Write daily summary", "--confirm")
        with mock.patch.object(tg.time, "time", return_value=base + 310):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "scheduled"))
        self.assertEqual(res["text"], "Write daily summary")
        self.assertTrue(res["untrusted_content"])
        # Still present (daily) and next_run advanced to next day
        scheds = tg.load_state()["schedules"]
        self.assertEqual(len(scheds), 1)
        self.assertGreater(scheds[0]["next_run"], base + 3600 * 20)
        # /status shows schedule count
        _, st_out, _ = self.run_cli("status")
        self.assertEqual(st_out["scheduled_count"], 1)
        self.assertIn("schedules: 1", tg.status_text(st_out))

    def test_recurring_schedule_survives_missing_timezone_and_fires_once(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        with mock.patch.object(tg.time, "time", return_value=base):
            code, _, _ = self.run_cli(
                "schedule", "add", "--daily", "10:05",
                "--text", "tz-proof reminder", "--confirm")
        self.assertEqual(code, 0)
        # Break the timezone lookup: an unknown zone name makes
        # ZoneInfo raise, so _run_due_schedules sees tz=None.
        st = tg.load_state()
        st["config"]["timezone"] = "Not/AZone"
        tg.save_state(st)
        # 1. Due now, but tz missing: nothing is sent and the schedule
        #    is still there, unchanged.
        s0 = len(self.fake.sent)
        with mock.patch.object(tg.time, "time", return_value=base + 360):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(len(self.fake.sent), s0)
        scheds = tg.load_state()["schedules"]
        self.assertEqual(len(scheds), 1)
        self.assertEqual(scheds[0]["next_run"], base + 300)
        # Never marked fired: the occurrence is still owed.
        self.assertIsNone(scheds[0].get("fired_at"))
        # 2. Timezone back: the same occurrence fires exactly once and
        #    next_run advances to tomorrow.
        st = tg.load_state()
        st["config"]["timezone"] = "UTC"
        tg.save_state(st)
        with mock.patch.object(tg.time, "time", return_value=base + 360):
            code, res, _ = self.watch(1)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.assertEqual(len(self.fake.sent), s0 + 1)
        self.assertEqual(self.fake.sent[s0]["text"],
                         "⏰ یادآوری\n\ntz-proof reminder")
        scheds = tg.load_state()["schedules"]
        self.assertEqual(len(scheds), 1)
        self.assertGreater(scheds[0]["next_run"], base + 3600 * 20)
        # 3. No duplicate on the next loop.
        with mock.patch.object(tg.time, "time", return_value=base + 420):
            self.watch(1)
        self.assertEqual(len(self.fake.sent), s0 + 1)

    def test_late_recurring_schedule_survives_missing_timezone(self):
        self.pair()
        self.run_cli("config", "set", "timezone", "UTC")
        base = datetime(2026, 12, 1, 10, 0, 0, tzinfo=ZoneInfo("UTC")).timestamp()
        with mock.patch.object(tg.time, "time", return_value=base):
            code, _, _ = self.run_cli(
                "schedule", "add", "--daily", "10:05",
                "--text", "late one", "--confirm")
        self.assertEqual(code, 0)
        st = tg.load_state()
        st["schedules"][0]["next_run"] = base - 7 * 3600  # > 6h late
        st["config"]["timezone"] = "Not/AZone"
        tg.save_state(st)
        s0 = len(self.fake.sent)
        with mock.patch.object(tg.time, "time", return_value=base):
            self.watch(1)
        scheds = tg.load_state()["schedules"]
        self.assertEqual(len(scheds), 1)
        self.assertEqual(scheds[0]["next_run"], base - 7 * 3600)
        self.assertEqual(len(self.fake.sent), s0)
        # Timezone back: skipped as late, but the schedule survives
        # with next_run advanced to tomorrow.
        st = tg.load_state()
        st["config"]["timezone"] = "UTC"
        tg.save_state(st)
        with mock.patch.object(tg.time, "time", return_value=base):
            self.watch(1)
        self.assertEqual(len(self.fake.sent), s0)
        scheds = tg.load_state()["schedules"]
        self.assertEqual(len(scheds), 1)
        self.assertGreater(scheds[0]["next_run"], base)
