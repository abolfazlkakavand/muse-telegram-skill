"""Phase B: state validation, permissions, leftovers, scrub and JSON type checks
(items 8, 9, 19, 21, 31, 32)."""
import io
import os
import threading
from unittest import mock

from test_telegram import tg, msg
from test_watch import W


class TestStateNormalizationAndAckLog(W):                  # item 8
    def test_owner_of_keeps_negative_group_keys_and_drops_bad_and_non_ascii_keys(self):
        tg._write_json_file(tg.spath("state.json"), {
            "version": 3, "offset": 5, "allowed_chats": [-1001234567890, 111],
            "owners": [42],
            "owner_of": {
                "-1001234567890": 42,
                "111": 111,
                "not_a_number": 99,
                "²": 77,
                "-abc": 88,
            },
            "delivered": {
                "10": {"msg": {"chat_id": 111, "update_id": 10, "message_id": 1, "text": "ok"},
                       "n": 1, "until": 100.0, "delivered_at": 50.0, "held": False},
                "11": {"msg": {"chat_id": -1001234567890, "update_id": 11, "message_id": 2, "text": "h"},
                       "n": 0, "until": 0, "held": True},
                "²": {"msg": {"chat_id": 111, "update_id": 12, "message_id": 3, "text": "bad"},
                      "n": 0, "until": 0},
                "-5": {"msg": {"chat_id": 111, "update_id": 13, "message_id": 4, "text": "neg"},
                       "n": 0, "until": 0},
            },
            "config": {
                "max_errors": 0,            # valid (Phase A: unlimited)
                "batch_wait": "bad",        # invalid -> dropped to default
                "rotate_after": 99999,      # out of range -> dropped
                "lease_seconds": True,      # bool is not int -> dropped
                "ack": "invalid_mode",      # invalid -> dropped
            },
        })
        st = tg.load_state()
        self.assertEqual(st["owner_of"], {"-1001234567890": 42, "111": 111})
        self.assertEqual(sorted(st["delivered"]), ["10", "11"])
        self.assertEqual(st["delivered"]["10"]["delivered_at"], 50.0)
        self.assertTrue(st["delivered"]["11"]["held"])
        self.assertEqual(st["config"], {"max_errors": 0})
        self.assertEqual(tg.cfg(st, "max_errors"), 0)
        self.assertEqual(tg.cfg(st, "batch_wait"), tg.DEFAULT_CONFIG["batch_wait"])
        # _due and lease must not crash
        self.assertEqual(self.watch()[0], 0)

    def test_ack_ids_logs_acked_ids_in_events_log(self):
        self.pair()
        self.fake.updates += [msg(10, 111, "a"), msg(11, 111, "b")]
        self.watch()
        code, res, _ = self.run_cli("ack", "--ids", "10,11")
        self.assertEqual((code, res["acked"]), (0, 2))
        events = self.run_cli("events", "--tail", "10")[1]["events"]
        ack_ev = [e for e in events if e["event"] == "ack"][-1]
        self.assertEqual(ack_ev["ids"], [10, 11])
        self.assertEqual(ack_ev["messages"], 2)


class TestDeepStateValidation(W):                          # item 9
    def test_four_verified_malformed_fields_never_crash(self):
        self.pair()
        st = tg.load_state()
        st["config"] = {"batch_wait": "three"}
        st["session"] = {"id": "s1", "started": "2026-01-01T00:00:00Z",
                         "handled": "five", "rotating_until": "never"}
        st["pair"] = {"salt": "aa", "hash": "bb", "expires": tg.time.time() + 600,
                      "tries": "zero", "by_user": "corrupt", "by_chat": "corrupt"}
        st["seen_files"] = {"F1": {"chat_id": 111, "size": "huge", "name": "a.bin"}}
        st["delivered"] = {"10": {"msg": {"chat_id": 111, "update_id": 10,
                                          "message_id": 10, "text": "hi"},
                                  "n": 1, "until": 0}}
        tg._write_json_file(tg.spath("state.json"), st)

        loaded = tg.load_state()
        self.assertEqual(tg.cfg(loaded, "batch_wait"), tg.DEFAULT_CONFIG["batch_wait"])
        self.assertEqual(loaded["session"]["handled"], 0)
        self.assertEqual(loaded["pair"]["by_user"], {})
        self.assertNotIn("by_chat", loaded["pair"])
        self.assertIsNone(loaded["seen_files"]["F1"]["size"])

        # None of these operations crash:
        self.assertEqual(self.run_cli("ack", "--ids", "10")[0], 0)
        self.fake.files["photos/file_1.jpg"] = b"DATA"
        self.assertEqual(self.run_cli("download", "--file-id", "F1")[0], 0)
        self.assertIs(tg.try_pair(loaded, msg(20, 111, "/pair 12345678")["message"]), False)
        events = self.run_cli("events", "--tail", "20")[1]["events"]
        self.assertTrue(any(e["event"] == "state_normalized" for e in events))

    def test_corrupt_critical_fields_recover_from_backup_or_fail_clearly(self):
        st = tg.load_state()
        st["offset"] = 42
        st["allowed_chats"] = [111]
        tg.save_state(st)
        st["offset"] = 43
        tg.save_state(st)                                    # backup now has offset=42, [111]

        # Valid JSON, damaged critical fields -> recovers from .bak
        tg._write_json_file(tg.spath("state.json"), {
            "version": 3, "offset": "bad", "allowed_chats": "oops"})
        recovered = tg.load_state()
        self.assertEqual((recovered["offset"], recovered["allowed_chats"]), (42, [111]))
        events = self.run_cli("events", "--tail", "10")[1]["events"]
        self.assertTrue(any(e["event"] == "state_recovered_from_backup" for e in events))

        # Both state.json and .bak have damaged critical fields -> exit 5, not silent empty
        tg._write_json_file(tg.spath("state.json.bak"), {
            "version": 3, "offset": "bad", "allowed_chats": "oops"})
        with self.assertRaises(tg.CliError) as cm:
            tg.load_state()
        self.assertEqual(cm.exception.code, 5)


class TestDirectoryPermissions(W):                         # item 19
    def test_existing_loose_directories_are_tightened_to_0700(self):
        sdir = tg.state_dir()
        ddir = os.path.join(sdir, "downloads")
        hdir = os.path.join(sdir, "hook")
        os.makedirs(ddir, exist_ok=True)
        os.makedirs(hdir, exist_ok=True)
        for d in (sdir, ddir, hdir):
            os.chmod(d, 0o755)

        self.pair()
        self.fake.updates.append(msg(
            10, 111, "", document={"file_id": "D1", "file_name": "a.txt", "file_size": 4}))
        self.run_cli("poll")
        self.fake.files["photos/file_1.jpg"] = b"1234"
        self.assertEqual(self.run_cli("download", "--file-id", "D1")[0], 0)
        tg.decide_hook(tg.time.time(), True)

        for d in (sdir, ddir, hdir):
            self.assertEqual(os.stat(d).st_mode & 0o777, 0o700, d)


class TestV310Leftovers(W):                                # item 21
    def test_non_dict_state_logs_and_recovers_from_backup(self):
        st = tg.load_state()
        st["offset"] = 17
        st["allowed_chats"] = [111]
        tg.save_state(st)
        st["offset"] = 18
        tg.save_state(st)                                    # .bak has offset=17

        with open(tg.spath("state.json"), "w") as fh:
            fh.write("[]")
        recovered = tg.load_state()
        self.assertEqual((recovered["offset"], recovered["allowed_chats"]), (17, [111]))
        events = self.run_cli("events", "--tail", "20")[1]["events"]
        self.assertTrue(any(e["event"] == "state_invalid_root" for e in events))
        self.assertTrue(any(e["event"] == "state_recovered_from_backup" for e in events))

        # Without a valid backup, non-dict state fails clearly instead of silent blank
        os.unlink(tg.spath("state.json.bak"))
        with self.assertRaises(tg.CliError) as cm:
            tg.load_state()
        self.assertEqual(cm.exception.code, 5)

    def test_otherbot_command_fetches_username_when_unknown(self):
        self.pair()
        self.put_state(bot_username=None)
        new, natives, _ = tg._apply([msg(10, 111, "/stop@otherbot")])
        self.assertEqual(len(new), 1)                        # not treated as our /stop
        self.assertEqual(natives, [])
        self.assertEqual(tg.load_state()["bot_username"], "mybot")

    def test_memory_refresh_workflow(self):
        with mock.patch("sys.stdin", io.StringIO("Stable: prefers Persian")):
            self.assertEqual(self.run_cli("memory", "write")[0], 0)
        _, first, _ = self.run_cli("memory", "show")
        merged = first["text"] + "\nMilestone: finished Phase B"
        with mock.patch("sys.stdin", io.StringIO(merged)):
            self.assertEqual(self.run_cli("memory", "write")[0], 0)
        _, second, _ = self.run_cli("memory", "show")
        self.assertIn("Milestone: finished Phase B", second["text"])

    def test_hook_lock_serializes_concurrent_decide_hook_calls(self):
        now = 1_700_000_000.0
        self.pair(); self.hb(500, now)
        results = []

        def worker(i):
            results.append(tg.decide_hook(now + i, False)["action"])

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(results.count("wake"), 1)  # one notice pair
        self.assertEqual(results.count("silent"), 5)
        hs = tg._read_json_file(os.path.join(tg.spath("hook"), "state.json"), {})
        self.assertEqual(len(hs["restarts"]), 1)

    def test_ack_ids_reports_unknown_ids(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hi"))
        self.watch()
        # Future ids are rejected (v3.9.23): acking one would
        # silently drop that message when it arrives.
        code, res, _ = self.run_cli("ack", "--ids", "10,999,1000")
        self.assertNotEqual(code, 0)
        code, res, _ = self.run_cli("ack", "--ids", "10,9")
        self.assertEqual((code, res["acked"], res["unknown_ids"]), (0, 1, [9]))


class TestScrubRawTokens(W):                               # item 31
    def test_scrubs_raw_tokens_prefixed_tokens_webhook_urls_and_keeps_punctuation(self):
        raw_tok = "123456789:AAH0123456789abcdefGHIJKLMNOPQRSTUV"
        self.assertEqual(tg.scrub(f"pasted {raw_tok} here"), "pasted [redacted] here")
        self.assertEqual(
            tg.scrub(f"https://example.com/hook/{raw_tok}/events"),
            "https://example.com/hook/[redacted]/events")
        self.assertEqual(
            tg.scrub("bot1234567:AAAAAAAAAAAAAAAAAAAAAAAAA/getMe"),
            "[redacted]/getMe")
        self.assertEqual(
            tg.scrub("failed (hsurr:abc123:def456), retrying."),
            "failed ([redacted]), retrying.")
        # Non-token short colon string is not false-positived
        self.assertEqual(tg.scrub("port 123456:short ok"), "port 123456:short ok")


class TestSanitizeAndJsonTypes(W):                         # item 32
    def test_cmd_me_cleans_first_name_control_and_bidi_chars(self):
        self.fake.m_getMe = lambda b: {
            "id": 1, "username": "mybot", "first_name": "My\x00 \u202eBot"}
        code, res, _ = self.run_cli("me")
        self.assertEqual((code, res["name"]), (0, "My Bot"))

    def test_read_json_file_checks_type_against_default(self):
        hp = tg.spath("health.json")
        for bad in ("[]", "null", "123", '"str"'):
            with open(hp, "w") as fh:
                fh.write(bad)
            self.assertEqual(tg._read_json_file(hp, {}), {})
        # gather_status and _health must not crash on list health.json
        with open(hp, "w") as fh:
            fh.write("[]")
        self.assertEqual(self.run_cli("status")[0], 0)
        tg._health(True)
        self.assertEqual(tg._read_json_file(hp, {})["consecutive_errors"], 0)

    def test_memory_only_strips_header_at_start_of_file(self):
        body = "line 1\n" + tg.MEMORY_HEADER + "line 2"
        with open(tg.spath("memory.md"), "w", encoding="utf-8") as fh:
            fh.write(tg.MEMORY_HEADER + body)
        code, res, _ = self.run_cli("memory", "show")
        self.assertEqual((code, res["text"]), (0, body))
        # When header does not appear at start, mid-text occurrence is preserved
        with open(tg.spath("memory.md"), "w", encoding="utf-8") as fh:
            fh.write(body)
        code2, res2, _ = self.run_cli("memory", "show")
        self.assertEqual((code2, res2["text"]), (0, body))
