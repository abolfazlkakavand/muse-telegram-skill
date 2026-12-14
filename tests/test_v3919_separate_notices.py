import unittest,pathlib
R=pathlib.Path(__file__).parents[1]
SK=(R/"connectors/telegram/SKILL.md").read_text();SRC=(R/"connectors/telegram/bin/telegram.py").read_text();UP=(R/"connectors/telegram/references/update-data.md").read_text()
class T(unittest.TestCase):
 def test(self):
  self.assertIn('VERSION = "3.9.22"',SRC)
  for x in ["OWN separate","NEVER combine two bots or stop+start"]:self.assertIn(x,SK);self.assertIn(x,UP)
  self.assertIn("ONE SEPARATE message",SRC);self.assertIn("one chat.send_message per",SRC)
if __name__=="__main__":unittest.main()
