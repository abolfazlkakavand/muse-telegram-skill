"""v3.9.40: /checkupdate must not trust a stale GitHub Release.

Tester bug: installed 3.9.8, latest Release 3.9.6, main already
3.9.28 — the bot said "ahead, nothing to install". The check now
compares against the main branch version too and offers the newer
candidate, pinned to the checked commit; install still needs the
owner's two taps.
"""
import base64
import json
from unittest import mock

from test_telegram import tg, Base

OWNER = 111
SHA = "a" * 40


def candidate(version, source):
    return {"version": version, "tag": source, "source": source,
            "notes": "", "zipball_url": f"https://api.github.com/x/{source}",
            "html_url": None,
            "commit_sha": SHA if source == "main" else None}


class TestCheckupdateMain(Base):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.58")

    def test_main_newer_than_stale_release_wins(self):
        with mock.patch.object(tg, "_fetch_main_branch_update",
                               return_value=candidate("3.9.53", "main")), \
             mock.patch.object(tg, "_fetch_latest_github_release",
                               return_value=candidate("3.9.6", "release")):
            got = tg._fetch_latest_release()
        self.assertEqual(got["version"], "3.9.53")
        self.assertEqual(got["source"], "main")

    def test_equal_versions_prefer_release_and_one_failure_is_ok(self):
        with mock.patch.object(tg, "_fetch_main_branch_update",
                               return_value=candidate("3.9.53", "main")), \
             mock.patch.object(tg, "_fetch_latest_github_release",
                               return_value=candidate("3.9.53", "release")):
            self.assertEqual(tg._fetch_latest_release()["source"], "release")
        with mock.patch.object(tg, "_fetch_main_branch_update",
                               side_effect=tg.CliError("down", 1)), \
             mock.patch.object(tg, "_fetch_latest_github_release",
                               return_value=candidate("3.9.6", "release")):
            self.assertEqual(tg._fetch_latest_release()["version"], "3.9.6")

    def test_main_fetch_pins_checked_commit(self):
        skill = base64.b64encode(
            "## Maturity\n🧪 Draft, v3.9.53. \n".encode()).decode()
        payloads = [json.dumps({"commit": {"sha": SHA}}).encode(),
                    json.dumps({"content": skill}).encode()]
        with mock.patch.object(tg, "_github_get", side_effect=payloads) as get:
            got = tg._fetch_main_branch_update()
        self.assertEqual(got["version"], "3.9.53")
        self.assertEqual(got["commit_sha"], SHA)
        self.assertTrue(got["zipball_url"].endswith("/zipball/" + SHA))
        self.assertIn("ref=" + SHA, get.call_args_list[1].args[0])

    def test_old_install_is_offered_main_update(self):
        # The exact tester scenario: 3.9.8 installed, Release 3.9.6,
        # main 3.9.30. Explicit check must notify, not say "ahead".
        self.pair(OWNER)
        with mock.patch.object(tg, "_installed_skill_version", return_value="3.9.8"), \
             mock.patch.object(tg, "_fetch_main_branch_update",
                               return_value=candidate("3.9.53", "main")), \
             mock.patch.object(tg, "_fetch_latest_github_release",
                               return_value=candidate("3.9.6", "release")):
            report = tg._update_check(notify=True, force=True, explicit=True)
        self.assertTrue(report["ok"], report)
        self.assertTrue(report["update_available"], report)
        self.assertEqual(report["latest_version"], "3.9.53")
        self.assertEqual(report["latest_source"], "main")
        self.assertTrue(report["notified"], report)
        st = tg.load_state()
        pend = st["update"]["pending"]
        self.assertEqual(pend["version"], "3.9.53")
        self.assertEqual(pend["stage"], "notified")  # not installed
        notify = [b for m, b, _ in self.fake.calls
                  if m == "sendRichMessage"
                  and "3.9.53" in b["rich_message"]["markdown"]]
        self.assertEqual(len(notify), 1)
