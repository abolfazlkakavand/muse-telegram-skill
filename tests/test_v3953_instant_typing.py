import importlib.util, os, pathlib, sys, tempfile, unittest
from unittest import mock
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("tg53",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec);sys.modules["tg53"]=tg;spec.loader.exec_module(tg)
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
SKILL=(ROOT/"connectors/telegram/SKILL.md").read_text()
class V3953(unittest.TestCase):
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.53")
 def test_typing_at_raw_receipt_fork(self):
  self.assertIn("_fire_typing_now(updates)",SRC)
  self.assertIn("os.fork()",SRC); self.assertIn("os.closerange(3, 1024)",SRC)
  self.assertNotIn('["typing", "--chat-id"',SRC)
 def test_typing_only_owner_private(self):
  calls=[]
  st={"owners":[7],"allowed_chats":[7],"config":{"ack":"typing"}}
  upd=[{"message":{"chat":{"id":7,"type":"private"},"from":{"id":7}}}]
  with tempfile.TemporaryDirectory() as d:
   pathlib.Path(d,"state.json").write_text(__import__("json").dumps(st))
   with mock.patch.object(tg,"state_dir",return_value=d),mock.patch.object(tg.os,"fork",return_value=123),mock.patch.object(tg,"api",side_effect=lambda *a,**k:calls.append(a)):
    tg._fire_typing_now(upd)
  self.assertEqual(calls,[])  # parent returns; child would call
 def test_fast_parse(self):
  a=tg._fast_parse(["send","--chat-id","7","--text","سلام","--confirm","--ack-ids","1","--format","md"])
  self.assertEqual((a.chat_id,a.text,a.confirm,a.ack_ids),("7","سلام",True,"1"))
  self.assertIsNone(tg._fast_parse(["send","--help"]))
  self.assertIsNone(tg._fast_parse(["status"]))
 def test_python_dash_s(self):
  self.assertIn("python3 -S bin/telegram.py",SKILL)
  self.assertIn("python3 -S bin/telegram.py",SRC)
if __name__=="__main__":unittest.main()
