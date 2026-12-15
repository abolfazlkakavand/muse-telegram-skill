import importlib.util,os,pathlib,tempfile,unittest
p=pathlib.Path(__file__).parents[1]/"connectors/telegram/bin/telegram.py"
sp=importlib.util.spec_from_file_location("tg",p);tg=importlib.util.module_from_spec(sp);sp.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_update_connect_exactly_once_per_bot(self):
  with tempfile.TemporaryDirectory() as d:
   old=os.environ.get("TELEGRAM_SKILL_HOME");os.environ["TELEGRAM_SKILL_HOME"]=d
   try:
    a=tg._side_chat_notice("started","update",bot="main",pid=9447)
    b=tg._side_chat_notice("started","update",bot="main",pid=9447)
    self.assertTrue(a["immediate"]);self.assertFalse(a["suppressed"])
    self.assertFalse(a["duplicate"]);self.assertTrue(b["duplicate"])
    self.assertEqual(len(tg._load_restart_journal()),1)
    self.assertEqual([x["bot"] for x in tg._pending_side_notices()],["main"])
    c=tg._side_chat_notice("started","update",bot="file",pid=9447)
    self.assertFalse(c["duplicate"]);self.assertEqual(len(tg._load_restart_journal()),2)
    self.assertEqual([x["bot"] for x in tg._pending_side_notices()],["main","file"])
   finally:
    if old is None:os.environ.pop("TELEGRAM_SKILL_HOME",None)
    else:os.environ["TELEGRAM_SKILL_HOME"]=old
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.52")
if __name__=="__main__":unittest.main()
