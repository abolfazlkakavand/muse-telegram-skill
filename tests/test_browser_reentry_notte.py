"""Two-browser-bugs stage (2026-12-13): re-entry zombie socket and
Notte late open. The relay/client behaviour is covered by the Node
suite (app-reentry.test.mjs); here the skill-side rules are pinned."""
import pathlib
import re
import unittest

from test_telegram import skill_docs_text

ROOT = pathlib.Path(__file__).resolve().parent.parent
SKILL = skill_docs_text()
# Stages 11+13: RELAY_VERSION lives in src/lib/config.ts.
SERVER = (ROOT / "connectors/telegram/server-relay/src/lib/config.ts").read_text()
TELEGRAM = (ROOT / "connectors/telegram/bin/telegram.py").read_text()


class TestNotteProgress(unittest.TestCase):
    def test_progress_line_before_notte_start(self):
        self.assertIn("در حال آماده‌سازی مرورگر Notte… ⏳", SKILL)
        self.assertIn("never waits in silence", SKILL)

    def test_reentry_rule_documented(self):
        self.assertIn("Re-entering after leaving to chat", SKILL)

    def test_versions_match(self):
        v = re.search(r'^VERSION = "([^"]+)"', TELEGRAM, re.M).group(1)
        r = re.search(r'RELAY_VERSION = "([^"]+)"', SERVER).group(1)
        self.assertEqual(v, r)


if __name__ == "__main__":
    unittest.main()
