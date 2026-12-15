import unittest,pathlib
ROOT=pathlib.Path(__file__).resolve().parents[1]
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
SKILL=(ROOT/"connectors/telegram/references/update-data.md").read_text()
class T(unittest.TestCase):
 def test_version(self): self.assertIn('VERSION = "3.9.40"',SRC)
 def test_auto_ack(self): self.assertIn("Manual-recovery duplicate guard",SRC)
 def test_no_plain_status(self): self.assertIn("never auto live status",SRC)
 def test_notices(self):
  self.assertIn("notify immediately",SKILL)
  self.assertIn("coalesced journal-only",SKILL)
if __name__=="__main__": unittest.main()
