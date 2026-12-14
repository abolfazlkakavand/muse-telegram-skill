import unittest,pathlib
SKILL=pathlib.Path("connectors/telegram/SKILL.md").read_text()
class T(unittest.TestCase):
 def test_natural(self):
  for x in ["Natural replies","never canned","emoji-only only when genuinely appropriate","varied, contextual","version 3.9.19"]:self.assertIn(x,SKILL)
if __name__=="__main__":unittest.main()
