"""Message-formatting effects (3.7.2): spoiler/underline/quote/code,
tap-to-copy, bidi, and the raw-markdown leak regression."""
from test_telegram import tg
from test_watch import W


class TestEffectsConverter(W):
    def test_each_effect_renders(self):
        h = tg.md_to_html(
            "**bold** *italic* ***both*** ++under++ ~~strike~~ "
            "||secret|| `cmd --flag` [site](https://example.com)")
        for frag in ("<b>bold</b>", "<i>italic</i>", "<b><i>both</i></b>",
                     "<u>under</u>", "<s>strike</s>",
                     "<tg-spoiler>secret</tg-spoiler>",
                     "<code>cmd --flag</code>",
                     '<a href="https://example.com">site</a>'):
            self.assertIn(frag, h)

    def test_quote_expandable_heading_bullet_code_block(self):
        h = tg.md_to_html(
            "# عنوان\n> نقل قول\n> خط دوم\n>! بلند\n>! ادامه\n"
            "- مورد یک\n```bash\ngit pull\n```")
        self.assertIn("<b>عنوان</b>", h)
        self.assertIn("<blockquote>نقل قول\nخط دوم</blockquote>", h)
        self.assertIn("<blockquote expandable>بلند\nادامه</blockquote>", h)
        self.assertIn("• مورد یک", h)
        self.assertIn(
            '<pre><code class="language-bash">git pull</code></pre>', h)

    def test_copyable_code_bidi_safe_in_persian(self):
        h = tg.md_to_html("این دستور را بزن: `git pull origin main` تمام")
        # Bidi isolates sit OUTSIDE the code entity: tap copies exactly
        # the command, and LTR order survives inside Persian text.
        self.assertIn("⁦<code>git pull origin main</code>⁩", h)

    def test_raw_marker_leak_regressions(self):
        # ***x*** used to emit invalid nesting -> Telegram parse error
        # -> raw markdown resent. Now valid, and unmatched markers drop.
        self.assertEqual(tg.md_to_html("***مهم***"), "<b><i>مهم</i></b>")
        self.assertNotIn("**", tg.md_to_html("**چی شد"))
        self.assertNotIn("```", tg.md_to_html("```\ncode without close"))
        self.assertIn("<pre>code without close</pre>",
                      tg.md_to_html("```\ncode without close"))
        # Plain fallback strips every marker but keeps code content.
        plain = tg.md_to_plain(
            "**چی شد** ||راز|| `git pull`\n```bash\nls -la\n```")
        self.assertEqual(plain, "چی شد راز git pull\nls -la")
        for marker in ("**", "||", "`"):
            self.assertNotIn(marker, plain)

    def test_effective_format_auto_and_literal(self):
        self.assertEqual(tg._effective_format("plain", "**چی شد**"),
                         ("md", True))
        self.assertEqual(tg._effective_format("plain", "سلام، خوبی؟"),
                         ("plain", False))
        self.assertEqual(tg._effective_format("literal", "**چی شد**"),
                         ("literal", False))
        self.assertEqual(tg._effective_format("plain", "2 * 3 = 6"),
                         ("plain", False))


class TestEffectsSendPath(W):
    def test_plain_send_with_markdown_auto_renders(self):
        # The screenshot bug: agent forgot --format md, owner saw raw **.
        self.pair()
        code, res, _ = self.run_cli(
            "send", "--chat-id", "111", "--confirm",
            "--text", "**چی شد**\nدستور: `git pull`")
        self.assertEqual(code, 0)
        self.assertTrue(res["format_auto"])
        sent = self.fake.sent[-1]
        self.assertEqual(sent["parse_mode"], "HTML")
        self.assertIn("<b>چی شد</b>", sent["text"])
        self.assertIn("<code>git pull</code>", sent["text"])
        self.assertNotIn("**", sent["text"])

    def test_literal_format_shows_markers_exactly(self):
        self.pair()
        code, res, _ = self.run_cli(
            "send", "--chat-id", "111", "--confirm",
            "--format", "literal", "--text", "**چی شد**")
        self.assertEqual(code, 0)
        self.assertFalse(res["format_auto"])
        self.assertEqual(self.fake.sent[-1]["text"], "**چی شد**")
        self.assertNotIn("parse_mode", self.fake.sent[-1])

    def test_parse_fallback_never_leaks_raw_markers(self):
        self.pair()
        self.fake.fail["sendMessage"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: can't parse entities"})]
        code, res, _ = self.run_cli(
            "send", "--chat-id", "111", "--confirm", "--format", "md",
            "--text", "**چی شد** ||راز||\n```bash\ngit pull\n```")
        self.assertEqual((code, res["parse_fallback"]), (0, True))
        sent = self.fake.sent[-1]
        self.assertNotIn("parse_mode", sent)
        self.assertEqual(sent["text"], "چی شد راز\ngit pull")

    def test_spoiler_and_expandable_quote_sent_as_html(self):
        self.pair()
        code, _, _ = self.run_cli(
            "send", "--chat-id", "111", "--confirm", "--format", "md",
            "--text", "جواب: ||42||\n>! جزئیات بلند\n>! ادامه جزئیات")
        self.assertEqual(code, 0)
        sent = self.fake.sent[-1]["text"]
        self.assertIn("<tg-spoiler>42</tg-spoiler>", sent)
        self.assertIn("<blockquote expandable>", sent)

    def test_rich_fallback_strips_markers(self):
        self.pair()
        self.fake.fail["sendRichMessage"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: rich message unsupported"})]
        self.fake.fail["sendMessage"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: can't parse entities"})]
        code, res, _ = self.run_cli(
            "send-rich", "--chat-id", "111", "--confirm",
            "--text", "# گزارش\n**نتیجه** خوب بود")
        self.assertEqual(code, 0)
        self.assertTrue(res["rich_fallback"])
        sent = self.fake.sent[-1]
        self.assertNotIn("**", sent["text"])
        self.assertIn("نتیجه", sent["text"])
