"""Phase 4 review fixes: country codes, relay names and mirror,
token freshness is covered with the server-browser tests, and
private-chat pairing notices."""
import unittest

from test_telegram import tg, msg
from test_watch import W


def wrong_of(code):
    return "11111111" if code != "11111111" else "22222222"


class TestCountryCodes(W):
    def test_table_alias_wins_over_two_letter_branch(self):
        self.assertEqual(tg._resolve_country("UK"), "gb")
        self.assertEqual(tg._resolve_country("uk"), "gb")
        self.assertEqual(tg._resolve_country("gb"), "gb")
        self.assertEqual(tg._resolve_country("US"), "us")

    def test_unknown_two_letter_code_is_rejected(self):
        for code in ("zz", "xx"):
            with self.assertRaises(ValueError):
                tg._resolve_country(code)
        code, _, err = self.run_cli(
            "notte-browser", "resolve-country", "zz")
        self.assertEqual(code, 2)
        self.assertIn("unknown country", err["error"])

    def test_resolve_country_cli_maps_uk_to_gb(self):
        code, res, _ = self.run_cli(
            "notte-browser", "resolve-country", "UK")
        self.assertEqual((code, res["code"]), (0, "gb"))


class TestRelayNames(W):
    def _add(self, name):
        return self.run_cli(
            "server-browser", "relay-add", "--name", name,
            "--url", "https://browser.example.com")

    def test_longest_ascii_name_fits_callback_limit(self):
        name = "x" * tg.RELAY_NAME_MAX_BYTES
        code, res, _ = self._add(name)
        self.assertEqual(code, 0)
        self.assertEqual(res["relays"][0]["name"], name)
        callback = tg.RELAY_CALLBACK_PREFIX + name
        self.assertEqual(len(callback.encode("utf-8")), 64)
        markup = tg._buttons([f"{name}|cb:{callback}"])
        button = markup["inline_keyboard"][0][0]
        self.assertLessEqual(len(button["callback_data"].encode("utf-8")), 64)

    def test_name_byte_limit_counts_utf8_not_characters(self):
        # Each Persian character below is two UTF-8 bytes: 25 fit the
        # 50-byte name budget exactly, 26 do not.
        code, _, _ = self._add("س" * 25)
        self.assertEqual(code, 0)
        code, _, err = self._add("س" * 26)
        self.assertEqual(code, 2)
        self.assertIn("too long", err["error"])
        code, _, err = self._add("x" * (tg.RELAY_NAME_MAX_BYTES + 1))
        self.assertEqual(code, 2)
        self.assertIn("too long", err["error"])

    def test_button_separator_and_control_characters_are_rejected(self):
        for name in ("a|b", "a;b", "a\nb", "a\rb", "a\tb", "a\x00b"):
            code, _, err = self._add(name)
            self.assertEqual(code, 2, repr(name))
            self.assertIn("unsupported characters", err["error"])
        _, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual(res["relays"], [])

    def test_persian_name_with_space_and_hyphen_is_accepted(self):
        code, res, _ = self._add("سرور دوم-۱")
        self.assertEqual(code, 0)
        self.assertEqual(res["relays"][0]["name"], "سرور دوم-۱")


class TestRelayUrlMirror(W):
    def _add_two(self):
        self.run_cli("server-browser", "relay-add", "--name", "یک",
                     "--url", "https://one.example.com")
        self.run_cli("server-browser", "relay-add", "--name", "دو",
                     "--url", "https://two.example.com")

    def test_removing_default_promotes_mirror(self):
        self._add_two()
        code, res, _ = self.run_cli(
            "server-browser", "relay-remove", "--name", "یک")
        self.assertEqual(code, 0)
        self.assertEqual([r["name"] for r in res["relays"]], ["دو"])
        _, res, _ = self.run_cli("config", "show")
        self.assertEqual(res["config"]["relay_url"],
                         "https://two.example.com")

    def test_clearing_relay_url_removes_custom_default_and_promotes(self):
        self._add_two()
        code, res, _ = self.run_cli("config", "set", "relay_url", "")
        self.assertEqual(code, 0)
        self.assertEqual(res["config"]["relay_url"],
                         "https://two.example.com")
        _, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual([r["name"] for r in res["relays"]], ["دو"])

    def test_clearing_relay_url_removes_legacy_default_and_promotes(self):
        self.put_state(
            config={"relay_url": "https://one.example.com"},
            server_browser=dict(tg._blank_server_browser(),
                                secret="a-very-long-legacy-secret-123"))
        self.run_cli("server-browser", "relay-add", "--name", "دو",
                     "--url", "https://two.example.com")
        code, res, _ = self.run_cli("config", "set", "relay_url", "")
        self.assertEqual(code, 0)
        self.assertEqual(res["config"]["relay_url"],
                         "https://two.example.com")
        _, res, _ = self.run_cli("server-browser", "relay-list")
        self.assertEqual([r["name"] for r in res["relays"]], ["دو"])

    def test_normalization_repairs_stale_mirror(self):
        issues = []
        clean = tg._normalize_config({
            "relays": [{"name": "دو",
                        "relay_url": "https://two.example.com",
                        "secret": None}],
            "relay_url": "https://removed.example.com",
        }, issues)
        self.assertEqual(clean["relay_url"], "https://two.example.com")
        clean = tg._normalize_config({
            "relays": [],
            "relay_url": "https://removed.example.com",
        }, issues)
        self.assertIsNone(clean["relay_url"])


class TestPairNotices(W):
    def test_unpaired_private_wrong_code_gets_remaining_tries(self):
        _, res, _ = self.run_cli("pair")
        sent = len(self.fake.sent)
        self.fake.updates.append(msg(10, 999, f"/pair {wrong_of(res['code'])}"))
        code, watch_res, _ = self.watch()
        self.assertEqual(code, 0)
        self.assertEqual(watch_res["event"], "idle")  # Muse is not woken
        self.assertEqual(len(self.fake.sent), sent + 1)
        self.assertEqual(self.fake.sent[-1]["chat_id"], 999)
        self.assertEqual(self.fake.sent[-1]["text"],
                         "کد جفت‌شدن اشتباه است؛ ۴ تلاش مانده.")
        self.assertEqual(tg.load_state()["delivered"], {})
        self.assertEqual(tg.load_state()["pair"]["tries"], 1)

    def test_unpaired_private_expired_code_gets_expired_notice(self):
        _, res, _ = self.run_cli("pair")
        pair = dict(tg.load_state()["pair"])
        pair["expires"] = tg.time.time() - 1
        self.put_state(pair=pair)
        sent = len(self.fake.sent)
        self.fake.updates.append(msg(10, 999, f"/pair {res['code']}"))
        _, watch_res, _ = self.watch()
        self.assertEqual(watch_res["event"], "idle")
        self.assertEqual(len(self.fake.sent), sent + 1)
        self.assertIn("منقضی شده", self.fake.sent[-1]["text"])
        self.assertIsNone(tg.load_state()["pair"])
        self.assertEqual(tg.load_state()["delivered"], {})

    def test_unpaired_group_wrong_code_stays_silent(self):
        _, res, _ = self.run_cli("pair")
        sent = len(self.fake.sent)
        self.fake.updates.append(
            msg(10, -100, f"/pair {wrong_of(res['code'])}", sender=999))
        _, watch_res, _ = self.watch()
        self.assertEqual(watch_res["event"], "idle")
        self.assertEqual(len(self.fake.sent), sent)
        self.assertEqual(tg.load_state()["pair"]["tries"], 1)
        self.assertEqual(tg.load_state()["delivered"], {})

    def test_pair_command_without_active_code_stays_silent(self):
        sent = len(self.fake.sent)
        self.fake.updates.append(msg(10, 999, "/pair 00000000"))
        _, watch_res, _ = self.watch()
        self.assertEqual(watch_res["event"], "idle")
        self.assertEqual(len(self.fake.sent), sent)
        self.assertEqual(tg.load_state()["delivered"], {})

    def test_fifth_wrong_code_reports_no_tries_left(self):
        _, res, _ = self.run_cli("pair")
        wrong = wrong_of(res["code"])
        for i in range(tg.PAIR_MAX_TRIES):
            self.fake.updates.append(msg(10 + i, 999, f"/pair {wrong}"))
        sent = len(self.fake.sent)
        _, watch_res, _ = self.watch()
        self.assertEqual(watch_res["event"], "idle")
        self.assertEqual(len(self.fake.sent), sent + tg.PAIR_MAX_TRIES)
        self.assertIn("تلاشی برای این کد نمانده",
                      self.fake.sent[-1]["text"])
        self.assertEqual(tg.load_state()["allowed_chats"], [])
        self.assertEqual(tg.load_state()["delivered"], {})


if __name__ == "__main__":
    unittest.main()
