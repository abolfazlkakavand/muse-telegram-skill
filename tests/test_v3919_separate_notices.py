import unittest,pathlib
R=pathlib.Path(__file__).parents[1]
SK=(R/"connectors/telegram/SKILL.md").read_text();SRC=(R/"connectors/telegram/bin/telegram.py").read_text();UP=(R/"connectors/telegram/references/update-data.md").read_text()
class T(unittest.TestCase):
 def test_disconnect_connect_daily_policy(self):
  self.assertIn('VERSION = "3.9.52"',SRC)
  for x in ["real transitions notify immediately","09:00","never combine bots"]:self.assertIn(x,SK)
  self.assertIn("summarized once at 09:00",UP)
  self.assertNotIn("relay EACH stopped notice",SRC)
if __name__=="__main__":unittest.main()
