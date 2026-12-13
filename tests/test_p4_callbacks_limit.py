"""Phase 4 /task and /alarms: every callback payload fits Telegram's
64-byte callback_data limit, and the tap flows work end to end."""
from test_telegram import tg, msg
from test_watch import W

# The longest inputs the skill ever puts in a callback, built exactly the
# way the skill builds them. A cron id is the only free-form part: the
# longest real one is 36 chars, so the test uses a 50-char id as margin.
LONG_UUID = "12345678-1234-1234-1234-123456789012"  # 36 chars
LONG_CRON_ID = "x" * 50
LONG_CHAT_ID = "-1005904655909"  # 14 chars, a supergroup id

CALLBACK_SHAPES = [
    ("task tap", f"task:{LONG_UUID}"),
    ("log page 1", f"log:{LONG_UUID}:1"),
    ("log page 99", f"log:{LONG_UUID}:99"),
    ("alarm tap", f"alarm:{LONG_CRON_ID}"),
    ("alarm delete", f"alarm_del:{LONG_CRON_ID}"),
    ("alarm change", f"alarm_edit:{LONG_CRON_ID}"),
    ("telegram delivery yes", "tg:abcdef12:yes"),
    ("telegram delivery no", "tg:abcdef12:no"),
    ("skill alarm detail", "sa:abcdef12"),
    ("skill alarm delete", "sa_del:abcdef12"),
    ("telegram delivery toggle", "tgf:abcdef12"),
    ("skill alarm change", "sa_edit:abcdef12"),
    ("cancel", "cancel"),
    ("rotation change", "rot:change:01234567"),
    ("rotation snooze", "rot:snooze:01234567"),
    ("rotation later", "rot:later:01234567"),
    ("memory summary", "mem:summary"),
    ("memory main", "mem:main"),
    ("group role qa", f"gr:{LONG_CHAT_ID}:qa"),
    ("group role control", f"gr:{LONG_CHAT_ID}:control"),
    ("group mode allowlist", f"gm:{LONG_CHAT_ID}:allowlist"),
    ("clear confirm", f"clr:{LONG_CHAT_ID}:yes"),
    ("browser answer 1", "brw:1"),
    ("browser answer 12", "brw:12"),
    ("browser mode live", "brwmode:live"),
    ("browser mode shot", "brwmode:shot"),
    ("owner confirm yes", "ownok:0123456789abcdef"),
    ("owner confirm no", "ownno:0123456789abcdef"),
]
RESERVED_PREFIXES = ("gm:", "clr:", "gr:", "ownok:", "ownno:")


class TestCallbackLimit(W):
    def test_every_callback_shape_fits_64_bytes(self):
        for name, data in CALLBACK_SHAPES:
            n = len(data.encode("utf-8"))
            self.assertLessEqual(n, 64, (name, data, n))

    def test_send_accepts_every_callback_shape(self):
        for name, data in CALLBACK_SHAPES:
            if data.startswith(RESERVED_PREFIXES):
                # Watchman-native confirmations are built in code, never by
                # the agent through send --button.
                with self.assertRaises(tg.CliError, msg=name):
                    tg._buttons([f"X|cb:{data}"])
                continue
            kb = tg._buttons([f"X|cb:{data}"])
            self.assertEqual(kb["inline_keyboard"][0][0]["callback_data"],
                             data, name)

    def test_send_rejects_an_overlong_alarm_callback(self):
        # A 60-char cron id pushes alarm_edit: past 64 bytes: the guard
        # must fire here, not as a failed Telegram call.
        data = "alarm_edit:" + "x" * 60
        self.assertGreater(len(data.encode("utf-8")), 64)
        with self.assertRaises(tg.CliError):
            tg._buttons([f"X|cb:{data}"])

    def test_button_labels_over_64_chars_are_rejected(self):
        # The live failure: a button whose label was too long. The agent
        # must shorten the label and resend, never bypass the limit.
        with self.assertRaises(tg.CliError):
            tg._buttons(["X" * 65 + "|cb:ok"])
        kb = tg._buttons(["X" * 64 + "|cb:ok"])
        self.assertEqual(kb["inline_keyboard"][0][0]["text"], "X" * 64)


class TestTaskAlarmsFlow(W):
    def test_task_header_tap_is_delivered_with_the_uuid(self):
        from test_c1_callbacks_menu import cb_update
        self.pair()
        kb = [[{"text": "Some task ⏳", "callback_data": f"task:{LONG_UUID}"}]]
        self.fake.updates.append(
            cb_update(10, 111, f"task:{LONG_UUID}", buttons=kb, cb_id="cq-task"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["callback"]["data"],
                         f"task:{LONG_UUID}")

    def test_log_page_tap_is_delivered_with_uuid_and_page(self):
        from test_c1_callbacks_menu import cb_update
        self.pair()
        kb = [[{"text": "Next", "callback_data": f"log:{LONG_UUID}:2"}]]
        self.fake.updates.append(
            cb_update(10, 111, f"log:{LONG_UUID}:2", buttons=kb, cb_id="cq-log"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        self.assertEqual(res["messages"][0]["callback"]["data"],
                         f"log:{LONG_UUID}:2")

    def test_alarm_change_tap_is_delivered_with_the_cron_id(self):
        from test_c1_callbacks_menu import cb_update
        self.pair()
        kb = [[{"text": "❌ حذف", "callback_data": "alarm_del:gemini"},
               {"text": "✏️ تغییر", "callback_data": "alarm_edit:gemini"}]]
        self.fake.updates.append(
            cb_update(10, 111, "alarm_edit:gemini", buttons=kb, cb_id="cq-edit"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"], len(res["messages"])), (0, "messages", 1))
        m = res["messages"][0]
        self.assertTrue(m["from_owner"])
        self.assertEqual(m["callback"]["data"], "alarm_edit:gemini")


if __name__ == "__main__":
    import unittest
    unittest.main()
