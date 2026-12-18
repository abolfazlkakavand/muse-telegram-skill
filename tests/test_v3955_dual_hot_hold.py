import importlib.util,os,pathlib,sys,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
os.environ.setdefault("TELEGRAM_SKILL_HOME",tempfile.mkdtemp())
spec=importlib.util.spec_from_file_location("tg55",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec);sys.modules["tg55"]=tg;spec.loader.exec_module(tg)
SKILL=(ROOT/"connectors/telegram/SKILL.md").read_text();SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
class V3955(unittest.TestCase):
 def test_version(self):
  self.assertEqual(tg.VERSION,"3.9.60");self.assertIn("3.9.60",tg.RELEASE_NOTES_FA);self.assertIn("v3.9.60",SKILL)
 def test_combined_hot_hold(self):
  self.assertIn("def cmd_watch_both",SRC);self.assertIn("watch-both yield_ms=120000",SRC)
  self.assertIn("polls BOTH bots",SKILL);self.assertIn("no cold wake",SKILL)
 def test_fast_parser(self):
  a=tg._fast_parse(["watch-both"]);self.assertIsNotNone(a);self.assertEqual(a.cmd,"watch-both")
 def test_respects_stopped(self):
  self.assertIn("_bot_intentionally_down",SRC);self.assertIn("watchman.stopped",SRC)
if __name__=="__main__":unittest.main()
