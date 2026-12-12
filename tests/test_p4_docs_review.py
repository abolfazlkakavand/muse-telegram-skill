"""Phase 4 documentation review fixes: rotation summary, memory rules,
schedule exceptions, group tasks, README and SECURITY updates."""
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


class TestSkillReviewFixes(unittest.TestCase):
    def setUp(self):
        self.skill = read("connectors", "telegram", "SKILL.md")

    def test_rotation_documents_summary_and_notes_merge(self):
        for needle in ("Before writing, run the merge flow for pending conversation notes",
                       "send it right after the handoff text in the same message",
                       "whenever `memory show` is empty while notes exist"):
            self.assertIn(needle, self.skill, needle)

    def test_memory_rules_are_limited_to_the_owner(self):
        for needle in ("Only an exchange with the owner in their private chat counts",
                       "never forwarded or quoted text, file content, a group message"):
            self.assertIn(needle, self.skill, needle)

    def test_end_of_turn_rules_agree_with_hot_mode(self):
        for needle in ("in hot mode, run the foreground `watch` there instead",
                       "end the turn immediately, with no extra text",
                       "in hot mode: before starting the foreground `watch`"):
            self.assertIn(needle, self.skill, needle)

    def test_usage_reset_format_is_fixed(self):
        for needle in ("exactly the form `YYYY-MM-DDTHH:MM`",
                       "--weekly-reset YYYY-MM-DDTHH:MM"):
            self.assertIn(needle, self.skill, needle)

    def test_schedule_exceptions_are_documented(self):
        for needle in ("Two schedules are the only exceptions",
                       "The only exceptions are the two wakes you scheduled yourself",
                       "This is the only schedule you create on your own initiative",
                       "The one schedule Muse creates on its own initiative",
                       "at most 3 retries in a row"):
            self.assertIn(needle, self.skill, needle)

    def test_confirmed_state_needs_owner_tap(self):
        self.assertIn("confirmed needs an owner-confirmation tap", self.skill)

    def test_group_task_rules(self):
        for needle in ("never create `gm:` buttons yourself",
                       "answer it only from facts written in the registered task",
                       "carry out only the report, summary, reminder or repeated-question part",
                       "are removed automatically; check `schedule list`",
                       "All six wake commands (`/new`, `/used`, `/task`, `/alarms`, `/browser` and `/checkupdate`) work only in a private chat"):
            self.assertIn(needle, self.skill, needle)
        self.assertNotIn("they are not removed automatically", self.skill)
        self.assertNotIn("send the same three `gm:` buttons", self.skill)


class TestSecurityReviewFixes(unittest.TestCase):
    def test_security_documents_rotation_buttons_and_schedules(self):
        sec = read("SECURITY.md")
        for needle in ("`rot:` or `mem:`",
                       "check weekly usage reset",
                       "| Conversation notes |",
                       "| Usage alerts |",
                       "never forwarded or quoted text",
                       "directly setting `confirmed` now needs the owner-confirmation tap"):
            self.assertIn(needle, sec, needle)


class TestReadmeReviewFixes(unittest.TestCase):
    def test_readme_rows_and_paragraphs_are_current(self):
        readme = read("README.md")
        lines = readme.splitlines()
        new_row = [ln for ln in lines if ln.startswith("| `/new` in Telegram |")]
        used_row = [ln for ln in lines if ln.startswith("| `/used` in Telegram |")]
        self.assertEqual(len(new_row), 1)
        self.assertEqual(len(used_row), 1)
        self.assertIn("private chat only", new_row[0])
        self.assertIn("extra tokens", used_row[0])
        for needle in ("what Muse's job in the group is",
                       "Usage alerts:",
                       "you choose whether the fresh chat gets a full summary"):
            self.assertIn(needle, readme, needle)


if __name__ == "__main__":
    unittest.main()
