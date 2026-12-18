"""Stage 7: docs/optimization guards (v3.9.40)."""
import os
import unittest

from test_telegram import tg

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


class TestStage7(unittest.TestCase):
    def test_persian_readme_exists_and_is_linked(self):
        fa = read("README.fa.md")
        self.assertIn("Install the latest version of this connector:", fa)
        self.assertIn("مخفی تایپ می‌شوند", fa)  # hidden-input note
        self.assertIn("Enter بزن", fa)
        self.assertIn("README.fa.md", read("README.md"))

    def test_docs_match_checkupdate_and_update_reality(self):
        for name in ("README.md", "SECURITY.md"):
            text = read(name)
            self.assertIn("main", text, name)
            self.assertNotIn("checks GitHub releases (zero tokens", text, name)
            self.assertNotIn("tap then wakes the agent to check", text, name)
        self.assertIn("## Uninstall", read("README.md"))
        self.assertIn("حذف نصب", read("README.fa.md"))

    def test_jalali_module_extracted_and_reexported(self):
        self.assertTrue(os.path.isfile(os.path.join(
            ROOT, "connectors", "telegram", "bin", "jalali.py")))
        self.assertEqual(tg.jalali_to_gregorian(1405, 9, 21), (2026, 12, 12))
        self.assertEqual(tg.parse_jalali_date("۲۱ آذر ۱۴۰۵"), (1405, 9, 21))
        self.assertIn("bin/jalali.py",
                      read("connectors", "telegram", "SKILL.md"))

    def test_ci_pins_actions_and_checks_shell(self):
        ci = read(".github", "workflows", "test.yml")
        self.assertIn("actions/checkout@11d5960a326750d5838078e36cf38b85af677262", ci)
        self.assertIn("shellcheck", ci)
        self.assertIn("contents: read", ci)
        self.assertTrue(os.path.isfile(os.path.join(
            ROOT, ".github", "dependabot.yml")))

    def test_version_bumped_everywhere(self):
        self.assertEqual(tg.VERSION, "3.9.55")
        self.assertIn('GATEWAY_VERSION = "3.9.55"',
                      read("connectors", "telegram", "bin", "file-gateway.py"))
        self.assertIn('RELAY_VERSION = "3.9.55"',
                      read("connectors", "telegram", "server-relay", "src", "lib", "config.ts"))


if __name__ == "__main__":
    unittest.main()
