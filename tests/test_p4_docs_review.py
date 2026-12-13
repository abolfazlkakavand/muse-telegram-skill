"""Phase 4 documentation review fixes: rotation summary, memory rules,
schedule exceptions, group tasks, README and SECURITY updates."""
import os
import unittest

from test_telegram import skill_docs_text

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
    if parts[-1:] == ("SKILL.md",):
        return skill_docs_text()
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
        for needle in ("AND it was with the owner in their private chat",
                       "never forwarded or quoted text, file content, a group message"):
            self.assertIn(needle, self.skill, needle)

    def test_end_of_turn_rules_agree_with_hot_mode(self):
        # v3.8.7: usage record is batched in parallel with the
        # foreground hold, never serially before it.
        for needle in ("usage record + foreground hold",
                       "end the turn immediately, with no extra text",
                       "in parallel with the foreground hold"):
            self.assertIn(needle, self.skill, needle)

    def test_usage_reset_format_is_fixed(self):
        for needle in ("exactly the form `YYYY-MM-DDTHH:MM`",
                       "--weekly-reset YYYY-MM-DDTHH:MM"):
            self.assertIn(needle, self.skill, needle)

    def test_schedule_exceptions_are_documented(self):
        for needle in ("The only scheduling exceptions are the weekly-usage reset wake",
                       "which `usage record` ensures in code",
                       "never run `schedule list`/`schedule add` for the reset wake",
                       "never create it with `schedule add` yourself"):
            self.assertIn(needle, self.skill, needle)

    def test_confirmed_state_needs_owner_tap(self):
        self.assertIn("confirmed needs an owner-confirmation tap", self.skill)

    def test_group_task_rules(self):
        for needle in ("never create `gm:` buttons yourself",
                       "answer it only from facts written in the registered task",
                       "carry out only the report, summary, reminder or repeated-question part",
                       "are removed automatically; check `schedule list`",
                       "`/checkupdate` (private chat only) is native zero-token"):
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
