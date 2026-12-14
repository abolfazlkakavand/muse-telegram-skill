"""Phase A, group 4: live edited messages (item 34) and typing keepalive (item 35)."""
from unittest import mock

from test_telegram import tg, msg
from test_watch import W

ERR500 = {"ok": False, "error_code": 500, "description": "fail"}


def edited_msg(update_id, message_id, chat, text, sender=None, **extra):
    u = msg(update_id, chat, text, sender=sender, **extra)
    m = u.pop("message")
    m["message_id"] = message_id
    return {"update_id": update_id, "edited_message": m}


class TestEditedMessagesLive(W):                           # item 34
    def test_edit_to_unacked_undelivered_message_updates_in_place(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        self.fake.script = [
            [msg(10, 111, "draft")],
            [edited_msg(11, 10, 111, "final text")],
        ]
        _, res, _ = self.watch()
        self.assertEqual((res["event"], len(res["messages"])), ("messages", 1))
        self.assertEqual(res["messages"][0]["text"], "final text")
        self.assertTrue(res["messages"][0]["edited"])
        self.assertEqual(list(tg.load_state()["delivered"]), ["10"])

    def test_edit_to_leased_unacked_message_updates_without_waking_muse(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "original"))
        self.assertEqual(self.watch()[1]["event"], "messages")
        until_before = tg.load_state()["delivered"]["10"]["until"]

        self.fake.updates.append(edited_msg(11, 10, 111, "corrected"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        st = tg.load_state()
        self.assertEqual(list(st["delivered"]), ["10"])
        self.assertEqual(st["delivered"]["10"]["msg"]["text"], "corrected")
        self.assertTrue(st["delivered"]["10"]["msg"]["edited"])
        self.assertEqual(st["delivered"]["10"]["until"], until_before)

    def test_edit_to_acked_message_is_ignored_and_logged(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "done"))
        self.watch()
        self.run_cli("ack", "--ids", "10")

        self.fake.updates.append(edited_msg(11, 10, 111, "late edit"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertEqual(tg.load_state()["delivered"], {})
        events = self.run_cli("events", "--tail", "20")[1]["events"]
        self.assertTrue(any(e["event"] == "edited_message_ignored" for e in events))

    def test_stranger_edit_in_group_is_rejected(self):
        self.pair(chat=-100, sender=42)
        self.fake.updates.append(msg(10, -100, "/muse owner msg", sender=42))
        self.watch()
        self.fake.updates.append(edited_msg(11, 10, -100, "hijacked", sender=999))
        self.watch()
        self.assertEqual(tg.load_state()["delivered"]["10"]["msg"]["text"], "/muse owner msg")
        self.assertFalse(tg.load_state()["delivered"]["10"]["msg"].get("edited"))


class TestTypingKeepalive(W):                              # item 35
    def _typing_calls(self, start=0):
        return [b for m, b, _ in self.fake.calls[start:] if m == "sendChatAction"]

    def _poll_timeouts(self, start=0):
        return [b["timeout"] for m, b, _ in self.fake.calls[start:] if m == "getUpdates"]

    def test_typing_refreshes_while_leased_and_stops_after_ack(self):
        self.pair()
        now = [1_700_000_000.0]
        orig_updates = self.fake.m_getUpdates

        def adv_updates(b):
            res = orig_updates(b)
            now[0] += b.get("timeout", 4)
            return res

        with mock.patch.object(tg.time, "time", side_effect=lambda: now[0]):
            self.fake.updates.append(msg(10, 111, "make a chart"))
            self.assertEqual(self.watch()[1]["event"], "messages")
            self.assertIn("delivered_at", tg.load_state()["delivered"]["10"])

            c0 = len(self.fake.calls)
            self.fake.m_getUpdates = adv_updates
            code, res, _ = self.watch(3)
            self.assertEqual((code, res["event"]), (0, "idle"))
            self.assertGreaterEqual(len(self._typing_calls(c0)), 2)
            self.assertEqual(self._poll_timeouts(c0), [4, 4, 4])

            # After ack, typing stops and long-poll timeout returns to 25
            self.run_cli("ack", "--ids", "10")
            c1 = len(self.fake.calls)
            self.watch(2)
            self.assertEqual(self._typing_calls(c1), [])
            self.assertEqual(self._poll_timeouts(c1), [25, 25])

    def test_typing_stops_after_two_minutes_even_when_lease_is_extended(self):
        self.pair()
        base = 1_700_000_000.0
        with mock.patch.object(tg.time, "time", return_value=base):
            self.fake.updates.append(msg(10, 111, "long job"))
            self.watch()
        # Extend lease at t=110s, then check at t=125s (> 120s from delivered_at)
        with mock.patch.object(tg.time, "time", return_value=base + 110):
            self.run_cli("lease", "--ids", "10")
        c0 = len(self.fake.calls)
        with mock.patch.object(tg.time, "time", return_value=base + 125):
            self.watch(2)
        self.assertEqual(self._typing_calls(c0), [])
        # Typing stopped; the poll is now bounded by the live-status
        # timer refresh (5s, v3.9.5 auto-status), not the 25s idle poll.
        self.assertEqual(self._poll_timeouts(c0), [25, 25])

    def test_held_messages_and_ack_none_do_not_send_typing(self):
        self.put_state(allowed_chats=[-100], owners=[])
        base = 1_700_000_000.0
        with mock.patch.object(tg.time, "time", return_value=base):
            self.fake.updates.append(msg(10, -100, "held", sender=999))
            self.watch()
        c0 = len(self.fake.calls)
        with mock.patch.object(tg.time, "time", return_value=base + 10):
            self.watch(1)
        self.assertEqual(self._typing_calls(c0), [])

        self.pair(chat=111, uid=20)
        self.run_cli("config", "set", "ack", "none")
        with mock.patch.object(tg.time, "time", return_value=base):
            self.fake.updates.append(msg(21, 111, "quiet"))
            self.watch()
        c1 = len(self.fake.calls)
        with mock.patch.object(tg.time, "time", return_value=base + 10):
            self.watch(1)
        self.assertEqual(self._typing_calls(c1), [])

    def test_typing_api_error_is_logged_once_and_never_kills_watchman(self):
        self.pair()
        base = 1_700_000_000.0
        now = [base]
        with mock.patch.object(tg.time, "time", side_effect=lambda: now[0]):
            self.fake.updates.append(msg(10, 111, "hi"))
            self.watch()
            now[0] = base + 10
            orig_updates = self.fake.m_getUpdates

            def adv(b):
                r = orig_updates(b)
                now[0] += 5
                return r

            self.fake.m_getUpdates = adv
            self.fake.fail["sendChatAction"] = [(500, ERR500), (500, ERR500)]
            code, res, _ = self.watch(2)
        self.assertEqual((code, res["event"]), (0, "idle"))
        events = self.run_cli("events", "--tail", "20")[1]["events"]
        self.assertEqual(len([e for e in events if e["event"] == "typing_failed"]), 1)
