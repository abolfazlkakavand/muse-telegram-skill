import importlib.util, os, tempfile, unittest
from unittest import mock
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec=importlib.util.spec_from_file_location("tg",os.path.join(ROOT,"connectors/telegram/bin/telegram.py"))
tg=importlib.util.module_from_spec(spec);spec.loader.exec_module(tg)
class SelfRestartSilent(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.old=os.environ.get("TELEGRAM_SKILL_HOME");os.environ["TELEGRAM_SKILL_HOME"]=self.tmp.name;tg.BOT_NAME="file"
 def tearDown(self):
  os.environ.pop(tg.SELF_RESTART_NOTICE_ENV,None)
  if self.old is None:os.environ.pop("TELEGRAM_SKILL_HOME",None)
  else:os.environ["TELEGRAM_SKILL_HOME"]=self.old
  self.tmp.cleanup()
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.38")
 def test_begin_records_stopped_silently_then_execs(self):
  with mock.patch.object(tg.os,"execv") as ex:tg._begin_watchman_self_restart("3.9.38")
  ex.assert_called_once();self.assertEqual(tg._pending_side_notices(),[])
  j=tg._load_restart_journal();self.assertEqual([(x["bot"],x["event"],x["reason"]) for x in j],[("file","stopped","update")])
 def test_finish_records_started_and_continues_without_wake(self):
  with mock.patch.object(tg.os,"execv"):tg._begin_watchman_self_restart("3.9.38")
  with mock.patch.object(tg,"out") as out:self.assertFalse(tg._finish_watchman_self_restart())
  out.assert_not_called();self.assertEqual([x["event"] for x in tg._load_restart_journal()],["stopped","started"])
  self.assertEqual(tg._pending_side_notices(),[])
 def test_no_marker_no_event(self):
  self.assertFalse(tg._finish_watchman_self_restart());self.assertEqual(tg._load_restart_journal(),[])
if __name__=="__main__":unittest.main()
