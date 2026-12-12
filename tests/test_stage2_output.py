"""Capability stage 2: media output, visual report, rich messages,
Persian scoped menus, option buttons."""
import json
import os
from unittest import mock

from test_telegram import Base, tg, msg
from test_c1_callbacks_menu import cb_update


class Stage2(Base):
    def make(self, name, data=b"x" * 64):
        path = os.path.join(self.ws, name)
        with open(path, "wb") as fh:
            fh.write(data)
        return path

    def calls(self, method):
        return [b for m, b, _ in self.fake.calls if m == method]


class TestMediaOutput(Stage2):
    def test_each_media_type_sends_and_needs_confirm(self):
        self.pair()
        cases = [
            ("send-video", "clip.mp4", "sendVideo"),
            ("send-audio", "song.mp3", "sendAudio"),
            ("send-voice", "note.ogg", "sendVoice"),
            ("send-animation", "fun.gif", "sendAnimation"),
            ("send-sticker", "st.webp", "sendSticker"),
        ]
        for cmd, name, method in cases:
            path = self.make(name)
            code, prev, _ = self.run_cli(cmd, "--chat-id", "111",
                                         "--file", path)
            self.assertEqual(code, 3, cmd)  # preview, nothing sent
            self.assertEqual(self.calls(method), [])
            code, res, err = self.run_cli(cmd, "--chat-id", "111",
                                          "--file", path, "--confirm")
            self.assertEqual(code, 0, (cmd, err))
            self.assertEqual(len(self.calls(method)), 1)

    def test_wrong_extension_and_unpaired_chat_rejected(self):
        self.pair()
        path = self.make("note.mp3")
        code, _, err = self.run_cli("send-voice", "--chat-id", "111",
                                    "--file", path, "--confirm")
        self.assertEqual(code, 2)
        self.assertIn("ogg", err["error"])
        code, _, _ = self.run_cli(
            "send-video", "--chat-id", "999",
            "--url", "https://example.com/a.mp4", "--confirm")
        self.assertNotEqual(code, 0)
        code, _, _ = self.run_cli(
            "send-video", "--chat-id", "111",
            "--url", "http://example.com/a.mp4", "--confirm")
        self.assertEqual(code, 2)

    def test_media_operation_id_not_repeated(self):
        self.pair()
        path = self.make("clip.mp4")
        args = ("send-video", "--chat-id", "111", "--file", path,
                "--confirm", "--operation-id", "vid-1")
        code, res, _ = self.run_cli(*args)
        self.assertEqual(code, 0)
        code, res, _ = self.run_cli(*args)
        self.assertEqual(code, 0)
        self.assertTrue(res.get("duplicate"))
        self.assertEqual(len(self.calls("sendVideo")), 1)

    def test_album_uploads_attach_parts_with_caption_on_first(self):
        self.pair()
        a = self.make("a.jpg")
        b = self.make("b.png")
        code, res, err = self.run_cli(
            "send-media-group", "--chat-id", "111", "--type", "photo",
            "--file", a, "--file", b, "--caption", "گزارش", "--confirm")
        self.assertEqual(code, 0, err)
        self.assertEqual(len(res["message_ids"]), 2)
        raw = [r for m, _, r in self.fake.calls
               if m == "sendMediaGroup"][0]
        self.assertIn(b"attach://album0", raw)
        self.assertIn(b"attach://album1", raw)
        self.assertIn("گزارش".encode(), raw)

    def test_album_count_bounds(self):
        self.pair()
        a = self.make("a.jpg")
        code, _, _ = self.run_cli(
            "send-media-group", "--chat-id", "111", "--type", "photo",
            "--file", a, "--confirm")
        self.assertEqual(code, 2)
        many = []
        for i in range(11):
            many += ["--file", self.make(f"p{i}.jpg")]
        code, _, _ = self.run_cli(
            "send-media-group", "--chat-id", "111", "--type", "photo",
            *many, "--confirm")
        self.assertEqual(code, 2)

    def test_visual_report_owner_private_only(self):
        self.pair()
        a = self.make("s1.png")
        b = self.make("s2.png")
        code, res, err = self.run_cli(
            "send-visual-report", "--chat-id", "111",
            "--file", a, "--file", b, "--caption", "نتیجه", "--confirm")
        self.assertEqual(code, 0, err)
        self.assertEqual(len(res["message_ids"]), 2)
        # A paired group is still refused.
        self.pair(chat=-100, uid=5, sender=111)
        code, _, err = self.run_cli(
            "send-visual-report", "--chat-id", "-100",
            "--file", a, "--file", b, "--confirm")
        self.assertEqual(code, 4)
        self.assertIn("owner", err["error"])

    def test_location_validates_and_sends(self):
        self.pair()
        code, _, _ = self.run_cli(
            "send-location", "--chat-id", "111", "--latitude", "91",
            "--longitude", "51", "--confirm")
        self.assertEqual(code, 2)
        code, res, err = self.run_cli(
            "send-location", "--chat-id", "111", "--latitude", "35.7",
            "--longitude", "51.4", "--confirm")
        self.assertEqual(code, 0, err)
        body = self.calls("sendLocation")[0]
        self.assertEqual(body["latitude"], 35.7)


class TestRich(Stage2):
    def test_rich_persian_is_rtl_and_table_kept(self):
        self.pair()
        text = "# گزارش\n\n| نام | مقدار |\n|---|---|\n| الف | ۱ |"
        code, res, err = self.run_cli(
            "send-rich", "--chat-id", "111", "--text", text, "--confirm")
        self.assertEqual(code, 0, err)
        self.assertFalse(res["rich_fallback"])
        body = self.calls("sendRichMessage")[0]
        self.assertEqual(body["rich_message"]["markdown"], text)
        self.assertTrue(body["rich_message"]["is_rtl"])

    def test_rich_splits_over_char_limit(self):
        self.pair()
        text = "\n\n".join("پاراگراف " + "x" * 900 for _ in range(60))
        code, res, err = self.run_cli(
            "send-rich", "--chat-id", "111", "--text", text, "--confirm")
        self.assertEqual(code, 0, err)
        self.assertGreater(res["parts"], 1)
        for body in self.calls("sendRichMessage"):
            self.assertLessEqual(
                len(body["rich_message"]["markdown"].encode("utf-8")),
                tg.RICH_MAX_CHARS)

    def test_rich_definite_error_falls_back_to_classic(self):
        self.pair()
        self.fake.fail["sendRichMessage"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: rich message unsupported"})]
        code, res, err = self.run_cli(
            "send-rich", "--chat-id", "111", "--text", "# سلام",
            "--confirm")
        self.assertEqual(code, 0, err)
        self.assertTrue(res["rich_fallback"])
        self.assertTrue(any("سلام" in s.get("text", "")
                            for s in self.fake.sent))

    def test_rich_unknown_outcome_never_falls_back(self):
        self.pair()
        with mock.patch.object(
                tg, "api",
                side_effect=tg.CliError("network down", 1)) as api_mock:
            code, _, _ = self.run_cli(
                "send-rich", "--chat-id", "111", "--text", "# سلام",
                "--confirm")
        self.assertNotEqual(code, 0)
        methods = [c.args[0] for c in api_mock.call_args_list]
        self.assertEqual(methods, ["sendRichMessage"])

    def test_rich_edit_and_fallback_and_oversize(self):
        self.pair()
        code, res, err = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "5",
            "--text", "# تازه", "--format", "md", "--rich", "--confirm")
        self.assertEqual(code, 0, err)
        body = self.calls("editMessageText")[0]
        self.assertIn("rich_message", body)
        self.fake.fail["editMessageText"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: rich unsupported"})]
        code, res, err = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "6",
            "--text", "متن ساده", "--format", "md", "--rich", "--confirm")
        self.assertEqual(code, 0, err)
        self.assertTrue(res["rich_fallback"])
        code, _, _ = self.run_cli(
            "edit", "--chat-id", "111", "--message-id", "7",
            "--text", "x" * 40000, "--rich", "--confirm")
        self.assertEqual(code, 2)


class TestMenus(Stage2):
    def test_scoped_persian_menus_and_stale_cleanup(self):
        self.pair()
        self.fake.calls.clear()
        code, res, err = self.run_cli("setcommands")
        self.assertEqual(code, 0, err)
        deletes = self.calls("deleteMyCommands")
        self.assertEqual(len(deletes), 2)
        self.assertTrue(all(
            d["scope"]["type"] == "all_chat_administrators"
            for d in deletes))
        sets = self.calls("setMyCommands")
        self.assertEqual(len(sets), 6)
        by = {(b["scope"]["type"], b.get("language_code")): b["commands"]
              for b in sets}
        self.assertEqual(len(by[("all_private_chats", None)]), 16)
        fa = by[("all_private_chats", "fa")]
        self.assertEqual([c["command"] for c in fa],
                         [c["command"] for c in
                          by[("all_private_chats", None)]])
        self.assertTrue(any("میوز" in c["description"] for c in fa))
        group = by[("all_group_chats", "fa")]
        self.assertEqual([c["command"] for c in group],
                         ["start", "pair", "status", "help"])
        # /data joined the private menu in stage 4; groups stay minimal.
        self.assertIn("data",
                      [c["command"] for c in by[("all_private_chats", None)]])
        self.assertNotIn("data", [c["command"] for c in group])


class TestOptionButtons(Stage2):
    def test_option_buttons_row_and_callback_wakes_with_choice(self):
        self.pair()
        code, res, err = self.run_cli(
            "send", "--chat-id", "111", "--text", "شروع کنم؟",
            "--option", "شروع کن ✅|start", "--option", "نه فعلا ❌|later",
            "--confirm")
        self.assertEqual(code, 0, err)
        markup = self.fake.sent[-1]["reply_markup"]["inline_keyboard"]
        self.assertEqual(
            [b["callback_data"] for b in markup[-1]],
            ["opt:start", "opt:later"])
        buttons = [[{"text": "شروع کن ✅",
                     "callback_data": "opt:start"}]]
        self.fake.updates.append(cb_update(
            9, 111, "opt:start", buttons=buttons))
        code, res, err = self.run_cli("poll", "--wait", "0")
        self.assertEqual(code, 0, err)
        text = json.dumps(res, ensure_ascii=False)
        self.assertIn("opt:start", text)
        self.assertIn("شروع کن", text)

    def test_reserved_prefix_still_rejected_for_agent_buttons(self):
        self.pair()
        code, _, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", "x",
            "--button", "بد|cb:ownok:1", "--confirm")
        self.assertEqual(code, 2)
