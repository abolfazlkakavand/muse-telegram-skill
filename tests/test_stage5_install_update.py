"""Capability stage 5: pairing link (8) + update notify/safe install (21)."""
import io
import json
import os
import time
import zipfile
from unittest import mock

from test_telegram import tg, msg, Base, skill_docs_text
from test_c1_callbacks_menu import cb_update

OWNER = 111
STRANGER = 999


def link_code(res):
    return res["link"].split("start=", 1)[1]


class Stage5(Base):
    def setUp(self):
        super().setUp()
        # Never let the watchman's daily check hit the real network.
        patcher = mock.patch.object(
            tg, "_fetch_latest_release",
            side_effect=tg.CliError("offline in tests", 1))
        patcher.start()
        self.addCleanup(patcher.stop)
        self._uid = 100

    def uid(self):
        self._uid += 1
        return self._uid

    def make_link(self):
        code, res, err = self.run_cli("pair-link")
        self.assertEqual(code, 0, (res, err))
        return res

    def tap(self, chat, code, sender=None):
        self.fake.updates.append(
            msg(self.uid(), chat, f"/start {code}", sender=sender))

    def calls(self, method):
        return [b for m, b, _ in self.fake.calls if m == method]

    def sent_texts(self, chat=None):
        return [s["text"] for s in self.fake.sent
                if chat is None or s["chat_id"] == chat]


class TestPairLinkCode(Stage5):
    def test_link_form_username_from_getme_and_charset(self):
        res = self.make_link()
        self.assertTrue(res["link"].startswith("https://t.me/mybot?start="))
        code = link_code(res)
        self.assertLessEqual(len(code), 64)
        self.assertRegex(code, r"\Apair_[A-Za-z0-9_-]+\Z")
        self.assertTrue(tg._valid_pair_link_code(code))
        self.assertEqual(res["expires_in_seconds"], 600)
        # Owner rule: the agent must state validity + one-time + reissue.
        for needle in ("valid for 10 minutes", "one-time use",
                       "a new link must be issued"):
            self.assertIn(needle, res["instruction"])

    def test_valid_code_rejects_bad_charset_and_length(self):
        for bad in ("pair_abc!", "pair_" + "a" * 100, "pair_short",
                    "other_" + "a" * 43, "", None, 123,
                    "pair_" + "a" * 19, "pair_" + "a b" * 10):
            self.assertFalse(tg._valid_pair_link_code(bad), bad)
        self.assertTrue(tg._valid_pair_link_code("pair_" + "a" * 43))

    def test_hash_only_storage_no_plaintext_in_state_file(self):
        res = self.make_link()
        code = link_code(res)
        path = os.path.join(os.environ["TELEGRAM_SKILL_HOME"], "state.json")
        with open(path, encoding="utf-8") as fh:
            raw = fh.read()
        self.assertNotIn(code, raw)
        st = tg.load_state()
        self.assertNotIn(code, json.dumps(st))
        self.assertEqual(len(st["pair_link"]["hash"]), 64)

    def test_bootstrap_tap_pending_then_confirm_pairs(self):
        res = self.make_link()
        self.tap(OWNER, link_code(res))
        code, res2, err = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(code, 0, (res2, err))
        self.assertFalse(res2["paired"])
        self.assertTrue(res2["needs_app_confirmation"])
        pend = res2["pair_pending"]
        self.assertEqual((pend["user_id"], pend["chat_id"]), (OWNER, OWNER))
        # The tap alone paired nobody.
        self.assertEqual(tg.load_state()["allowed_chats"], [])
        code, res3, err = self.run_cli(
            "pair-confirm", "--id", pend["id"], "--confirm",
            "--operation-id", f"pair-confirm:{pend['id']}")
        self.assertEqual(code, 0, (res3, err))
        self.assertEqual(res3["paired_chat_ids"], [OWNER])
        st = tg.load_state()
        self.assertEqual(st["allowed_chats"], [OWNER])
        self.assertIn(OWNER, st["owners"])
        self.assertIsNone(st["pair_pending"])
        self.assertTrue(any("Paired" in t for t in self.sent_texts(OWNER)))

    def test_reject_discards_and_never_pairs(self):
        res = self.make_link()
        self.tap(STRANGER, link_code(res))
        _, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        pend = res2["pair_pending"]
        code, res3, _ = self.run_cli("pair-reject", "--id", pend["id"],
                                     "--confirm")
        self.assertEqual(code, 0)
        self.assertEqual(tg.load_state()["allowed_chats"], [])
        self.assertIsNone(tg.load_state()["pair_pending"])
        self.assertTrue(any("رد شد" in t
                            for t in self.sent_texts(STRANGER)))
        # Confirm after reject fails.
        code, _, err = self.run_cli("pair-confirm", "--id", pend["id"],
                                    "--confirm")
        self.assertEqual(code, 4)

    def test_one_time_second_tap_creates_no_second_pending(self):
        res = self.make_link()
        code_str = link_code(res)
        self.tap(OWNER, code_str)
        self.tap(STRANGER, code_str)
        _, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(res2["pair_pending"]["user_id"], OWNER)
        # Link consumed; stranger tap was silent, no notice, no pending swap.
        self.assertIsNone(tg.load_state()["pair_link"])
        self.assertEqual(tg.load_state()["pair_pending"]["user_id"], OWNER)

    def test_expired_link_notice_private_only(self):
        res = self.make_link()
        with tg.state_lock():
            st = tg.load_state()
            st["pair_link"]["expires"] = time.time() - 1
            tg.save_state(st)
        self.tap(OWNER, link_code(res))
        self.run_cli("pair-wait", "--seconds", "1")
        self.assertTrue(any("منقضی" in t for t in self.sent_texts(OWNER)))
        self.assertIsNone(tg.load_state()["pair_pending"])
        self.assertEqual(tg.load_state()["allowed_chats"], [])

    def test_wrong_code_rate_limit_and_notice(self):
        res = self.make_link()
        wrong = "pair_" + "x" * 43
        self.assertNotEqual(wrong, link_code(res))
        for _ in range(5):
            self.tap(STRANGER, wrong)
        # Sixth attempt, even with the right code, is exhausted silently.
        self.tap(STRANGER, link_code(res))
        self.run_cli("pair-wait", "--seconds", "1")
        notices = [t for t in self.sent_texts(STRANGER) if "اشتباه" in t]
        self.assertEqual(len(notices), 5)
        self.assertIsNone(tg.load_state()["pair_pending"])
        self.assertIsNotNone(tg.load_state()["pair_link"])
        # The owner can still use the link.
        self.tap(OWNER, link_code(res))
        _, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(res2["pair_pending"]["user_id"], OWNER)

    def test_group_tap_ignored_and_link_not_consumed(self):
        res = self.make_link()
        self.fake.updates.append(msg(self.uid(), -100,
                                     f"/start {link_code(res)}",
                                     sender=OWNER))
        self.run_cli("pair-wait", "--seconds", "1")
        self.assertIsNone(tg.load_state()["pair_pending"])
        self.assertIsNotNone(tg.load_state()["pair_link"])
        self.assertEqual(self.sent_texts(-100), [])

    def test_plain_start_without_code_grants_nothing(self):
        self.make_link()
        self.fake.updates.append(msg(self.uid(), STRANGER, "/start"))
        self.run_cli("pair-wait", "--seconds", "1")
        self.assertIsNone(tg.load_state()["pair_pending"])
        self.assertEqual(tg.load_state()["allowed_chats"], [])

    def test_stranger_tap_with_existing_owner_needs_both_gates(self):
        self.pair(chat=OWNER, uid=1)
        # Creating the link itself needs the owner tap (auto-approved here
        # by the harness simulating it).
        res = self.make_link()
        self.tap(STRANGER, link_code(res))
        _, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        pend = res2["pair_pending"]
        self.assertEqual(tg.load_state()["allowed_chats"], [OWNER])
        # Without the owner-confirmation tap, confirm fails closed.
        code, res3, _ = self.run_cli("pair-confirm", "--id", pend["id"],
                                     "--confirm",
                                     auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertTrue(res3["owner_confirmation_required"])
        self.assertEqual(tg.load_state()["allowed_chats"], [OWNER])
        # Owner rejects in the app instead: discard.
        code, _, _ = self.run_cli("pair-reject", "--id", pend["id"],
                                  "--confirm")
        self.assertEqual(code, 0)
        self.assertEqual(tg.load_state()["allowed_chats"], [OWNER])
        self.assertEqual(tg.load_state()["owners"], [OWNER])

    def test_pending_expires_before_confirm(self):
        res = self.make_link()
        self.tap(OWNER, link_code(res))
        _, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        pend = res2["pair_pending"]
        with tg.state_lock():
            st = tg.load_state()
            st["pair_pending"]["expires"] = time.time() - 1
            tg.save_state(st)
        code, _, _ = self.run_cli("pair-confirm", "--id", pend["id"],
                                  "--confirm")
        self.assertEqual(code, 4)
        self.assertEqual(tg.load_state()["allowed_chats"], [])

    def test_manual_pair_still_works_and_clears_link(self):
        self.make_link()
        code, res, _ = self.run_cli("pair")
        self.assertEqual(code, 0)
        self.assertIsNone(tg.load_state()["pair_link"])
        self.fake.updates.append(msg(self.uid(), OWNER,
                                     f"/pair {res['code']}"))
        code, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(res2["paired_chat_ids"], [OWNER])

    def test_pair_link_wake_via_watchman_inbox(self):
        # Owner exists + watchman path: tap wakes the agent with the
        # tapping account, marked not-from-owner.
        self.pair(chat=OWNER, uid=1)
        res = self.make_link()
        self.tap(STRANGER, link_code(res))
        code, res2, err = self.run_cli("watch", "--max-loops", "1")
        self.assertEqual(code, 0, (res2, err))
        self.assertEqual(res2["event"], "messages")
        pend_msgs = [m for m in res2["messages"] if m.get("pair_pending")]
        self.assertEqual(len(pend_msgs), 1)
        self.assertFalse(pend_msgs[0]["from_owner"])
        self.assertIn(str(STRANGER), pend_msgs[0]["text"])
        self.assertEqual(tg.load_state()["allowed_chats"], [OWNER])

    def test_reserved_prefix_upd_rejected_for_agent_buttons(self):
        self.pair(chat=OWNER, uid=1)
        code, _, err = self.run_cli(
            "send", "--chat-id", str(OWNER), "--text", "hi",
            "--button", "x|cb:upd:go:abc", "--confirm")
        self.assertEqual(code, 2)
        self.assertIn("reserved", err["error"])
        self.assertIn("upd:", tg.RESERVED_CALLBACK_PREFIXES)


class TestVersionCompare(Stage5):
    def test_matrix(self):
        cases = [
            ("3.7.0-dev", "3.6.1", True),
            ("3.7.0", "3.7.0-dev", True),
            ("3.7.0-dev", "3.7.0", False),
            ("v3.7.0", "3.6.1", True),
            ("3.6.1", "3.6.1", False),
            ("3.6.0", "3.6.1", False),
            ("4.0.0", "3.9.10", True),
            ("3.7.0-rc.1", "3.7.0-dev", True),
            ("3.7.0-rc.2", "3.7.0-rc.10", False),
            ("garbage", "3.6.1", False),
            ("3.7.0", "garbage", False),
            (None, "3.6.1", False),
            ("3.7", "3.6.1", False),
        ]
        for cand, cur, want in cases:
            self.assertEqual(tg.version_newer(cand, cur), want,
                             (cand, cur))


def fake_release(version="3.10.0", notes="تغییرات تازه\n- چیز خوب"):
    return {"version": version, "tag": f"v{version}", "notes": notes,
            "zipball_url": "https://api.github.com/repos/x/y/zipball/v"
                           + version,
            "html_url": "https://github.com/x/y/releases/v" + version}


class UpdateBase(Stage5):
    def setUp(self):
        super().setUp()
        self.pair(chat=OWNER, uid=1)
        self.fake.sent.clear()
        self.fake.calls.clear()

    def check(self, version="3.10.0", notes="تغییرات تازه", **kw):
        with mock.patch.object(tg, "_fetch_latest_release",
                               return_value=fake_release(version, notes)):
            return tg._update_check(notify=True, force=True, **kw)

    def notify_buttons(self):
        # The update notify is a rich message (buttons on the rich
        # form); classic confirms are sendMessage. Accept both: the
        # returned dict always carries a plain "text" view.
        cands = []
        for method, body, _raw in self.fake.calls:
            if not body.get("reply_markup"):
                continue
            if method == "sendRichMessage":
                cands.append(dict(
                    body, text=body["rich_message"]["markdown"],
                    rich=True))
            elif method == "sendMessage":
                cands.append(body)
        self.assertTrue(cands, self.fake.calls)
        rows = cands[-1]["reply_markup"]["inline_keyboard"]
        return cands[-1], {b["text"]: b["callback_data"]
                           for row in rows for b in row}

    def tap_button(self, data, sender=OWNER, chat=OWNER):
        self.fake.updates.append(cb_update(self.uid(), chat, data,
                                           sender=sender))
        updates = [u for u in self.fake.updates
                   if u["update_id"] >= tg.load_state()["offset"]]
        tg._step(updates)


class TestUpdateNotify(UpdateBase):
    def test_notify_format_and_buttons(self):
        report = self.check(notes="ویژگی تازه آمد\n" + "x" * 2000)
        self.assertTrue(report["update_available"])
        self.assertTrue(report["notified"])
        self.assertFalse(report["rich_fallback"])
        sent, buttons = self.notify_buttons()
        self.assertEqual(sent["chat_id"], OWNER)
        # Rich form: heading, version lines in code, changes section.
        self.assertTrue(sent.get("rich"))
        self.assertTrue(sent["rich_message"]["is_rtl"])
        self.assertIn("# 🆕 نسخه جدید اسکیل تلگرام اومد", sent["text"])
        self.assertIn("نسخه جدید: `3.10.0`", sent["text"])
        self.assertIn("## 📋 تغییرات", sent["text"])
        self.assertIn("- ویژگی تازه آمد", sent["text"])
        self.assertLess(len(sent["text"]), 1200)  # notes truncated
        self.assertEqual(set(buttons), {"بله نصب کن ✅", "خیر نصب نکن ❌",
                                        "بعدا یادآوری کن ⏰"})
        for data in buttons.values():
            self.assertTrue(data.startswith("upd:"))
            self.assertLessEqual(len(data.encode()), 64)

    def test_no_notify_when_up_to_date_or_dev_ahead(self):
        for version in ("3.6.1", "3.8.0"):
            self.fake.sent.clear()
            report = self.check(version=version)
            self.assertFalse(report["update_available"], version)
            self.assertFalse(report["notified"], version)
            self.assertEqual(self.fake.sent, [], version)
        # A release one patch newer than the running version (derived,
        # so this never goes stale on a version bump).
        major, minor, patch = (int(x) for x in tg.VERSION.split("."))
        report = self.check(version=f"{major}.{minor}.{patch + 1}")
        self.assertTrue(report["update_available"])  # newer release

    def test_daily_gate_skips_second_check(self):
        self.check()
        with mock.patch.object(tg, "_fetch_latest_release") as fetch:
            report = tg._update_check(notify=True)
        fetch.assert_not_called()
        self.assertEqual(report["skipped"], "checked recently")

    def test_no_duplicate_notify_same_version(self):
        self.check()
        self.fake.sent.clear()
        report = self.check()
        self.assertFalse(report["notified"])
        self.assertEqual(self.fake.sent, [])

    def test_notes_bullets_deduped_capped_no_wall(self):
        notes = ("# v3.10.0\n\n- پیام‌ها مرتب شدند\n"
                 "- پیام‌ها مرتب شدند\n"
                 "## تغییرات\n"
                 "- نسخه‌ها درست نمایش داده می‌شوند\n"
                 + "\n".join(f"- مورد {i} " + "x" * 300
                              for i in range(10))
                 + "\nFull Changelog: https://example.com/x")
        bullets = tg._release_notes_bullets(notes)
        self.assertEqual(bullets.count("پیام‌ها مرتب شدند"), 1)
        self.assertLessEqual(len(bullets), 6)
        self.assertTrue(all(len(b) <= 161 for b in bullets))
        self.assertFalse(any("Full Changelog" in b for b in bullets))
        report = self.check(notes=notes)
        self.assertTrue(report["notified"])
        sent, _buttons = self.notify_buttons()
        self.assertEqual(sent["text"].count("پیام‌ها مرتب شدند"), 1)

    def test_classic_notify_bidi_safe_versions(self):
        text = tg._update_notify_text(
            "3.10.0", "- چیز خوب",
            [{"name": "سرور خودت", "version": "3.7.0-dev",
              "update_available": True}])
        self.assertIn(tg._ltr("3.10.0"), text)
        self.assertIn(tg._ltr(tg.VERSION), text)
        self.assertIn(tg._ltr("3.7.0-dev"), text)
        self.assertIn("📋 تغییرات:", text)
        self.assertIn("• چیز خوب", text)

    def test_rich_definite_rejection_falls_back_classic_buttons(self):
        self.fake.fail["sendRichMessage"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: rich unsupported"})]
        report = self.check()
        self.assertTrue(report["notified"])
        self.assertTrue(report["rich_fallback"])
        sent, buttons = self.notify_buttons()
        self.assertFalse(sent.get("rich"))
        self.assertIn("🆕 نسخه جدید اسکیل تلگرام اومد", sent["text"])
        self.assertEqual(set(buttons), {"بله نصب کن ✅",
                                        "خیر نصب نکن ❌",
                                        "بعدا یادآوری کن ⏰"})

    def test_newer_release_supersedes_pending_old_buttons_dead(self):
        self.check(version="3.10.0")
        _sent, old_buttons = self.notify_buttons()
        old_id = tg.load_state()["update"]["pending"]["id"]
        report = self.check(version="3.11.0")
        self.assertTrue(report["notified"])
        self.assertEqual(report["superseded_version"], "3.10.0")
        pend = tg.load_state()["update"]["pending"]
        self.assertEqual(pend["version"], "3.11.0")
        self.assertNotEqual(pend["id"], old_id)
        # Old message edited to a superseded note without buttons.
        edits = [b for m, b, _ in self.fake.calls
                 if m == "editMessageText"]
        self.assertTrue(any("قدیمی شده" in (e.get("text") or "")
                            and e.get("reply_markup")
                            == {"inline_keyboard": []}
                            for e in edits), edits)
        # Tapping the OLD yes installs/approves nothing.
        self.tap_button(old_buttons["بله نصب کن ✅"])
        pend = tg.load_state()["update"]["pending"]
        self.assertEqual((pend["version"], pend["stage"]),
                         ("3.11.0", "notified"))

    def test_approved_install_never_superseded(self):
        self.check(version="3.10.0")
        _sent, buttons = self.notify_buttons()
        self.tap_button(buttons["بله نصب کن ✅"])
        _sent, buttons2 = self.notify_buttons()
        self.tap_button(buttons2["بله نصب کن ✅"])
        self.assertEqual(
            tg.load_state()["update"]["pending"]["stage"], "approved")
        report = self.check(version="3.10.0")
        self.assertFalse(report["notified"])
        pend = tg.load_state()["update"]["pending"]
        self.assertEqual((pend["version"], pend["stage"]),
                         ("3.10.0", "approved"))

    def test_declined_version_suppressed(self):
        self.check()
        _sent, buttons = self.notify_buttons()
        self.tap_button(buttons["خیر نصب نکن ❌"])
        self.assertTrue(any("نصب نمی‌کنم" in t
                            for t in self.sent_texts(OWNER)))
        self.fake.sent.clear()
        report = self.check()
        self.assertFalse(report["notified"])
        # A newer version still notifies.
        report = self.check(version="3.11.0")
        self.assertTrue(report["notified"])

    def test_snooze_renotifies_after_interval(self):
        self.check()
        _sent, buttons = self.notify_buttons()
        self.tap_button(buttons["بعدا یادآوری کن ⏰"])
        self.assertTrue(any("یادآوری" in t
                            for t in self.sent_texts(OWNER)))
        self.fake.sent.clear()
        report = self.check()
        self.assertFalse(report["notified"])  # still snoozed
        with tg.state_lock():
            st = tg.load_state()
            st["update"]["snooze_until"] = time.time() - 1
            tg.save_state(st)
        report = self.check()
        self.assertTrue(report["notified"])

    def test_first_yes_alone_does_not_install(self):
        self.check()
        _sent, buttons = self.notify_buttons()
        with mock.patch.object(tg, "_perform_update") as perform:
            self.tap_button(buttons["بله نصب کن ✅"])
        perform.assert_not_called()
        pend = tg.load_state()["update"]["pending"]
        self.assertEqual(pend["stage"], "confirm2")
        # Second confirmation message warns about the disconnect.
        sent, buttons2 = self.notify_buttons()
        self.assertIn("قطع می‌کنه", sent["text"])
        self.assertEqual(set(buttons2), {"بله نصب کن ✅", "خیر نصب نکن ❌"})
        # install CLI refuses at confirm2 stage.
        code, _, _ = self.run_cli("update-install", "--id", pend["id"],
                                  "--confirm")
        self.assertEqual(code, 4)

    def test_second_no_suppresses(self):
        self.check()
        _sent, buttons = self.notify_buttons()
        self.tap_button(buttons["بله نصب کن ✅"])
        _sent, buttons2 = self.notify_buttons()
        self.tap_button(buttons2["خیر نصب نکن ❌"])
        st = tg.load_state()
        self.assertIsNone(st["update"]["pending"])
        self.assertEqual(st["update"]["suppressed_version"], "3.10.0")

    def test_non_owner_tap_ignored(self):
        self.check()
        _sent, buttons = self.notify_buttons()
        # Callback from an unpaired chat never reaches the handler.
        self.tap_button(buttons["بله نصب کن ✅"], sender=STRANGER,
                        chat=STRANGER)
        pend = tg.load_state()["update"]["pending"]
        self.assertEqual(pend["stage"], "notified")

    def test_dry_run_reports_without_notify_or_state(self):
        with mock.patch.object(tg, "_fetch_latest_release",
                               return_value=fake_release("3.6.1")):
            code, res, err = self.run_cli("update-check", "--dry-run")
        self.assertEqual(code, 0, (res, err))
        self.assertFalse(res["update_available"])
        self.assertFalse(res["notified"])
        self.assertIn("dev", res["note"])
        self.assertIsNone(tg.load_state()["update"]["last_check"])
        self.assertEqual(self.fake.sent, [])

    def test_relay_command_only_when_configured(self):
        report = self.check()
        self.assertNotIn("relay_update_command", report)
        self.assertEqual(report["relays"], [])
        # Configure a relay behind the latest version.
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["relays"] = [{
                "name": "سرور خودت",
                "relay_url": "https://browser.example.com",
                "secret": "s3cret"}]
            st["update"]["pending"] = None
            st["update"]["notified_version"] = None
            tg.save_state(st)
        with mock.patch.object(
                tg, "_relay_health",
                return_value={"ok": True, "version": "3.6.1",
                              "chrome": True, "chrome_mode": None}):
            report = self.check()
        self.assertEqual(report["relay_update_command"],
                         tg.RELAY_UPDATE_COMMAND)
        self.assertTrue(report["relays"][0]["update_available"])
        sent, _buttons = self.notify_buttons()
        self.assertIn("مرورگر سرور", sent["text"])


def make_archive(version="3.10.0", extra_files=None, skill_md=None,
                 telegram_py=None):
    buf = io.BytesIO()
    root = f"muse-telegram-skill-{version}/connectors/telegram"
    files = {
        "SKILL.md": skill_md or (
            "# Telegram\n\n## Files\n- SKILL.md\n- bin/telegram.py\n"
            "- data/countries.json\n- hooks/watchman-watchdog.sh\n"),
        "bin/telegram.py": telegram_py or (
            f'VERSION = "{version}"\nprint("new")\n'),
        "data/countries.json": '{"countries": []}',
        "hooks/watchman-watchdog.sh": "#!/bin/sh\necho new\n",
    }
    if extra_files:
        files.update(extra_files)
    with zipfile.ZipFile(buf, "w") as zf:
        for rel, content in files.items():
            zf.writestr(f"{root}/{rel}", content)
        zf.writestr(f"muse-telegram-skill-{version}/README.md", "readme")
    return buf.getvalue()


class InstallBase(UpdateBase):
    def setUp(self):
        super().setUp()
        self.skill_dir = os.path.join(self.tmp, "skill")
        for rel, content in (
                ("SKILL.md", "# Telegram\n\n## Files\n- SKILL.md\n"
                             "- bin/telegram.py\n- data/countries.json\n"
                             "- hooks/watchman-watchdog.sh\n"),
                ("bin/telegram.py", f'VERSION = "{tg.VERSION}"\n'),
                ("data/countries.json", '{"countries": [1]}'),
                ("hooks/watchman-watchdog.sh", "#!/bin/sh\necho old\n")):
            path = os.path.join(self.skill_dir, *rel.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(content)
        patcher = mock.patch.object(tg, "_skill_dir",
                                    return_value=self.skill_dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = mock.patch.object(
            tg, "_verify_installed",
            return_value={"doctor_ok": True, "warnings": []})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.archive = make_archive()
        patcher = mock.patch.object(tg, "_github_get",
                                    return_value=self.archive)
        self.github_get = patcher.start()
        self.addCleanup(patcher.stop)

    def approve(self, version="3.10.0"):
        self.check(version=version)
        _sent, buttons = self.notify_buttons()
        self.tap_button(buttons["بله نصب کن ✅"])
        _sent, buttons2 = self.notify_buttons()
        self.tap_button(buttons2["بله نصب کن ✅"])
        pend = tg.load_state()["update"]["pending"]
        self.assertEqual(pend["stage"], "approved")
        return pend

    def skill_file(self, rel):
        with open(os.path.join(self.skill_dir, *rel.split("/")),
                  encoding="utf-8") as fh:
            return fh.read()


class TestUpdateInstall(InstallBase):
    def test_second_yes_wakes_agent_and_install_succeeds(self):
        pend = self.approve()
        wakes = [d["msg"] for d in tg.load_state()["delivered"].values()
                 if (d.get("msg") or {}).get("owner_command")
                 == "update_install"]
        self.assertEqual(len(wakes), 1)
        self.assertIn("update-install", wakes[0]["text"])
        code, res, err = self.run_cli(
            "update-install", "--id", pend["id"], "--confirm",
            "--operation-id", f"update:{pend['id']}")
        self.assertEqual(code, 0, (res, err))
        self.assertTrue(res["installed"])
        self.assertIn('VERSION = "3.10.0"', self.skill_file("bin/telegram.py"))
        self.assertTrue(any("با موفقیت نصب شد" in t
                            and tg._ltr("3.10.0") in t
                            for t in self.sent_texts(OWNER)))
        # State preserved: owner still paired, pending cleared.
        st = tg.load_state()
        self.assertEqual(st["allowed_chats"], [OWNER])
        self.assertIsNone(st["update"]["pending"])
        self.assertTrue(st["update"]["last_result"]["installed"])
        # Backup exists with old files + state.
        self.assertTrue(os.path.isfile(
            os.path.join(res["backup"], "skill", "bin", "telegram.py")))
        self.assertTrue(os.path.isfile(
            os.path.join(res["backup"], "state", "state.json")))
        # Duplicate operation id does not reinstall.
        self.github_get.reset_mock()
        code, res2, _ = self.run_cli(
            "update-install", "--id", pend["id"], "--confirm",
            "--operation-id", f"update:{pend['id']}")
        self.assertEqual(code, 0)
        self.assertTrue(res2["duplicate"])
        self.github_get.assert_not_called()

    def test_install_without_double_confirm_refused(self):
        code, _, _ = self.run_cli("update-install", "--id", "nope",
                                  "--confirm")
        self.assertEqual(code, 4)
        self.github_get.assert_not_called()

    def assert_rolled_back(self, pend):
        code, res, err = self.run_cli(
            "update-install", "--id", pend["id"], "--confirm",
            "--operation-id", f"update:{pend['id']}")
        self.assertEqual(code, 1, (res, err))
        self.assertFalse(res["installed"])
        self.assertTrue(res["rolled_back"])
        self.assertIn(tg.VERSION, self.skill_file("bin/telegram.py"))
        self.assertEqual(self.skill_file("data/countries.json"),
                         '{"countries": [1]}')
        st = tg.load_state()
        self.assertEqual(st["allowed_chats"], [OWNER])  # still connected
        self.assertIsNone(st["update"]["pending"])
        self.assertFalse(st["update"]["last_result"]["installed"])
        self.assertTrue(any("آپدیت نشد" in t
                            for t in self.sent_texts(OWNER)))

    def test_rollback_on_download_failure(self):
        pend = self.approve()
        self.github_get.side_effect = tg.CliError("network down", 1)
        self.assert_rolled_back(pend)

    def test_rollback_on_bad_archive(self):
        pend = self.approve()
        self.github_get.return_value = b"not a zip"
        self.assert_rolled_back(pend)

    def test_rollback_on_version_mismatch(self):
        pend = self.approve()
        self.github_get.return_value = make_archive(version="9.9.9")
        self.assert_rolled_back(pend)

    def test_rollback_on_syntax_error(self):
        pend = self.approve()
        self.github_get.return_value = make_archive(
            telegram_py='VERSION = "3.10.0"\ndef broken(:\n')
        self.assert_rolled_back(pend)

    def test_rollback_on_verify_failure_preserves_live_state(self):
        pend = self.approve()
        # Live changes during install (here a revoke) must survive
        # rollback; only skill files revert (stage 2).
        def bad_verify(skill_dir, version):
            with tg.state_lock():
                st = tg.load_state()
                st["allowed_chats"] = []
                st["owners"] = []
                tg.save_state(st)
            raise tg.CliError("verify failed: getMe", 5)
        with mock.patch.object(tg, "_verify_installed",
                               side_effect=bad_verify):
            code, res, err = self.run_cli(
                "update-install", "--id", pend["id"], "--confirm",
                "--operation-id", f"update:{pend['id']}")
        self.assertEqual(code, 1, (res, err))
        self.assertTrue(res["rolled_back"])
        self.assertIn(tg.VERSION, self.skill_file("bin/telegram.py"))
        self.assertEqual(tg.load_state()["owners"], [])

    def test_rollback_on_restart_step_failure(self):
        # A failure while swapping files (e.g. disk error mid-install)
        # also rolls back: inject at os.replace for the second file.
        pend = self.approve()
        real_replace = os.replace
        calls = {"n": 0}

        def flaky_replace(src, dst):
            if dst.endswith(".update-tmp") is False \
                    and "skill" in dst and src.endswith(".update-tmp"):
                calls["n"] += 1
                if calls["n"] == 2:
                    raise OSError("disk full")
            return real_replace(src, dst)
        with mock.patch.object(tg.os, "replace", flaky_replace):
            self.assert_rolled_back(pend)

    def test_archive_traversal_and_symlink_refused(self):
        pend = self.approve()
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("r/connectors/telegram/SKILL.md", "# x")
            zf.writestr("r/connectors/telegram/bin/telegram.py", "x")
            zf.writestr("r/connectors/telegram/../evil.py", "evil")
        self.github_get.return_value = buf.getvalue()
        self.assert_rolled_back(pend)
        self.assertFalse(os.path.exists(
            os.path.join(self.tmp, "evil.py")))

    def test_manifest_unsafe_path_refused(self):
        pend = self.approve()
        self.github_get.return_value = make_archive(skill_md=(
            "# T\n\n## Files\n- SKILL.md\n- bin/telegram.py\n"
            "- ../../etc/passwd\n"))
        self.assert_rolled_back(pend)

    def test_failed_install_snoozes_renotify(self):
        pend = self.approve()
        self.github_get.side_effect = tg.CliError("down", 1)
        self.assert_rolled_back(pend)
        self.fake.sent.clear()
        report = self.check()
        self.assertFalse(report["notified"])

    def test_relay_command_sent_after_install_only_if_behind(self):
        with tg.state_lock():
            st = tg.load_state()
            st["config"]["relays"] = [{
                "name": "سرور خودت",
                "relay_url": "https://browser.example.com",
                "secret": "s3cret"}]
            tg.save_state(st)
        with mock.patch.object(
                tg, "_relay_health",
                return_value={"ok": True, "version": "3.6.1",
                              "chrome": True, "chrome_mode": None}):
            pend = self.approve()
            code, res, err = self.run_cli(
                "update-install", "--id", pend["id"], "--confirm",
                "--operation-id", f"update:{pend['id']}")
        self.assertEqual(code, 0, (res, err))
        texts = self.sent_texts(OWNER)
        self.assertTrue(any(tg.RELAY_UPDATE_COMMAND in t for t in texts))
        self.assertFalse(any("s3cret" in t for t in texts))


class TestUpdateStateNormalization(Stage5):
    def test_malformed_update_and_pending_dropped(self):
        st = tg._normalize_state({
            "update": {"pending": {"id": "x", "stage": "approved"},
                       "last_check": "soon"},
            "pair_pending": {"id": "y"},
            "pair_link": {"salt": "s"}}, [])
        self.assertIsNone(st["update"]["pending"])
        self.assertIsNone(st["update"]["last_check"])
        self.assertIsNone(st["pair_pending"])
        self.assertIsNone(st["pair_link"])


class TestStage5Docs(Stage5):
    def _read(self, *parts):
        if parts[-1:] == ("SKILL.md",):
            return skill_docs_text()
        root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
        with open(os.path.join(root, *parts), encoding="utf-8") as fh:
            return fh.read()

    def test_install_question_and_flows_documented(self):
        skill = self._read("connectors", "telegram", "SKILL.md")
        self.assertIn(
            "برای نصب کدوم روش رو انتخاب میکنی؟ ۱ نصب دستی ۲ نصب با لینک مستقیم",
            skill)
        for needle in ("pair-link", "pair-confirm", "pair-reject",
                       "needs_app_confirmation", "update-check",
                       "update-install", "upd:", "بعدا یادآوری کن",
                       "آپدیت نشد", "با موفقیت نصب شد"):
            self.assertIn(needle, skill, needle)
        readme = self._read("README.md")
        self.assertIn("۱ نصب دستی ۲ نصب با لینک مستقیم", readme)
        self.assertIn("نسخه جدید اسکیل تلگرام اومد", readme)
        security = self._read("SECURITY.md")
        self.assertIn("256-bit", security)
        self.assertIn("rolled back automatically", security)
        self.assertIn("`upd:`", security)
