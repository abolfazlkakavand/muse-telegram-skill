"""Phase A, group 3: resilience fixes (items 10, 11, 12, 13, 18)."""
import http.client
import os
from unittest import mock

from test_telegram import tg, msg
from test_watch import W


class TestHTTPException(W):                                # item 10
    def test_incomplete_read_and_bad_status_line_are_retried_in_api_and_watch(self):
        orig = self.fake.open
        errs = [http.client.IncompleteRead(b"x"), http.client.BadStatusLine("bad")]

        def flaky(req, timeout):
            if errs:
                raise errs.pop(0)
            return orig(req, timeout)

        tg._open = flaky
        code, res, _ = self.run_cli("me")
        self.assertEqual((code, res["username"]), (0, "mybot"))

        # In watch, IncompleteRead on getUpdates retries instead of crashing with exit 6
        watch_errs = [http.client.IncompleteRead(b"x")]

        def flaky_watch(req, timeout):
            if req.full_url.endswith("/getUpdates") and watch_errs:
                raise watch_errs.pop(0)
            return orig(req, timeout)

        tg._open = flaky_watch
        code, res, _ = self.watch(3)
        self.assertEqual((code, res["event"]), (0, "idle"))

    def test_download_cleans_up_partial_file_on_http_exception(self):
        self.pair()
        self.fake.updates.append(msg(
            10, 111, "", document={"file_id": "D1", "file_name": "a.bin", "file_size": 100}))
        self.run_cli("poll")
        orig = self.fake.open

        class PartialResp:
            def __init__(self):
                self.n = 0

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, size=-1):
                self.n += 1
                if self.n == 1:
                    return b"PARTIAL"
                raise http.client.IncompleteRead(b"PARTIAL")

        def broken_download(req, timeout):
            if "/file/bot" in req.full_url:
                return PartialResp()
            return orig(req, timeout)

        tg._open = broken_download
        code, _, err = self.run_cli("download", "--file-id", "D1")
        self.assertEqual(code, 1)
        self.assertIn("download failed", err["error"])
        ddir = os.path.join(tg.state_dir(), "downloads")
        self.assertEqual(os.listdir(ddir), [])


class TestCorruptUTF8Logs(W):                              # item 11
    def test_corrupt_utf8_in_events_log_does_not_crash_commands_or_crash_exit(self):
        self.pair()
        raw_bad = b'{"t":"2026-01-01T00:00:00Z","event":"bad\xff\xfe"}\n'
        with open(tg.spath("events.log"), "wb") as fh:
            fh.write(raw_bad)

        tg.log_event("after_corrupt", ok=True)
        code, res, _ = self.run_cli("events", "--tail", "20")
        self.assertEqual(code, 0)
        self.assertTrue(any(e.get("event") == "after_corrupt" for e in res["events"]))

        # Original corrupt bytes are preserved intact (not rewritten with U+FFFD)
        with open(tg.spath("events.log"), "rb") as fh:
            disk = fh.read()
        self.assertIn(b"\xff\xfe", disk)
        self.assertNotIn("\ufffd".encode("utf-8"), disk)

        # _crash_exit still logs and produces an unhealthy event
        self.fake.updates.append(msg(10, 111, "boom"))
        with mock.patch.object(tg, "_apply", side_effect=RuntimeError("kaboom")):
            code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (6, "unhealthy"))
        events = self.run_cli("events", "--tail", "20")[1]["events"]
        self.assertTrue(any(e.get("event") == "crash" for e in events))

    def test_corrupt_utf8_in_memory_file_does_not_crash_show_or_size(self):
        with open(tg.spath("memory.md"), "wb") as fh:
            fh.write(tg.MEMORY_HEADER.encode("utf-8") + b"note \xff\xfe end")
        code, res, _ = self.run_cli("memory", "show")
        self.assertEqual(code, 0)
        self.assertIn("note", res["text"])
        code2, res2, _ = self.run_cli("memory", "size")
        self.assertEqual(code2, 0)
        self.assertGreater(res2["chars"], 0)


class TestGroupAnonymousBotPair(W):                        # item 12
    def test_anonymous_group_admin_cannot_pair_or_claim_ownership(self):
        self.put_state(allowed_chats=[-100], owners=[])
        _, res, _ = self.run_cli("pair")
        anon = msg(10, -100, f"/pair {res['code']}", sender=1087968824)
        anon["message"]["from"]["is_bot"] = True
        anon["message"]["sender_chat"] = {"id": -100, "type": "supergroup"}
        self.fake.updates.append(anon)
        self.watch()
        st = tg.load_state()
        self.assertEqual(st["owners"], [])
        self.assertEqual(st["owner_of"], {})
        self.assertEqual(st["delivered"], {})
        self.assertIsNotNone(st["pair"])                     # real owner can still pair

        # Also rejected for an unpaired group and any generic bot
        bot_msg = msg(11, -200, f"/pair {res['code']}", sender=555)
        bot_msg["message"]["from"]["is_bot"] = True
        self.fake.updates.append(bot_msg)
        self.watch()
        self.assertNotIn(-200, tg.load_state()["allowed_chats"])

        # Real human owner succeeds with the same still-active code
        self.fake.updates.append(msg(12, -100, f"/pair {res['code']}", sender=42))
        code, r, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual((code, r["paired_chat_ids"]), (0, [-100]))
        self.assertEqual(tg.load_state()["owner_of"], {"-100": 42})


class TestRememberFilesAfterFilter(W):                     # item 13
    def test_stranger_files_in_group_do_not_enter_or_evict_seen_files(self):
        self.pair(chat=-100, sender=42)
        self.fake.updates.append(msg(
            10, -100, "/muse owner doc", sender=42,
            document={"file_id": "OWNER_F", "file_name": "o.pdf", "file_size": 10}))
        self.watch()
        self.assertIn("OWNER_F", tg.load_state()["seen_files"])

        with mock.patch.object(tg, "SEEN_FILES_MAX", 2):
            for i in range(5):
                self.fake.updates.append(msg(
                    20 + i, -100, "/muse spam file", sender=999,
                    document={"file_id": f"SPAM_{i}", "file_name": "s.pdf", "file_size": 5}))
            self.watch()
        sf = tg.load_state()["seen_files"]
        self.assertEqual(list(sf), ["OWNER_F"])

    def test_held_owner_file_is_remembered_only_after_repair(self):
        self.put_state(allowed_chats=[-100], owners=[])
        self.fake.updates += [
            msg(10, -100, "stranger", sender=999,
                document={"file_id": "STRANGER_H", "file_name": "s.pdf", "file_size": 5}),
            msg(11, -100, "owner", sender=42,
                document={"file_id": "OWNER_H", "file_name": "o.pdf", "file_size": 5}),
        ]
        self.watch()
        self.assertEqual(tg.load_state()["seen_files"], {})
        _, res, _ = self.run_cli("pair")
        self.fake.updates.append(msg(12, -100, f"/pair {res['code']}", sender=42))
        self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(list(tg.load_state()["seen_files"]), ["OWNER_H"])


class TestMultiChatAckUpto(W):                             # item 18
    def test_ack_upto_only_acknowledges_messages_of_the_same_chat(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=222, uid=2)
        self.fake.updates += [
            msg(10, 111, "chat one"),
            msg(11, 222, "chat two first"),
            msg(12, 222, "chat two second"),
        ]
        _, res, _ = self.watch()
        self.assertEqual(res["ack_ids"], [10, 11, 12])
        self.assertIn("ack only its ids", res["next"])

        code, out, _ = self.run_cli("ack", "--upto", "12")
        self.assertEqual((code, out["acked"]), (0, 2))
        self.assertEqual(list(tg.load_state()["delivered"]), ["10"])
