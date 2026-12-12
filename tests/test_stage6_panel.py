"""Capability stage 6: mini-app dashboard (item 17).

/panel exists only for server-relay users (never in a server-less
menu), answers natively with zero tokens, mints a 2-hour panel
token whose hash (never the token) is registered with the relay
alongside a minimized snapshot, and the watchman refreshes that
snapshot periodically without waking the agent.
"""
import hashlib
import json
import os
import time
from unittest import mock

from test_telegram import tg, msg, Base

OWNER = 111
GROUP = -100
RELAY_SECRET = "a-very-long-test-relay-secret-123"


class Stage6(Base):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(
            tg, "_fetch_latest_release",
            side_effect=tg.CliError("offline in tests", 1))
        patcher.start()
        self.addCleanup(patcher.stop)
        self._uid = 10
        self.pushes = []

    def watch(self, loops=1):
        return self.run_cli("watch", "--max-loops", str(loops))

    def tap(self, text, chat=OWNER, sender=None):
        self._uid += 1
        self.fake.updates.append(msg(self._uid, chat, text, sender=sender))
        return self.watch()

    def sent_texts(self):
        return [s.get("text") or "" for s in self.fake.sent]

    def sent_button(self):
        for sent in self.fake.sent:
            markup = sent.get("reply_markup") or {}
            for row in markup.get("inline_keyboard") or []:
                for btn in row:
                    if "web_app" in btn:
                        return btn
        return None

    def configure_relay(self):
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["relays"] = [{
                "name": "سرور خودت",
                "relay_url": "https://browser.example.com:2053",
                "secret": RELAY_SECRET}]
            st["config"]["relay_url"] = "https://browser.example.com:2053"
            tg.save_state(st)

    def fake_relay(self, fail=None):
        def _request(st, method, path, data=None, timeout=15.0, relay=None):
            self.pushes.append({"method": method, "path": path,
                                "data": data, "relay": relay})
            if fail is not None:
                raise fail
            return 200, {"ok": True, "panel": True, "version": tg.VERSION}
        return mock.patch.object(tg, "_relay_request", side_effect=_request)


class TestPanelMenu(Stage6):
    def test_menu_panel_only_with_a_relay(self):
        def names(st):
            return [c["command"] for c in tg._effective_bot_commands(st)]
        self.assertEqual(len(names({"config": {}})), 16)
        self.assertNotIn("panel", names({"config": {}}))
        notte = {"config": {"notte_configured": True}}
        self.assertEqual(len(names(notte)), 18)
        self.assertNotIn("panel", names(notte))
        relay = {"config": {"relays": [{
            "name": "r", "relay_url": "https://browser.example.com:2053",
            "secret": "x"}]}}
        self.assertEqual(len(names(relay)), 19)
        self.assertEqual(names(relay)[6:10],
                         ["browser", "openmebrowser",
                          "closemebrowser", "panel"])
        fa = [c["command"] for c in tg._effective_bot_commands_fa(relay)]
        self.assertEqual(fa, names(relay))
        fa_desc = {c["command"]: c["description"]
                   for c in tg._effective_bot_commands_fa(relay)}
        self.assertEqual(fa_desc["panel"], "پنل وضعیت میوز")
        # Groups never get the panel (or any private command).
        plan = tg._menu_plan(relay)
        group = [e for e in plan
                 if e["scope"]["type"] == "all_group_chats"][0]
        self.assertNotIn("panel",
                         [c["command"] for c in group["commands"]])


class TestPanelSnapshot(Stage6):
    def test_snapshot_is_minimized_and_complete(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["timezone"] = "Asia/Tehran"
            st["usage"] = {"weekly_pct": 42, "weekly_reset": "2026-12-13T06:06",
                           "weekly_alerted": 40, "token_pct": 3,
                           "tokens_left": "21B", "token_alerted": 0,
                           "weekly_exhausted": False}
            st["update"]["latest_version"] = "9.9.9"
            st["server_browser"].update({
                "session_id": "s-1", "token": "webapp-secret-token",
                "url": "https://private.example.com/account",
                "title": "Private account page", "control": "user",
                "relay_name": "سرور خودت"})
            st["schedules"] = [{
                "id": "a1", "mode": "wake", "chat_id": OWNER,
                "text": "پیام به پشتیبانی " + "x" * 200,
                "kind": "daily", "time_hm": "18:00",
                "next_run": time.time() + 3600, "fired_at": None,
                "telegram_delivery": True}]
            tg.save_state(st)
        snap = tg._panel_snapshot(tg.load_state())
        raw = json.dumps(snap, ensure_ascii=False)
        for secret in (RELAY_SECRET, "webapp-secret-token",
                       "private.example.com", "Private account page",
                       "browser.example.com"):
            self.assertNotIn(secret, raw)
        self.assertEqual(snap["skill_version"], tg.VERSION)
        self.assertEqual(snap["paired"],
                         {"total": 1, "private": 1, "groups": 0})
        self.assertEqual(snap["usage"]["weekly_pct"], 42)
        self.assertTrue(snap["update"]["available"])
        self.assertEqual(snap["update"]["latest_version"], "9.9.9")
        self.assertTrue(snap["browser"]["server_open"])
        self.assertEqual(snap["browser"]["control"], "user")
        self.assertEqual(snap["alarms_total"], 1)
        self.assertLessEqual(len(snap["alarms"][0]["text"]), 120)
        self.assertTrue(snap["alarms"][0]["telegram_delivery"])
        self.assertIn("ساعت", snap["alarms"][0]["display_fa"])
        self.assertTrue(snap["today_fa"])
        # Well under the relay's 64 KB snapshot cap.
        self.assertLess(len(raw.encode("utf-8")), 64 * 1024)


class TestNativePanel(Stage6):
    def test_no_relay_one_factual_line_no_button_no_wake(self):
        self.pair(chat=OWNER, uid=1)
        code, res, _ = self.tap("/panel")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")
        self.assertIsNone(self.sent_button())
        self.assertTrue(any("سروری وصل نیست" in t
                            for t in self.sent_texts()))

    def test_panel_mints_token_registers_hash_and_sends_button(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        with self.fake_relay():
            code, res, _ = self.tap("/panel")
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "idle")  # zero-token native
        btn = self.sent_button()
        self.assertIsNotNone(btn)
        self.assertEqual(btn["text"], "📊 پنل وضعیت")
        url = btn["web_app"]["url"]
        self.assertTrue(url.startswith(
            "https://browser.example.com:2053/panel/?t="), url)
        token = url.split("?t=", 1)[1]
        self.assertGreaterEqual(len(token), 32)
        mints = [p for p in self.pushes
                 if p["data"] and p["data"].get("panel_token_hash")]
        self.assertEqual(len(mints), 1)
        body = mints[0]["data"]
        self.assertEqual(mints[0]["path"], "/panel/snapshot")
        self.assertEqual(body["owner_id"], OWNER)
        self.assertEqual(body["panel_token_hash"],
                         hashlib.sha256(token.encode()).hexdigest())
        ttl_ms = body["panel_token_expires_at"] - int(time.time() * 1000)
        self.assertTrue(110 * 60 * 1000 < ttl_ms <= 120 * 60 * 1000, ttl_ms)
        self.assertEqual(body["snapshot"]["skill_version"], tg.VERSION)
        # The token itself is stored nowhere: not in state, not in events.
        state_path = os.path.join(os.environ["TELEGRAM_SKILL_HOME"],
                                  "state.json")
        with open(state_path, encoding="utf-8") as fh:
            self.assertNotIn(token, fh.read())
        events = os.path.join(os.environ["TELEGRAM_SKILL_HOME"],
                              "events.log")
        if os.path.exists(events):
            with open(events, encoding="utf-8") as fh:
                self.assertNotIn(token, fh.read())

    def test_old_relay_404_tells_owner_to_update_the_server(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        fail = tg.CliError("relay POST /panel/snapshot failed: HTTP 404 "
                           "not_found", 5)
        with self.fake_relay(fail=fail):
            code, res, _ = self.tap("/panel")
        self.assertEqual(code, 0)
        self.assertIsNone(self.sent_button())
        self.assertTrue(any("آپدیت" in t for t in self.sent_texts()))

    def test_panel_in_group_and_from_stranger_is_ignored(self):
        self.pair(chat=OWNER, uid=1)
        self.pair(chat=GROUP, uid=2, sender=OWNER)
        self.configure_relay()
        before = len(self.fake.sent)
        with self.fake_relay():
            code, res, _ = self.tap("/panel", chat=GROUP, sender=OWNER)
        self.assertEqual(code, 0)
        self.assertIsNone(self.sent_button())
        # Nothing panel-related was said in the group.
        self.assertFalse(any("پنل" in (s.get("text") or "")
                             for s in self.fake.sent[before:]))
        # A stranger's private /panel never reaches the handler.
        before = len(self.fake.sent)
        with self.fake_relay():
            self.tap("/panel", chat=999, sender=999)
        self.assertEqual(len(self.fake.sent), before)
        self.assertIsNone(self.sent_button())


class TestPanelCliAndPeriodic(Stage6):
    def test_panel_status_and_push_never_print_a_token(self):
        self.pair(chat=OWNER, uid=1)
        code, res, _ = self.run_cli("panel", "status")
        self.assertEqual(code, 0)
        self.assertFalse(res["configured"])
        code, _res, err = self.run_cli("panel", "push")
        self.assertEqual(code, 2)
        self.assertIn("no relay", err["error"])
        self.configure_relay()
        with self.fake_relay():
            code, res, _ = self.run_cli("panel", "push")
        self.assertEqual(code, 0)
        self.assertTrue(res["pushed"])
        self.assertNotIn("token", json.dumps(res))
        self.assertEqual(len(self.pushes), 1)
        self.assertNotIn("panel_token_hash", self.pushes[0]["data"])
        code, res, _ = self.run_cli("panel", "status")
        self.assertTrue(res["configured"])
        self.assertTrue(res["owner_paired"])
        self.assertIsNotNone(res["last_push_at"])
        self.assertNotIn(RELAY_SECRET, json.dumps(res))

    def test_periodic_push_throttles_and_never_raises(self):
        self.pair(chat=OWNER, uid=1)
        # No relay: nothing happens, however often it is called.
        self.assertFalse(tg._maybe_panel_push())
        self.configure_relay()
        with self.fake_relay():
            self.assertTrue(tg._maybe_panel_push())
            self.assertEqual(len(self.pushes), 1)
            # Inside the interval: no second attempt.
            self.assertFalse(tg._maybe_panel_push())
            self.assertEqual(len(self.pushes), 1)
            # After the interval it pushes again (snapshot only).
            later = time.time() + tg.PANEL_PUSH_INTERVAL_SECONDS + 1
            self.assertTrue(tg._maybe_panel_push(now=later))
            self.assertEqual(len(self.pushes), 2)
            self.assertNotIn("panel_token_hash", self.pushes[-1]["data"])
        # A failing relay is swallowed and still throttled.
        with tg.state_lock():
            st = tg.load_state()
            st["panel"]["last_attempt_at"] = None
            tg.save_state(st)
        with self.fake_relay(fail=tg.CliError("relay down", 5)):
            self.assertFalse(tg._maybe_panel_push())
            self.assertFalse(tg._maybe_panel_push())

    def test_panel_state_normalization(self):
        self.pair(chat=OWNER, uid=1)
        with tg.state_lock():
            st = tg.load_state()
            st["panel"] = {"last_push_at": "junk", "relay_name": 5}
            tg.save_state(st)
        panel = tg.load_state()["panel"]
        self.assertIsNone(panel["last_push_at"])
        self.assertIsNone(panel["relay_name"])


class TestPanelLatestVersion(Stage6):
    """Regression: panel showed «آخرین نسخهٔ منتشرشده 3.7.2» while
    3.8.0 was installed — the snapshot copied the cached
    latest_version from the last daily check verbatim, even when a
    manual install had already moved past it."""

    def snapshot_with_update(self, latest, last_check=None):
        self.pair(chat=OWNER, uid=1)
        with tg.state_lock():
            st = tg.load_state()
            st["update"]["latest_version"] = latest
            st["update"]["last_check"] = last_check
            tg.save_state(st)
        return tg._panel_snapshot(tg.load_state())["update"]

    def test_stale_cache_older_than_installed_is_never_shown(self):
        upd = self.snapshot_with_update("0.0.1", time.time() - 3600)
        self.assertIsNone(upd["latest_version"])
        self.assertFalse(upd["available"])
        self.assertEqual(upd["state"], "ahead_of_cache")
        self.assertTrue(upd["stale"])
        self.assertEqual(upd["current_version"], tg.VERSION)
        self.assertIsNotNone(upd["last_check"])

    def test_cache_equal_to_installed_is_up_to_date(self):
        upd = self.snapshot_with_update(tg.VERSION, time.time() - 60)
        self.assertEqual(upd["latest_version"], tg.VERSION)
        self.assertEqual(upd["state"], "up_to_date")
        self.assertFalse(upd["available"])
        self.assertFalse(upd["stale"])

    def test_cache_newer_is_available(self):
        upd = self.snapshot_with_update("9.9.9", time.time() - 60)
        self.assertEqual(upd["latest_version"], "9.9.9")
        self.assertTrue(upd["available"])
        self.assertEqual(upd["state"], "available")

    def test_no_cache_is_unknown_not_up_to_date(self):
        upd = self.snapshot_with_update(None, None)
        self.assertIsNone(upd["latest_version"])
        self.assertEqual(upd["state"], "unknown")
        self.assertTrue(upd["stale"])

    def test_old_check_is_labeled_stale(self):
        upd = self.snapshot_with_update(
            tg.VERSION, time.time() - tg.UPDATE_CHECK_INTERVAL - 60)
        self.assertEqual(upd["state"], "up_to_date")
        self.assertTrue(upd["stale"])

    def test_panel_push_refreshes_provably_stale_cache(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        with tg.state_lock():
            st = tg.load_state()
            st["update"]["latest_version"] = "0.0.1"
            st["update"]["last_check"] = time.time() - 7200
            st["update"]["last_attempt"] = time.time() - 7200
            tg.save_state(st)
        release = {"version": tg.VERSION, "tag": "v" + tg.VERSION,
                   "notes": "", "zipball_url": "https://example.com/z",
                   "html_url": None}
        with mock.patch.object(tg, "_fetch_latest_release",
                               return_value=release), \
                mock.patch.object(tg, "_relay_update_info",
                                  return_value=[]), \
                self.fake_relay():
            code, res, _ = self.tap("/panel")
        self.assertEqual(code, 0)
        snap = self.pushes[-1]["data"]["snapshot"]
        self.assertEqual(snap["update"]["latest_version"], tg.VERSION)
        self.assertEqual(snap["update"]["state"], "up_to_date")
        self.assertFalse(snap["update"]["stale"])

    def test_refresh_throttled_and_failure_still_pushes(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        with tg.state_lock():
            st = tg.load_state()
            st["update"]["latest_version"] = "0.0.1"
            st["update"]["last_check"] = time.time() - 7200
            st["update"]["last_attempt"] = time.time() - 60
            tg.save_state(st)
        # Recent attempt: no GitHub fetch (mock would raise), the
        # snapshot still pushes with the stale number hidden.
        with self.fake_relay():
            code, res, _ = self.tap("/panel")
        self.assertEqual(code, 0)
        snap = self.pushes[-1]["data"]["snapshot"]
        self.assertIsNone(snap["update"]["latest_version"])
        self.assertEqual(snap["update"]["state"], "ahead_of_cache")


class TestPanelRefreshFresh(Stage6):
    """Refresh tap must return FRESH data: the tap is recorded on
    the relay, the watchman sees it next loop and pushes a new
    snapshot at once (bypassing the 5-minute periodic throttle)."""

    def relay_with_pending(self, pending=True):
        calls = []

        def _request(st, method, path, data=None, timeout=15.0,
                     relay=None):
            calls.append((method, path))
            self.pushes.append({"method": method, "path": path,
                                "data": data, "relay": relay})
            if path == "/panel/refresh-status":
                return 200, {"ok": True, "panel": True,
                             "pending": pending, "refresh_seq": 7,
                             "requested_at": "2026-12-12T00:00:00Z"}
            return 200, {"ok": True, "panel": True,
                         "version": tg.VERSION}
        return calls, mock.patch.object(
            tg, "_relay_request", side_effect=_request)

    def test_pending_refresh_pushes_fresh_snapshot_immediately(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        # Periodic throttle would block: attempt was seconds ago.
        with tg.state_lock():
            st = tg.load_state()
            st["panel"]["last_attempt_at"] = time.time()
            st["panel"]["last_push_at"] = time.time()
            tg.save_state(st)
        calls, patcher = self.relay_with_pending(pending=True)
        with patcher:
            fast_until = tg._panel_watch_tick()
        self.assertIn(("GET", "/panel/refresh-status"), calls)
        self.assertIn(("POST", "/panel/snapshot"), calls)
        self.assertIsNotNone(fast_until)
        self.assertGreater(fast_until, time.time())

    def test_no_pending_no_extra_push_and_check_throttled(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        with tg.state_lock():
            st = tg.load_state()
            st["panel"]["last_attempt_at"] = time.time()
            st["panel"]["last_push_at"] = time.time()
            tg.save_state(st)
        calls, patcher = self.relay_with_pending(pending=False)
        with patcher:
            tg._panel_watch_tick()
            # Second tick inside the check throttle: no relay call.
            tg._panel_watch_tick()
        self.assertEqual(
            calls.count(("GET", "/panel/refresh-status")), 1)
        self.assertNotIn(("POST", "/panel/snapshot"), calls)

    def test_repeated_refresh_taps_each_push(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        calls, patcher = self.relay_with_pending(pending=True)
        with patcher:
            tg._panel_watch_tick()
            # Next tap a few seconds later: check throttle passed.
            later = time.time() + tg.PANEL_REFRESH_CHECK_SECONDS + 1
            tg._panel_watch_tick(now=later)
        self.assertEqual(calls.count(("POST", "/panel/snapshot")), 2)

    def test_old_relay_without_refresh_status_never_raises(self):
        self.pair(chat=OWNER, uid=1)
        self.configure_relay()
        with mock.patch.object(
                tg, "_relay_request",
                side_effect=tg.CliError("HTTP 404", 5)):
            self.assertIsNone(tg._panel_watch_tick())
