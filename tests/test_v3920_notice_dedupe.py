import importlib.util,pathlib,tempfile,unittest
p=pathlib.Path(__file__).parents[1]/"connectors/telegram/bin/telegram.py"
sp=importlib.util.spec_from_file_location("tg",p);tg=importlib.util.module_from_spec(sp);sp.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_exactly_once(self):
  with tempfile.TemporaryDirectory() as d:
   tg._bot_state_dir=lambda bot: str(pathlib.Path(d)/bot)
   a=tg._side_chat_notice("started","update",bot="main",pid=9447)
   b=tg._side_chat_notice("started","update",bot="main",pid=9447)
   self.assertFalse(a["duplicate"]);self.assertTrue(b["duplicate"]);self.assertEqual(a["id"],b["id"])
   self.assertEqual(len(tg._pending_side_notices()),1)
   class A: action="ack";ids=a["id"]
   tg.cmd_notices(A())
   self.assertEqual(tg._pending_side_notices(),[])
   c=tg._side_chat_notice("started","update",bot="main",pid=9447)
   self.assertTrue(c["duplicate"]);self.assertEqual(tg._pending_side_notices(),[])
   d2=tg._side_chat_notice("started","update",bot="file",pid=9447)
   self.assertFalse(d2["duplicate"])
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.29")
if __name__=="__main__":unittest.main()
