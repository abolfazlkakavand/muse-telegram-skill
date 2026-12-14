import importlib.util, json, os, sys, tempfile, unittest
from unittest import mock
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec=importlib.util.spec_from_file_location("tg",os.path.join(ROOT,"connectors/telegram/bin/telegram.py"))
tg=importlib.util.module_from_spec(spec);spec.loader.exec_module(tg)
class SelfRestartNotices(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.old_home=os.environ.get("TELEGRAM_SKILL_HOME");os.environ["TELEGRAM_SKILL_HOME"]=self.tmp.name;tg.BOT_NAME="file"
 def tearDown(self):
  if self.old_home is None:os.environ.pop("TELEGRAM_SKILL_HOME",None)
  else:os.environ["TELEGRAM_SKILL_HOME"]=self.old_home
  os.environ.pop(tg.SELF_RESTART_NOTICE_ENV,None);self.tmp.cleanup()
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.37")
 def test_begin_queues_stopped_then_execs_with_marker(self):
  with mock.patch.object(tg.os,"execv") as ex:
   tg._begin_watchman_self_restart("3.9.37")
  ex.assert_called_once();pend=tg._pending_side_notices();self.assertEqual(len(pend),1)
  self.assertEqual((pend[0]["bot"],pend[0]["event"],pend[0]["reason"]),("file","stopped","update"))
  self.assertIn("ربات فایل (واچمن) قطع شد",pend[0]["text"])
  self.assertTrue(os.environ[tg.SELF_RESTART_NOTICE_ENV].endswith(pend[0]["id"]))
 def test_finish_queues_started_separate_ordered_and_wakes(self):
  with mock.patch.object(tg.os,"execv"):tg._begin_watchman_self_restart("3.9.37")
  printed=[]
  with mock.patch.object(tg,"out",side_effect=printed.append):
   self.assertTrue(tg._finish_watchman_self_restart())
  body=printed[0];self.assertEqual(body["event"],"watchman_notices")
  notices=body["side_chat_notices"];self.assertEqual([n["event"] for n in notices],["stopped","started"])
  self.assertLess(notices[0]["seq"],notices[1]["seq"])
  self.assertIn("ربات فایل (واچمن) وصل شد",notices[1]["text"])
  self.assertIn("notices ack --ids <stopped-id>",body["next"])
  self.assertIn("notices ack --ids <started-id>",body["next"])
  self.assertNotIn(tg.SELF_RESTART_NOTICE_ENV,os.environ)
 def test_no_marker_no_notice(self):
  self.assertFalse(tg._finish_watchman_self_restart());self.assertEqual(tg._pending_side_notices(),[])
 def test_ack_sends_telegram_after_side_chat_in_order(self):
  with mock.patch.object(tg.os,"execv"):tg._begin_watchman_self_restart("3.9.37")
  with mock.patch.object(tg,"out"):tg._finish_watchman_self_restart()
  pend=tg._pending_side_notices();sent=[]
  class A:action="ack";ids=",".join(n["id"] for n in pend)
  with mock.patch.object(tg,"_send_watchman_notice",side_effect=lambda bot,n:sent.append((bot,n["event"])) or True),mock.patch.object(tg,"out"):
   tg.cmd_notices(A())
  self.assertEqual(sent,[("file","stopped"),("file","started")]);self.assertEqual(tg._pending_side_notices(),[])
if __name__=="__main__":unittest.main()
