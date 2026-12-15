import importlib.util,os,pathlib,tempfile,unittest
p=pathlib.Path(__file__).parents[1]/"connectors/telegram/bin/telegram.py"
sp=importlib.util.spec_from_file_location("tg",p);tg=importlib.util.module_from_spec(sp);sp.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_routine_events_journal_order_no_telegram(self):
  with tempfile.TemporaryDirectory() as d:
   old=os.environ.get("TELEGRAM_SKILL_HOME");os.environ["TELEGRAM_SKILL_HOME"]=d
   try:
    tg._side_chat_notice("stopped","update",bot="file",pid=11)
    tg._side_chat_notice("stopped","update",bot="main",pid=12)
    self.assertEqual([x["bot"] for x in tg._load_restart_journal()],["file","main"])
    self.assertEqual(tg._pending_side_notices(),[])
   finally:
    if old is None:os.environ.pop("TELEGRAM_SKILL_HOME",None)
    else:os.environ["TELEGRAM_SKILL_HOME"]=old
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.38")
if __name__=="__main__":unittest.main()
