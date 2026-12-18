"""Final token-burn audit guards (v3.9.40)."""
import os, unittest
from test_telegram import tg
HERE=os.path.dirname(os.path.abspath(__file__)); ROOT=os.path.join(HERE,"..")
def read(*p):
 with open(os.path.join(ROOT,*p),encoding="utf-8") as fh: return fh.read()
class TestTokenAudit(unittest.TestCase):
 def test_version(self):
  self.assertEqual(tg.VERSION,"3.9.55")
  self.assertIn('GATEWAY_VERSION = "3.9.55"',read("connectors","telegram","bin","file-gateway.py"))
  self.assertIn('RELAY_VERSION = "3.9.55"',read("connectors","telegram","server-relay","lib","config.js"))
 def test_read_once_and_sections_in_skill(self):
  sk=read("connectors","telegram","SKILL.md")
  self.assertIn("read-once",sk); self.assertIn("reference_sections",sk)
  self.assertLess(len(sk),35800)
 def test_section_ranges_cover_headings(self):
  for tag,(f,off,lim) in tg._REFERENCE_SECTIONS.items():
   lines=read("connectors","telegram",f).splitlines()
   self.assertLessEqual(off,len(lines),tag)
   self.assertGreater(lim,0,tag)
 def test_work_section_is_live_status_only(self):
  secs=tg._reference_sections([{"owner_command":None,"from_owner":True,"chat_type":"private","text":"دانلود کن"}])
  self.assertEqual(secs,[{"file":"references/tasks.md","offset":1,"limit":15}])
 def test_notice_relay_short_but_separate(self):
  src=read("connectors","telegram","bin","telegram.py")
  self.assertIn("Relay this text verbatim as its OWN separate",src)
  self.assertIn("09:00 daily restart summary",src)
if __name__=="__main__": unittest.main()
class TestTokenAudit2(unittest.TestCase):
 def test_auto_cleared_on_model_touch(self):
  src=read("connectors","telegram","bin","telegram.py")
  self.assertGreaterEqual(src.count('["auto"] = False'),4)
 def test_clean_update_sequence_only(self):
  src=read("connectors","telegram","bin","telegram.py")
  self.assertIn("Clean sequence: watchmen-ensure --restart --handoff",src)
  self.assertNotIn("watchmen-ensure --handoff --confirm, relay those",src)
 def test_usage_main_only(self):
  src=read("connectors","telegram","bin","telegram.py")
  self.assertIn("usage record runs on the main bot only",src)
