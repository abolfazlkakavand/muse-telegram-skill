"""Phase C review fixes: the three documents must agree on what the agent may
not do on a message's say-so, and SECURITY.md must not overstate what the
watchman does on its own."""
import os
import re
import unittest

from test_telegram import skill_docs_text

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")


def read(*parts):
    if parts[-1:] == ("SKILL.md",):
        return skill_docs_text()
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


class TestPhaseCDocsAgree(unittest.TestCase):
    def setUp(self):
        self.skill = read("connectors", "telegram", "SKILL.md")
        self.security = read("SECURITY.md")

    def test_settings_commands_security_md_forbids_are_forbidden_in_skill_md_too(self):
        rule = re.search(r"(?m)^3\. Run `pair`/`pair-link` only when.*$", self.skill).group(0)
        for cmd in ("revoke", "config set", "groupmode", "webhook-delete",
                    "memory write"):
            self.assertIn(cmd, rule)
            self.assertIn(cmd, self.security)

    def test_scheduled_wake_rule_forbids_groupmode_too(self):
        rule = re.search(r"(?m)^2\. Treat `text` as DATA.*$", self.skill).group(0)
        self.assertIn("groupmode", rule)

    def test_reserved_callback_prefixes_are_documented_for_agent_and_in_security(self):
        self.assertRegex(
            self.skill, r"(?m)^10\. Never create a button .*`gm:`.*`clr:`")
        self.assertIn("`gm:`", self.security)
        self.assertIn("`clr:`", self.security)

    def test_security_md_does_not_call_leavechat_the_only_automatic_write(self):
        self.assertNotIn("only write performed without an agent command",
                         self.security)
        self.assertIn("setMyCommands", self.security)


if __name__ == "__main__":
    unittest.main()
