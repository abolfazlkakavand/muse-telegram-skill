"""Phase C: callback buttons (feature 1), native /memory & /clear (feature 5),
/used wake command (feature 6), and 12-command bot menu (group 5)."""
import io
from unittest import mock

from test_telegram import tg, msg
from test_watch import W


def cb_update(uid, chat, data, sender=None, message_id=50, buttons=None, cb_id="cq1"):
    if sender is None:
        sender = chat if chat > 0 else 777
    m = {
        "message_id": message_id,
        "chat": {"id": chat, "type": "private" if chat > 0 else "supergroup"},
        "date": 1700000000,
        "text": "Choose one:",
    }
    if buttons is not None:
        m["reply_markup"] = {"inline_keyboard": buttons}
    return {
        "update_id": uid,
        "callback_query": {
            "id": cb_id,
            "from": {"id": sender, "first_name": "Ali"},
            "message": m,
            "data": data,
        },
    }


class TestCallbackButtons(W):                              # Feature 1
    def test_send_builds_callback_buttons_and_enforces_64_utf8_byte_limit(self):
        self.pair()
        # Persian 33 chars = 66 UTF-8 bytes -> rejected with code 2
        too_long = "ب" * 33
        code, _, err = self.run_cli(
            "send", "--chat-id", "111", "--text", "pick",
            "--button", f"انتخاب|cb:{too_long}", "--confirm")
        self.assertEqual(code, 2)
        self.assertIn("64", err["error"])

        # Empty cb: rejected
        code_empty, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "pick",
            "--button", "Empty|cb:", "--confirm")
        self.assertEqual(code_empty, 2)

        # Valid Persian <= 64 bytes (32 chars = 64 bytes) and preview shows callback_data
        ok_fa = "ب" * 32
        code_prev, prev, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", "pick",
            "--button", f"بله|cb:{ok_fa}",
            "--button", "Docs|https://example.com")
        self.assertEqual(code_prev, 3)
        self.assertEqual(prev["preview"]["buttons"], [
            {"label": "بله", "callback_data": ok_fa},
            {"label": "Docs", "url": "https://example.com"},
        ])

        code_ok, *_ = self.run_cli(
            "send", "--chat-id", "111", "--text", "pick",
            "--button", "Yes|cb:opt_yes", "--confirm")
        self.assertEqual(code_ok, 0)
        kb = self.fake.sent[-1]["reply_markup"]["inline_keyboard"]
        self.assertEqual(kb, [[{"text": "Yes", "callback_data": "opt_yes"}]])

    def test_callback_query_answered_and_delivered_with_label_from_markup(self):
        self.pair()
        kb = [[{"text": "Option A", "callback_data": "pick_a"}]]
        self.fake.updates.append(cb_update(10, 111, "pick_a", buttons=kb, cb_id="cq-10"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["text"], "Option A")
        self.assertEqual(m["message_id"], 50)
        self.assertEqual(m["callback"], {
            "id": "cq-10", "data": "pick_a", "label": "Option A"})
        ans = [b for meth, b, _ in self.fake.calls if meth == "answerCallbackQuery"]
        self.assertTrue(any(a["callback_query_id"] == "cq-10" for a in ans))

    def test_stranger_and_unpaired_callbacks_are_answered_but_ignored(self):
        self.pair(chat=-100, sender=42)
        # Non-owner in paired group
        self.fake.updates.append(cb_update(10, -100, "x", sender=999, cb_id="cq-stranger"))
        # Unpaired chat
        self.fake.updates.append(cb_update(11, 222, "y", sender=222, cb_id="cq-unpaired"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertEqual(tg.load_state()["delivered"], {})
        ans = [b["callback_query_id"] for meth, b, _ in self.fake.calls
               if meth == "answerCallbackQuery"]
        self.assertIn("cq-stranger", ans)
        self.assertIn("cq-unpaired", ans)


class TestMemoryClearAndMenu(W):                           # Feature 5 & Group 5
    def test_native_start_chats_events_memory_work_in_private_without_waking_muse(self):
        self.pair()
        with mock.patch("sys.stdin", io.StringIO("Owner likes tea")):
            self.run_cli("memory", "write")
        s0 = len(self.fake.sent)
        self.fake.updates += [
            msg(10, 111, "/start"),
            msg(11, 111, "/chats"),
            msg(12, 111, "/events"),
            msg(13, 111, "/memory"),
        ]
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "idle"))
        replies = [s["text"] for s in self.fake.sent[s0:]]
        self.assertTrue(any("Welcome" in t and "/help" in t for t in replies), replies)
        self.assertTrue(any("111" in t and "Paired chats" in t for t in replies), replies)
        self.assertTrue(any("Recent events" in t for t in replies), replies)
        self.assertTrue(any("Owner likes tea" in t for t in replies), replies)

    def test_start_and_memory_in_unpaired_or_group_chat_are_safe(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=-100, uid=2, sender=111)
        with mock.patch("sys.stdin", io.StringIO("Private secret fact")):
            self.run_cli("memory", "write")
        s0 = len(self.fake.sent)
        # Unpaired /start and /memory -> ignored silently, no trust granted
        self.fake.updates += [
            msg(10, 999, "/start"),
            msg(11, 999, "/memory"),
            # Group /memory, /chats, /events -> ignored so private info never leaks
            msg(12, -100, "/memory", sender=111),
            msg(13, -100, "/chats", sender=111),
            msg(14, -100, "/events", sender=111),
        ]
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")
        self.assertEqual(len(self.fake.sent), s0)
        self.assertNotIn(999, tg.load_state()["allowed_chats"])

    def test_clear_requires_confirmation_and_removes_actively_leased_messages(self):
        self.pair()
        self.fake.updates += [msg(10, 111, "stuck 1"), msg(11, 111, "stuck 2")]
        self.assertEqual(self.watch()[1]["event"], "messages")
        # Both messages now have an active 10-minute lease
        self.assertEqual(sorted(tg.load_state()["delivered"]), ["10", "11"])

        s0 = len(self.fake.sent)
        self.fake.updates.append(msg(12, 111, "/clear"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIn("2 pending message(s)", self.fake.sent[s0]["text"])
        self.assertIn("reply_markup", self.fake.sent[s0])
        self.assertEqual(len(tg.load_state()["delivered"]), 2)

        # Confirm with /clear confirm -> clears ALL including leased
        s1 = len(self.fake.sent)
        self.fake.updates.append(msg(13, 111, "/clear confirm"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertIn("Cleared 2 pending", self.fake.sent[s1]["text"])
        self.assertEqual(tg.load_state()["delivered"], {})

        # Late ack from Muse is a harmless no-op (acked: 0)
        _, ack_res, _ = self.run_cli("ack", "--ids", "10,11")
        self.assertEqual(ack_res["acked"], 0)

    def test_clear_can_also_be_confirmed_via_inline_button_callback(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "stuck"))
        self.watch()
        self.fake.updates.append(msg(11, 111, "/clear"))
        self.watch()
        self.fake.updates.append(cb_update(12, 111, "clr:111:yes", sender=111, message_id=102))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertEqual(tg.load_state()["delivered"], {})
        edits = [b for m, b, _ in self.fake.calls if m == "editMessageReplyMarkup"]
        self.assertTrue(any(e["message_id"] == 102 for e in edits))

    def test_menu_syncs_automatically_once_and_setcommands_forces_push(self):
        self.run_cli("doctor")
        set_calls = [b for m, b, _ in self.fake.calls if m == "setMyCommands"]
        self.assertEqual(len(set_calls), 6)  # 3 scopes x en/fa
        self.assertEqual(len(set_calls[0]["commands"]), 16)
        # Subsequent watch/pair calls do NOT re-call setMyCommands while hash matches
        self.pair()
        self.watch()
        self.watch()
        set_calls2 = [b for m, b, _ in self.fake.calls if m == "setMyCommands"]
        self.assertEqual(len(set_calls2), 6)
        # Explicit setcommands forces a push
        code, res, _ = self.run_cli("setcommands")
        self.assertEqual((code, res["count"]), (0, 16))
        set_calls3 = [b for m, b, _ in self.fake.calls if m == "setMyCommands"]
        self.assertEqual(len(set_calls3), 12)


class TestUsedCommand(W):                                  # Feature 6
    def test_used_wakes_muse_in_owner_private_chat_without_triggering_rotation(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "/used"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["owner_command"], "used")
        self.assertTrue(res["messages"][0]["from_owner"])
        self.assertFalse(res["session"].get("should_rotate", False))

    def test_used_is_ignored_in_groups_and_for_non_owners(self):
        self.pair(chat=111, uid=1)
        self.pair(chat=-100, uid=2, sender=111)
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.fake.updates += [
            msg(10, -100, "/used", sender=111),              # owner in group -> blocked
            msg(11, -100, "/used", sender=999),              # non-owner in everyone group -> blocked
            msg(12, -100, "/muse /used", sender=999),        # still non-owner, no owner_command
        ]
        _, res, _ = self.watch()
        if res["event"] == "messages":
            self.assertFalse(any(m.get("owner_command") == "used" for m in res["messages"]))
            self.assertEqual([m["update_id"] for m in res["messages"]], [12])
        else:
            self.assertEqual(res["event"], "idle")
