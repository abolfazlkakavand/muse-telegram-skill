import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKILL = os.path.join(ROOT, "connectors", "telegram")


class TestFastLauncher(unittest.TestCase):
    def run_cli(self, script, *args):
        env = dict(os.environ, TELEGRAM_STATE_DIR="/tmp/tg-fast-test-state")
        return subprocess.run(
            [sys.executable, "-S", os.path.join(SKILL, "bin", script), *args],
            capture_output=True, text=True, env=env, timeout=30)

    def test_launcher_matches_source_cli(self):
        a = self.run_cli("tg.py", "--help")
        b = self.run_cli("telegram.py", "--help")
        self.assertEqual(a.returncode, b.returncode)
        self.assertEqual(a.stdout, b.stdout)

    def test_launcher_listed_in_manifest(self):
        with open(os.path.join(SKILL, "SKILL.md"), encoding="utf-8") as fh:
            self.assertIn("- bin/tg.py", fh.read())

    def test_wake_next_uses_launcher(self):
        with open(os.path.join(SKILL, "bin", "telegram.py"),
                  encoding="utf-8") as fh:
            src = fh.read()
        self.assertIn("PLAIN: ONE block: python3 -S bin/tg.py", src)


if __name__ == "__main__":
    unittest.main()
