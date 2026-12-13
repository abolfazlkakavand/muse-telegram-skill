"""Capability stage 4: Jalali scheduling + /data bundle."""
import os
import time
import zipfile
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from test_telegram import tg, msg, Base
from test_c1_callbacks_menu import cb_update

OWNER = 111
GROUP = -100
TEHRAN = ZoneInfo("Asia/Tehran")


def ts(y, mo, d, h=0, mi=0):
    return datetime(y, mo, d, h, mi, tzinfo=TEHRAN).timestamp()


class Stage4(Base):
    def setUp(self):
        super().setUp()
        self.pair(chat=OWNER, uid=1)
        code, res, err = self.run_cli(
            "config", "set", "timezone", "Asia/Tehran")
        self.assertEqual(code, 0, (res, err))

    def watch(self):
        return self.run_cli("watch", "--max-loops", "1")

    def calls(self, method):
        return [b for m, b, _ in self.fake.calls if m == method]


class TestJalaliConversion(Stage4):
    def test_anchors_leap_and_month_lengths(self):
        self.assertTrue(tg.jalali_is_leap(1403))
        self.assertFalse(tg.jalali_is_leap(1404))
        self.assertEqual(tg.jalali_month_length(1403, 12), 30)
        self.assertEqual(tg.jalali_month_length(1404, 12), 29)
        self.assertEqual([tg.jalali_month_length(1405, m)
                          for m in range(1, 13)],
                         [31] * 6 + [30] * 5 + [29])
        # Official anchors: 30 Esfand 1403 = 2025-03-20,
        # Nowruz 1404 = 2025-03-21, 21 Azar 1405 = 2026-12-12.
        self.assertEqual(tg.jalali_to_gregorian(1403, 12, 30),
                         (2025, 3, 20))
        self.assertEqual(tg.jalali_to_gregorian(1404, 1, 1), (2025, 3, 21))
        self.assertEqual(tg.gregorian_to_jalali(2026, 12, 12),
                         (1405, 9, 21))
        self.assertEqual(tg.format_jalali(1405, 9, 21), "۲۱ آذر ۱۴۰۵")

    def test_round_trips_across_leap_cycle(self):
        for jy in range(1380, 1441):
            for jm in range(1, 13):
                for jd in (1, 15, tg.jalali_month_length(jy, jm)):
                    g = tg.jalali_to_gregorian(jy, jm, jd)
                    self.assertEqual(tg.gregorian_to_jalali(*g),
                                     (jy, jm, jd))

    def test_invalid_esfand_30_in_common_year_rejected(self):
        with self.assertRaises(ValueError):
            tg.jalali_to_gregorian(1404, 12, 30)
        code, _res, err = self.run_cli(
            "jalali", "--to-gregorian", "1404-12-30")
        self.assertEqual(code, 2)
        self.assertIn("invalid", err["error"])

    def test_parse_persian_forms(self):
        self.assertEqual(tg.parse_jalali_datetime("۲۱ آذر ۱۴۰۵ ۰۹:۰۰"),
                         ((1405, 9, 21), "09:00"))
        self.assertEqual(tg.parse_jalali_date("1405/9/21"), (1405, 9, 21))
        with self.assertRaises(ValueError):
            tg.parse_jalali_date("21/9")          # ambiguous: never guess
        with self.assertRaises(ValueError):
            tg.parse_jalali_date("۳۱ مهر ۱۴۰۵")   # Mehr has 30 days

    def test_jalali_cli_both_ways(self):
        code, res, _ = self.run_cli("jalali", "--to-jalali", "2026-12-12")
        self.assertEqual(code, 0)
        self.assertEqual(res["jalali_fa"], "۲۱ آذر ۱۴۰۵")
        code, res, _ = self.run_cli(
            "jalali", "--to-gregorian", "۲۱ آذر ۱۴۰۵")
        self.assertEqual(res["gregorian"], "2026-12-12")


class TestScheduling(Stage4):
    def add(self, *args):
        code, res, err = self.run_cli(
            "schedule", "add", *args, "--wake", "یادآوری تست", "--confirm")
        self.assertEqual(code, 0, (res, err))
        return res["schedule"]

    def test_jalali_once_stores_and_displays(self):
        sc = self.add("--jalali-at", "۱۴۱۰-۰۹-۲۱ ۰۹:۰۰")
        self.assertEqual(sc["kind"], "once")
        self.assertEqual(sc["jalali_date"], "1410-09-21")
        self.assertEqual(sc["next_run_jalali"], "۲۱ آذر ۱۴۱۰")
        self.assertIn("ساعت ۰۹:۰۰", sc["display_fa"])
        # Tehran wall time preserved exactly.
        dt = datetime.fromtimestamp(sc["next_run"], tz=TEHRAN)
        self.assertEqual((dt.hour, dt.minute), (9, 0))
        self.assertEqual(tg.jalali_of_date(dt), (1410, 9, 21))

    def test_jalali_once_needs_time_and_future(self):
        code, _r, err = self.run_cli(
            "schedule", "add", "--jalali-at", "1410-09-21",
            "--wake", "x", "--confirm")
        self.assertEqual(code, 2)
        self.assertIn("needs a time", err["error"])
        code, _r, _e = self.run_cli(
            "schedule", "add", "--jalali-at", "1400-01-01T09:00",
            "--wake", "x", "--confirm")
        self.assertEqual(code, 2)

    def test_monthly_31st_clamps_short_months_and_returns(self):
        # Jalali: after 31 Shahrivar, Mehr (30) clamps to 30, then the
        # anchor returns — Mehr 30 -> Aban 30 ... Esfand 29 -> Farvardin 31.
        after = ts(2026, 9, 22, 10)      # 31 Shahrivar 1405, past 09:00
        nxt = tg._next_monthly_ts(31, "09:00", TEHRAN, after, "jalali")
        self.assertEqual(tg.jalali_of_date(
            datetime.fromtimestamp(nxt, tz=TEHRAN)), (1405, 7, 30))
        after_esfand = ts(2027, 2, 19, 10)   # 30 Bahman 1405 past 09:00
        nxt = tg._next_monthly_ts(31, "09:00", TEHRAN, after_esfand,
                                  "jalali")
        self.assertEqual(tg.jalali_of_date(
            datetime.fromtimestamp(nxt, tz=TEHRAN)), (1405, 12, 29))
        nxt = tg._next_monthly_ts(31, "09:00", TEHRAN, nxt + 3600, "jalali")
        self.assertEqual(tg.jalali_of_date(
            datetime.fromtimestamp(nxt, tz=TEHRAN)), (1406, 1, 31))
        # Gregorian: Jan 31 -> Feb 28 (2027) -> Mar 31.
        nxt = tg._next_monthly_ts(31, "09:00", TEHRAN,
                                  ts(2027, 1, 31, 10), "gregorian")
        dt = datetime.fromtimestamp(nxt, tz=TEHRAN)
        self.assertEqual((dt.month, dt.day), (2, 28))
        nxt = tg._next_monthly_ts(31, "09:00", TEHRAN, nxt + 3600,
                                  "gregorian")
        dt = datetime.fromtimestamp(nxt, tz=TEHRAN)
        self.assertEqual((dt.month, dt.day), (3, 31))

    def test_monthly_schedule_add_and_advance(self):
        sc = self.add("--monthly", "۳۱", "۰۹:۰۰")
        self.assertEqual((sc["kind"], sc["calendar"]), ("monthly", "jalali"))
        self.assertIn("ماهانه، روز ۳۱ شمسی", sc["repeat_fa"])
        stored = tg.load_state()["schedules"][0]
        self.assertEqual(stored["month_day"], 31)
        advanced = tg._advance_schedule(
            stored, TEHRAN, stored["next_run"] + 60)
        self.assertGreater(advanced, stored["next_run"])

    def test_interval_across_month_and_year_boundaries(self):
        # Every 10 days from 2026-12-25: Jan 4, Jan 14 (year crossed).
        nxt = tg._next_interval_ts("2026-12-25", 10, "08:30", TEHRAN,
                                   ts(2026, 12, 25, 9))
        dt = datetime.fromtimestamp(nxt, tz=TEHRAN)
        self.assertEqual((dt.year, dt.month, dt.day, dt.hour, dt.minute),
                         (2027, 1, 4, 8, 30))
        # Anchor in the past: cadence stays on the anchor grid.
        nxt = tg._next_interval_ts("2026-01-01", 7, "08:00", TEHRAN,
                                   ts(2026, 12, 12, 9))
        dt = datetime.fromtimestamp(nxt, tz=TEHRAN)
        self.assertEqual((dt - datetime(2026, 1, 1, tzinfo=TEHRAN)).days
                         % 7, 0)

    def test_interval_schedule_add_with_jalali_start(self):
        sc = self.add("--interval-days", "۳", "--time", "۰۸:۰۰",
                      "--start-jalali", "۲۱ آذر ۱۴۱۰")
        self.assertEqual(sc["kind"], "interval")
        self.assertEqual(sc["interval_days"], 3)
        gy, gm, gd = tg.jalali_to_gregorian(1410, 9, 21)
        self.assertEqual(sc["anchor_date"], f"{gy:04d}-{gm:02d}-{gd:02d}")
        self.assertIn("هر ۳ روز", sc["repeat_fa"])

    def test_existing_schedules_migrate_unchanged(self):
        # A pre-stage-4 state record (once/daily/weekly only) loads
        # verbatim and lists with Jalali display added.
        with tg.state_lock():
            st = tg.load_state()
            st["schedules"] = [
                {"id": "old1", "kind": "daily", "mode": "wake",
                 "chat_id": OWNER, "text": "جمینای", "time_hm": "15:00",
                 "next_run": ts(2026, 12, 13, 15), "spec": "daily 15:00",
                 "fired_at": None, "telegram_delivery": True},
                {"id": "old2", "kind": "weekly", "mode": "wake",
                 "chat_id": OWNER, "text": "مسنر", "time_hm": "18:00",
                 "weekday": 5, "next_run": ts(2026, 12, 19, 18),
                 "spec": "weekly Sat 18:00", "fired_at": None},
                {"id": "bad", "kind": "monthly", "mode": "wake",
                 "chat_id": OWNER, "text": "x", "time_hm": "09:00",
                 "month_day": 99, "calendar": "jalali",
                 "next_run": ts(2026, 12, 19, 9), "spec": "monthly",
                 "fired_at": None},
            ]
            tg.save_state(st)
        code, res, _ = self.run_cli("schedule", "list")
        self.assertEqual(code, 0)
        self.assertEqual(res["count"], 2)      # malformed one dropped
        daily = res["schedules"][0]
        self.assertTrue(daily["telegram_delivery"])
        self.assertEqual(daily["next_run_jalali"], "۲۲ آذر ۱۴۰۵")
        self.assertEqual(daily["repeat_fa"], "هر روز ساعت ۱۵:۰۰")


class TestDataCommand(Stage4):
    def ask_data(self, uid=10, chat=OWNER, sender=None):
        self.fake.updates.append(msg(uid, chat, "/data", sender=sender))
        return self.watch()

    def pending_request(self):
        reqs = tg.load_state()["data_requests"]
        self.assertEqual(len(reqs), 1)
        return next(iter(reqs.items()))

    def test_confirmation_question_native_zero_token(self):
        code, res, _ = self.ask_data()
        # Nothing delivered to the agent: the question is native.
        self.assertNotEqual((res or {}).get("event"), "messages")
        sent = self.calls("sendMessage")[-1]
        self.assertEqual(sent["text"], tg.DATA_CONFIRM_TEXT)
        row = sent["reply_markup"]["inline_keyboard"][0]
        self.assertEqual([b["text"] for b in row],
                         ["بله ارسال کن ✅", "خیر ارسال نکن ❌"])
        rid, rec = self.pending_request()
        self.assertEqual(rec["status"], "pending")
        self.assertEqual(row[0]["callback_data"], f"datareq:yes:{rid}")

    def test_no_tap_cancels_without_wake(self):
        self.ask_data()
        rid, _rec = self.pending_request()
        self.fake.updates.append(cb_update(11, OWNER, f"datareq:no:{rid}"))
        _code, res, _ = self.watch()
        self.assertNotEqual((res or {}).get("event"), "messages")
        self.assertEqual(
            tg.load_state()["data_requests"][rid]["status"], "rejected")
        texts = [b["text"] for b in self.calls("sendMessage")]
        self.assertIn("باشه، ارسال نمی‌کنم ❌", texts)
        # A later yes on the same request does nothing.
        self.fake.updates.append(cb_update(12, OWNER, f"datareq:yes:{rid}"))
        _code, res, _ = self.watch()
        self.assertNotEqual((res or {}).get("event"), "messages")

    def test_yes_tap_wakes_agent_with_request(self):
        self.ask_data()
        rid, _rec = self.pending_request()
        self.fake.updates.append(cb_update(11, OWNER, f"datareq:yes:{rid}"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        m = res["messages"][0]
        self.assertEqual(m["owner_command"], "data")
        self.assertEqual(m["data_request"]["id"], rid)
        self.assertEqual(m["callback"]["data"], f"datareq:yes:{rid}")
        self.assertEqual(
            tg.load_state()["data_requests"][rid]["status"], "approved")

    def test_group_data_refused_and_nonowner_tap_ignored(self):
        self.pair(chat=GROUP, uid=2, sender=OWNER)
        code, res, _ = self.ask_data(uid=10, chat=GROUP, sender=OWNER)
        self.assertNotEqual((res or {}).get("event"), "messages")
        texts = [b["text"] for b in self.calls("sendMessage")
                 if b["chat_id"] == GROUP]
        self.assertTrue(any("چت خصوصی" in t for t in texts))
        self.assertEqual(tg.load_state()["data_requests"], {})
        # Forged yes without a pending request: consumed, no wake.
        self.fake.updates.append(
            cb_update(11, OWNER, "datareq:yes:deadbeefdeadbeef"))
        _code, res, _ = self.watch()
        self.assertNotEqual((res or {}).get("event"), "messages")

    def test_data_in_private_menu_not_group(self):
        plan = tg._menu_plan(tg.load_state())
        by_scope = {(e["scope"]["type"], e.get("language_code")):
                    [c["command"] for c in e["commands"]] for e in plan}
        self.assertIn("data", by_scope[("all_private_chats", None)])
        self.assertIn("data", by_scope[("all_private_chats", "fa")])
        self.assertNotIn("data", by_scope[("all_group_chats", None)])
        self.assertNotIn("data", by_scope[("all_group_chats", "fa")])
        fa = [c for e in plan if e.get("language_code") == "fa"
              and e["scope"]["type"] == "all_private_chats"
              for c in e["commands"] if c["command"] == "data"]
        self.assertEqual(fa[0]["description"], "دریافت اطلاعات من")

    def approve(self):
        self.ask_data()
        rid, _rec = self.pending_request()
        self.fake.updates.append(cb_update(11, OWNER, f"datareq:yes:{rid}"))
        self.watch()
        return rid

    def test_bundle_contents_and_exclusions(self):
        # Workspace + home fixtures, including things that must NOT ship.
        with open(os.path.join(self.ws, "roadmap.md"), "w") as fh:
            fh.write("# roadmap\nimportant plan\n")
        with open(os.path.join(self.ws, "photo.jpg"), "wb") as fh:
            fh.write(b"\xff\xd8fake")
        with open(os.path.join(self.ws, "my-secret-notes.md"), "w") as fh:
            fh.write("should never ship\n")
        with open(os.path.join(self.ws, "leak.md"), "w") as fh:
            fh.write("api_key = abcdefgh12345678\n")
        os.makedirs(os.path.join(self.ws, "custom-connectors"))
        with open(os.path.join(self.ws, "custom-connectors",
                               "notes.md"), "w") as fh:
            fh.write("connector internals\n")
        with open(os.path.join(self.tmp, "MEMORY.md"), "w") as fh:
            fh.write("# memory\nowner facts\n")
        rid = self.approve()
        code, res, err = self.run_cli(
            "data-bundle", "--request-id", rid, "--confirm",
            "--include", "custom-connectors/notes.md",
            "--include", "photo.jpg")
        self.assertEqual(code, 0, (res, err))
        self.assertFalse(res["official_export"])
        self.assertEqual(len(res["parts"]), 1)
        part = res["parts"][0]
        self.assertLess(part["bytes"], 50 * 1024 * 1024)
        self.assertEqual(part["operation_id"], f"data:{rid}:part1")
        with zipfile.ZipFile(part["path"]) as zf:
            names = zf.namelist()
            blob = b"".join(zf.read(n) for n in names)
        for want in ("README-FA.txt", "settings-summary.json",
                     "alarms.json", "manifest.json",
                     "memory/MEMORY.md", "workspace/roadmap.md"):
            self.assertIn(want, names)
        for banned in ("photo", "secret", "leak", "custom-connectors",
                       "state.json", "telegram-state"):
            self.assertFalse(any(banned in n for n in names), names)
        self.assertNotIn(b"abcdefgh12345678", blob)
        self.assertNotIn("Download your agent data".encode(), b"")  # sanity
        readme = blob.decode("utf-8", errors="ignore")
        self.assertIn("معادل خروجی رسمی", readme)
        skipped = {s_["path"] for s_ in res["skipped"]}
        self.assertTrue(any("photo" in s_ for s_ in skipped))
        # Idempotent: same operation id returns the stored result.
        code, res2, _ = self.run_cli(
            "data-bundle", "--request-id", rid, "--confirm",
            "--include", "custom-connectors/notes.md",
            "--include", "photo.jpg")
        self.assertEqual(code, 0)
        self.assertTrue(res2["duplicate"])

    def test_bundle_requires_approved_request(self):
        code, _res, err = self.run_cli(
            "data-bundle", "--request-id", "nope", "--confirm")
        self.assertEqual(code, 3)
        self.assertIn("بله ارسال کن", err["error"])

    def test_bundle_splits_into_ordered_parts(self):
        with open(os.path.join(self.ws, "big-notes.md"), "w") as fh:
            fh.write("".join(f"line {i} {i*i%9973} abcdef\n"
                             for i in range(4000)))
        rid = self.approve()
        code, res, err = self.run_cli(
            "data-bundle", "--request-id", rid, "--confirm",
            "--part-max-bytes", "4096")
        self.assertEqual(code, 0, (res, err))
        parts = res["parts"]
        self.assertGreater(len(parts), 1)
        self.assertEqual([p["part"] for p in parts],
                         list(range(1, len(parts) + 1)))
        for p in parts:
            self.assertLessEqual(p["bytes"], 4096)
            self.assertIn(f".part{p['part']:02d}-of-", p["path"])
            self.assertEqual(p["operation_id"],
                             f"data:{rid}:part{p['part']}")
        # Reassembled parts are the zip.
        blob = b"".join(open(p["path"], "rb").read() for p in parts)
        self.assertTrue(blob.startswith(b"PK"))
