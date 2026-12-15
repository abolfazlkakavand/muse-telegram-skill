import importlib.util, os, pathlib, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
spec=importlib.util.spec_from_file_location("tg",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec); spec.loader.exec_module(tg)
class T(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.old=os.environ.get("TELEGRAM_SKILL_HOME");os.environ["TELEGRAM_SKILL_HOME"]=self.tmp.name
 def tearDown(self):
  if self.old is None:os.environ.pop("TELEGRAM_SKILL_HOME",None)
  else:os.environ["TELEGRAM_SKILL_HOME"]=self.old
  self.tmp.cleanup()
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.52")
 def test_notice_install_stop(self):
  n=tg._side_chat_notice("stopped","install",bot="main",pid=123,pending=0)
  self.assertEqual(n["target"],"side_chat");self.assertTrue(n["immediate"]);self.assertFalse(n["suppressed"])
  for t in ["ربات اصلی (واچمن) قطع شد","دلیل: نصب نسخهٔ جدید","نسخه فعلی:","PID:","پیام در انتظار:"]: self.assertIn(t,n["text"])
  self.assertLess(len(n["text"]),300)
 def test_notice_failure(self):
  n=tg._side_chat_notice("failed","failure",detail="409 webhook")
  self.assertTrue(n["immediate"])
  self.assertIn("وصل نشد",n["text"]); self.assertIn("409",n["text"])
 def test_wired(self):
  for t in ["side_chat_notice","--reason","Relay this text verbatim"]:
   self.assertIn(t,SRC)
  skill=(ROOT/"connectors/telegram/SKILL.md").read_text()
  self.assertIn("real transitions notify immediately",skill)
  self.assertIn("09:00",skill)
if __name__=="__main__": unittest.main()
