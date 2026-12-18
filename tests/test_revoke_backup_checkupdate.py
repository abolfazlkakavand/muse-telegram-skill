"""Revoke backup/restore + /checkupdate (release 3.7.0).

Revoke (and a bot-removed group cleanup) writes a local, secret-free
backup of the chat's alarms/group settings/safe config BEFORE deleting
anything. After the same owner re-pairs, pair-wait/pair-confirm carry
the offer flag; restoring needs the explicit yes (--confirm) plus the
owner tap, merges without duplicating alarms, and skips+reports
one-time alarms whose moment passed. /checkupdate is a private owner
command: fully native zero-token (ack + check + honest result, no wake);
in a group it is ignored. `update-check --explicit` notifies even a
declined/snoozed/already-notified version, without duplicating a
pending notify flow.
"""
import json
import os
import time
from unittest import mock

from test_telegram import tg, msg, Base

OWNER = 111
GROUP = -100


class RevokeBase(Base):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(
            tg, "_fetch_latest_release",
            side_effect=tg.CliError("offline in tests", 1))
        patcher.start()
        self.addCleanup(patcher.stop)
        self._uid = 100

    def uid(self):
        self._uid += 1
        return self._uid

    def seed_state(self, **kw):
        with tg.state_lock():
            st = tg.load_state()
            st.update(kw)
            tg.save_state(st)
        return tg.load_state()

    def daily(self, sid="a1", chat=OWNER, text="یادآوری روزانه", **kw):
        sc = {"id": sid, "kind": "daily", "mode": "wake", "chat_id": chat,
              "text": text, "next_run": time.time() + 3600,
              "spec": "daily 09:00", "fired_at": None, "time_hm": "09:00",
              "telegram_delivery": True}
        sc.update(kw)
        return sc

    def once(self, sid="o1", chat=OWNER, text="یک‌باره", when=None):
        return {"id": sid, "kind": "once", "mode": "wake", "chat_id": chat,
                "text": text,
                "next_run": when if when is not None else time.time() + 7200,
                "spec": "once", "fired_at": None}

    def paired_owner_with_alarms(self):
        self.pair(OWNER)
        self.seed_state(
            schedules=[self.daily(), self.once()],
            config={"timezone": "Asia/Tehran", "rotate_after": 80,
                    "relay_url": "https://browser.example.com",
                    "relays": [{"name": "srv",
                                "relay_url": "https://browser.example.com",
                                "secret": "RELAY-SECRET-XYZ"}]},
            ever_paired=True)

    def revoke(self, chat=OWNER):
        code, res, err = self.run_cli("revoke", "--chat-id", str(chat))
        self.assertEqual(code, 0, (res, err))
        return res

    def backup_files(self):
        d = os.path.join(os.environ["TELEGRAM_SKILL_HOME"],
                         "revoke-backups")
        if not os.path.isdir(d):
            return []
        return [os.path.join(d, n) for n in sorted(os.listdir(d))
                if n.endswith(".json")]


class TestRevokeBackupContents(RevokeBase):
    def test_backup_written_before_delete_with_alarms_and_safe_config(self):
        self.paired_owner_with_alarms()
        res = self.revoke()
        self.assertTrue(res["revoked"])
        backup = res["revoke_backup"]
        self.assertIsNotNone(backup)
        self.assertEqual(backup["schedules"], 2)
        self.assertEqual(backup["chat_id"], OWNER)
        # alarms are gone from live state...
        self.assertEqual(tg.load_state()["schedules"], [])
        # ...and present in the backup file, with safe config only.
        files = self.backup_files()
        self.assertEqual(len(files), 1)
        with open(files[0], encoding="utf-8") as fh:
            raw = fh.read()
        rec = json.loads(raw)
        self.assertEqual([s["id"] for s in rec["schedules"]], ["a1", "o1"])
        self.assertEqual(rec["config"]["timezone"], "Asia/Tehran")
        self.assertEqual(rec["config"]["rotate_after"], 80)
        self.assertEqual(rec["memory"], {"file": "memory.md",
                                         "chat_scoped": False})
        # No secrets of any kind ride along.
        for secret in ("RELAY-SECRET-XYZ", "relay_url", "relays",
                       "secret", "pair", "owner_confirmations",
                       "operation_ledger", "delivered"):
            self.assertNotIn(secret, raw, secret)
        self.assertEqual(os.stat(files[0]).st_mode & 0o777, 0o600)

    def test_revoke_of_unpaired_chat_writes_no_backup(self):
        self.pair(OWNER)
        res = self.revoke(chat=222)
        self.assertFalse(res["revoked"])
        self.assertIsNone(res["revoke_backup"])
        self.assertEqual(self.backup_files(), [])

    def test_group_backup_carries_group_settings(self):
        self.pair(OWNER)
        self.seed_state(
            allowed_chats=[OWNER, GROUP],
            owner_of={str(OWNER): OWNER, str(GROUP): OWNER},
            owners=[OWNER], ever_paired=True,
            group_mode={str(GROUP): "allowlist"},
            group_allowlist={str(GROUP): [555]},
            group_role={str(GROUP): {"role": "control",
                                     "control_tasks": ["گزارش روزانه"],
                                     "awaiting_tasks": False,
                                     "awaiting_since": None}},
            schedules=[self.daily(sid="g1", chat=GROUP)])
        res = self.revoke(chat=GROUP)
        self.assertTrue(res["revoke_backup"]["has_group_settings"])
        with open(self.backup_files()[0], encoding="utf-8") as fh:
            rec = json.load(fh)
        self.assertEqual(rec["group"]["mode"], "allowlist")
        self.assertEqual(rec["group"]["allowlist"], [555])
        self.assertEqual(rec["group"]["control_tasks"], ["گزارش روزانه"])
        st = tg.load_state()
        self.assertNotIn(str(GROUP), st["group_mode"])
        self.assertEqual(st["schedules"], [])

    def test_retention_keeps_newest_few_per_chat(self):
        self.paired_owner_with_alarms()
        for i in range(5):
            with tg.state_lock():
                st = tg.load_state()
                tg._write_revoke_backup(st, OWNER, "revoke")
        self.assertEqual(len(self.backup_files()),
                         tg.REVOKE_BACKUP_KEEP_PER_CHAT)
        code, res, _ = self.run_cli("revoke-backups")
        self.assertEqual(code, 0)
        self.assertEqual(res["count"], tg.REVOKE_BACKUP_KEEP_PER_CHAT)


class TestRestoreFlow(RevokeBase):
    def revoke_and_repair(self):
        self.paired_owner_with_alarms()
        backup = self.revoke()["revoke_backup"]
        # Re-pair the same owner with a typed code.
        code, res, _ = self.run_cli("pair")
        self.assertEqual(code, 0, res)
        self.fake.updates.append(
            msg(self.uid(), OWNER, f"/pair {res['code']}"))
        code, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(code, 0, res2)
        return backup, res2

    def test_offer_flag_on_repair_and_restore_yes(self):
        backup, pair_res = self.revoke_and_repair()
        offer = pair_res["revoke_backup"]
        self.assertEqual(offer["id"], backup["id"])
        self.assertIn("پشتیبان قبلی هست، برگردانمش؟", offer["offer"])
        # Nothing restored yet: the yes has not been given.
        self.assertEqual(tg.load_state()["schedules"], [])
        code, res, err = self.run_cli(
            "revoke-restore", "--id", backup["id"], "--confirm",
            "--operation-id", f"revoke-restore:{backup['id']}")
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(len(res["restored_schedules"]), 2)
        self.assertEqual(res["expired_skipped"], [])
        self.assertFalse(res["memory_touched"])
        st = tg.load_state()
        self.assertEqual(sorted(s["id"] for s in st["schedules"]),
                         ["a1", "o1"])
        self.assertEqual(st["config"]["rotate_after"], 80)
        # Relay config was not in the backup and is untouched.
        self.assertEqual(st["config"]["relays"][0]["secret"],
                         "RELAY-SECRET-XYZ")

    def test_decline_keeps_backup_and_delete_removes_it(self):
        backup, _pair_res = self.revoke_and_repair()
        # Decline = simply not restoring; the backup stays listed.
        code, res, _ = self.run_cli("revoke-backups")
        self.assertEqual([b["id"] for b in res["backups"]],
                         [backup["id"]])
        self.assertEqual(tg.load_state()["schedules"], [])
        code, res, err = self.run_cli(
            "revoke-backup-delete", "--id", backup["id"], "--confirm")
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(self.backup_files(), [])

    def test_restore_needs_confirm_and_owner_tap(self):
        backup, _ = self.revoke_and_repair()
        code, res, _ = self.run_cli("revoke-restore", "--id",
                                    backup["id"])
        self.assertEqual(code, 3)
        self.assertTrue(res["confirmation_required"])
        code, res, _ = self.run_cli(
            "revoke-restore", "--id", backup["id"], "--confirm",
            auto_owner_approve=False)
        self.assertEqual(code, 3)
        self.assertTrue(res["owner_confirmation_required"])
        self.assertEqual(tg.load_state()["schedules"], [])

    def test_restore_dedupes_and_is_repeatable(self):
        backup, _ = self.revoke_and_repair()
        # The owner recreated the same daily alarm by hand meanwhile.
        self.seed_state(schedules=[self.daily(sid="manual1")])
        code, res, err = self.run_cli(
            "revoke-restore", "--id", backup["id"], "--confirm",
            "--operation-id", "restore-1")
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["duplicates_skipped"], ["یادآوری روزانه"])
        self.assertEqual(len(res["restored_schedules"]), 1)  # the once
        # A second restore (new operation id) duplicates nothing.
        code, res, err = self.run_cli(
            "revoke-restore", "--id", backup["id"], "--confirm",
            "--operation-id", "restore-2")
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["restored_schedules"], [])
        self.assertEqual(len(tg.load_state()["schedules"]), 2)

    def test_expired_once_skipped_and_reported_recurring_recomputed(self):
        self.pair(OWNER)
        past = time.time() - 3600
        self.seed_state(
            schedules=[self.once(sid="old", text="گذشته", when=past),
                       self.daily(sid="d1", next_run=past)],
            config={"timezone": "Asia/Tehran"}, ever_paired=True)
        backup = self.revoke()["revoke_backup"]
        code, res, _ = self.run_cli("pair")
        self.fake.updates.append(
            msg(self.uid(), OWNER, f"/pair {res['code']}"))
        code, _res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(code, 0)
        code, res, err = self.run_cli(
            "revoke-restore", "--id", backup["id"], "--confirm")
        self.assertEqual(code, 0, (res, err))
        self.assertEqual([e["text"] for e in res["expired_skipped"]],
                         ["گذشته"])
        self.assertIsNotNone(res["expired_skipped"][0]["was_at"])
        scheds = tg.load_state()["schedules"]
        self.assertEqual([s["id"] for s in scheds], ["d1"])
        self.assertGreater(scheds[0]["next_run"], time.time())

    def test_stranger_repair_gets_no_offer_and_cannot_restore(self):
        self.paired_owner_with_alarms()
        backup = self.revoke()["revoke_backup"]
        # A stranger pairs the same private chat id is impossible (the
        # chat id IS the user id), so use a group: owner revokes it,
        # a stranger re-pairs it with a code.
        self.seed_state(allowed_chats=[OWNER], owners=[OWNER],
                        owner_of={str(OWNER): OWNER}, ever_paired=True,
                        schedules=[self.daily(sid="g1", chat=GROUP)],
                        group_mode={str(GROUP): "everyone"})
        # Put the group back as paired, then revoke it for its backup.
        self.seed_state(allowed_chats=[OWNER, GROUP],
                        owner_of={str(OWNER): OWNER, str(GROUP): OWNER})
        gbackup = self.revoke(chat=GROUP)["revoke_backup"]
        self.assertIsNotNone(gbackup)
        code, res, _ = self.run_cli("pair")
        self.assertEqual(code, 0, res)
        self.fake.updates.append(
            msg(self.uid(), GROUP, f"/pair {res['code']}", sender=999))
        code, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(code, 0, res2)
        self.assertNotIn("revoke_backup", res2)
        # And restoring the owner's group backup now fails closed:
        # the group's owner is the stranger, not the backup's owner.
        code, res, err = self.run_cli(
            "revoke-restore", "--id", gbackup["id"], "--confirm")
        self.assertNotEqual(code, 0)
        self.assertEqual(tg.load_state()["schedules"], [])


class TestCheckUpdate(RevokeBase):
    def apply(self, updates):
        return tg._apply(updates, include_edited=True, edits_in_place=True)

    def test_menu_has_checkupdate_fa_description(self):
        names = [c["command"] for c in tg.BOT_COMMANDS]
        self.assertIn("checkupdate", names)
        self.assertEqual(len(names), 16)
        fa = {c["command"]: c["description"]
              for c in tg.BOT_COMMANDS_FA}
        self.assertEqual(fa["checkupdate"], "بررسی نسخهٔ جدید")
        group = [c["command"] for c in tg.BOT_COMMANDS
                 if c["command"] in tg.GROUP_COMMAND_NAMES]
        self.assertNotIn("checkupdate", group)

    def test_owner_private_tap_is_native_no_wake(self):
        self.pair(OWNER)
        new, natives, _paired = self.apply(
            [msg(self.uid(), OWNER, "/checkupdate")])
        self.assertEqual(new, [])
        self.assertIn(("checkupdate", {"chat_id": OWNER}), natives)
        release = {"version": tg.VERSION, "tag": "v" + tg.VERSION,
                   "notes": "", "zipball_url": "https://x",
                   "html_url": None}
        with mock.patch.object(tg, "_fetch_latest_release",
                               return_value=release):
            tg._effects(new, natives, [], [], "none")
        self.assertTrue(any("دارم بررسی می‌کنم" in s["text"]
                            for s in self.fake.sent))
        self.assertTrue(any("آخرین نسخه نصبه" in s["text"]
                            for s in self.fake.sent))

    def test_group_checkupdate_ignored(self):
        self.pair(OWNER)
        self.seed_state(allowed_chats=[OWNER, GROUP],
                        owner_of={str(OWNER): OWNER, str(GROUP): OWNER},
                        owners=[OWNER], ever_paired=True)
        new, natives, _ = self.apply(
            [msg(self.uid(), GROUP, "/checkupdate", sender=OWNER)])
        self.assertEqual(new, [])
        self.assertNotIn("checkupdate", [k for k, _ in natives])

    def test_explicit_check_notifies_despite_suppression(self):
        self.pair(OWNER)
        release = {"version": "9.9.9", "tag": "v9.9.9",
                   "notes": "تغییرات تازه", "zipball_url": "https://x",
                   "html_url": None}
        with tg.state_lock():
            st = tg.load_state()
            st["update"]["suppressed_version"] = "9.9.9"
            st["update"]["notified_version"] = "9.9.9"
            tg.save_state(st)
        with mock.patch.object(tg, "_fetch_latest_release",
                               return_value=release):
            # Plain forced check: suppressed, no notify.
            code, res, _ = self.run_cli("update-check", "--force",
                                        "--notify")
            self.assertEqual(code, 0, res)
            self.assertTrue(res["update_available"])
            self.assertFalse(res["notified"])
            # Explicit owner ask: notify goes out with buttons.
            code, res, _ = self.run_cli("update-check", "--force",
                                        "--notify", "--explicit")
            self.assertEqual(code, 0, res)
            self.assertTrue(res["notified"])
            notify = [b for m, b, _ in self.fake.calls
                      if m == "sendRichMessage"
                      and "نسخه جدید" in b["rich_message"]["markdown"]]
            self.assertEqual(len(notify), 1)
            self.assertIn("9.9.9", notify[0]["rich_message"]["markdown"])
            # Again while pending: reported, not duplicated.
            code, res, _ = self.run_cli("update-check", "--force",
                                        "--notify", "--explicit")
            self.assertEqual(code, 0, res)
            self.assertFalse(res["notified"])
            self.assertEqual(res["pending_version"], "9.9.9")
            self.assertEqual(len([b for m, b, _ in self.fake.calls
                                  if m == "sendRichMessage"
                                  and "نسخه جدید" in
                                  b["rich_message"]["markdown"]]), 1)

    def test_version_is_370(self):
        self.assertEqual(tg.VERSION, "3.9.60")


class TestRecoveryRepair(RevokeBase):
    def test_after_last_owner_revoked_pairing_works_sensitive_stays_closed(self):
        self.paired_owner_with_alarms()
        self.revoke()
        # Sensitive operations stay closed with no owner to tap...
        code, res, err = self.run_cli(
            "config", "set", "rotate_after", "60",
            auto_owner_approve=False)
        self.assertEqual(code, 4)
        # ...but recovery pairing (link + app confirmation) works and
        # carries the restore offer.
        code, res, err = self.run_cli("pair-link")
        self.assertEqual(code, 0, (res, err))
        link_code = res["link"].split("start=", 1)[1]
        self.fake.updates.append(
            msg(self.uid(), OWNER, f"/start {link_code}"))
        code, res2, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(code, 0, res2)
        self.assertTrue(res2["needs_app_confirmation"])
        pend_id = res2["pair_pending"]["id"]
        code, res3, err = self.run_cli(
            "pair-confirm", "--id", pend_id, "--confirm",
            "--operation-id", f"pair-confirm:{pend_id}")
        self.assertEqual(code, 0, (res3, err))
        self.assertIn("revoke_backup", res3)
        self.assertIn("پشتیبان قبلی هست، برگردانمش؟",
                      res3["revoke_backup"]["offer"])
