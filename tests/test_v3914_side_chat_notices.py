import importlib.util, pathlib, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
spec=importlib.util.spec_from_file_location("tg",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec); spec.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.14")
 def test_notice_install_stop(self):
  n=tg._side_chat_notice("stopped","install",bot="both",pid=123,pending=0)
  self.assertEqual(n["target"],"telegram_side_chat")
  for t in ["هر دو واچمن قطع شد","دلیل: نصب نسخهٔ جدید","نسخه:","PID:","پیام در انتظار:"]: self.assertIn(t,n["text"])
  self.assertLess(len(n["text"]),300)
 def test_notice_failure(self):
  n=tg._side_chat_notice("failed","failure",detail="409 webhook")
  self.assertIn("وصل نشد",n["text"]); self.assertIn("409",n["text"])
 def test_wired(self):
  for t in ["side_chat_notice","--reason","Relay `text` verbatim to the Telegram side chat"]:
   self.assertIn(t,SRC)
  skill=(ROOT/"connectors/telegram/SKILL.md").read_text()
  self.assertIn("EVERY watchman stop, start, restart, handoff and failure",skill)
  self.assertIn("never silent",skill)
if __name__=="__main__": unittest.main()
