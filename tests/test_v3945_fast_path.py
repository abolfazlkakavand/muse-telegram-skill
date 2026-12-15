"""v3.9.45: greeting fast path must not wait on notices/hook."""
import importlib.util,json,os,pathlib,tempfile,unittest
from unittest import mock
ROOT=pathlib.Path(__file__).parents[1]
spec=importlib.util.spec_from_file_location("tg",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec);spec.loader.exec_module(tg)
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
class T(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.old=os.environ.get("TELEGRAM_SKILL_HOME");os.environ["TELEGRAM_SKILL_HOME"]=self.tmp.name;tg.BOT_NAME="main"
  for bot in ("main","file"):self.write(bot)
 def tearDown(self):
  os.environ.pop("TELEGRAM_SKILL_HOME",None) if self.old is None else os.environ.__setitem__("TELEGRAM_SKILL_HOME",self.old);self.tmp.cleanup()
 def write(self,bot,pending=False,delivered_at=0):
  d=pathlib.Path(tg._bot_state_dir(bot));d.mkdir(parents=True,exist_ok=True)
  st={"allowed_chats":[111],"owners":[111],"bot_id":12345,"config":{"timezone":"Asia/Tehran"},"delivered":({"1":{"msg":{},"delivered_at":delivered_at,"arrived_at":delivered_at}} if pending else {}),"session":{}}
  (d/"state.json").write_text(json.dumps(st));return d
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.45");self.assertIn("3.9.45",tg.RELEASE_NOTES_FA)
 def test_notices_do_not_ride_message_wake(self):
  self.assertNotIn('body["pending_side_notices"] = _pend_notices',SRC)
  self.assertNotIn("Also relay each pending disconnect/connect",SRC)
 def test_pending_wake_outranks_notices_and_no_global_cooldown(self):
  now=1800000000.0;self.write("main",pending=True,delivered_at=now-5)
  for bot in ("main","file"):
   hb=pathlib.Path(tg._bot_state_dir(bot))/"watchman.heartbeat";hb.write_text("");os.utime(hb,(now-5,now-5))
  # stale immediate notice present
  tg._side_chat_notice("stopped","unexpected-gap",bot="main",pid=999,gap_s=1000,at=now-1000)
  with mock.patch.object(tg,"_spawn_watchman",return_value=(2222,"started")) as spawn:
   r=tg.decide_hook(now,False)
  self.assertEqual(r["reason"],"watchman-pending")
  self.assertEqual([c.args[0] for c in spawn.call_args_list],["file"])  # main attached grace
  # same ids within cooldown silent, new id wakes immediately
  r2=tg.decide_hook(now+30,False);self.assertEqual(r2["reason"],"pending-wake-cooldown")
  st=json.loads((pathlib.Path(tg._bot_state_dir("main"))/"state.json").read_text());st["delivered"]["2"]={"msg":{},"delivered_at":now+31};(pathlib.Path(tg._bot_state_dir("main"))/"state.json").write_text(json.dumps(st))
  r3=tg.decide_hook(now+31,False);self.assertEqual(r3["reason"],"watchman-pending")
 def test_pending_after_grace_self_heals(self):
  now=1800000000.0;self.write("main",pending=True,delivered_at=now-300)
  for bot in ("main","file"):
   hb=pathlib.Path(tg._bot_state_dir(bot))/"watchman.heartbeat";hb.write_text("");os.utime(hb,(now-300,now-300))
  with mock.patch.object(tg,"_spawn_watchman",side_effect=[(1111,"started"),(2222,"started")]) as spawn:
   r=tg.decide_hook(now,False)
  self.assertEqual(spawn.call_count,2);self.assertEqual(r["reason"],"watchman-pending")
 def test_silent_notice_ack(self):
  n=tg._side_chat_notice("stopped","unexpected-gap",bot="main",pid=999,gap_s=1000)
  class A:action="ack";ids=n["id"];silent=True
  with mock.patch.object(tg,"_send_watchman_notice",side_effect=AssertionError("spam")):
   tg.cmd_notices(A())
  self.assertEqual(tg._pending_side_notices(),[])
if __name__=="__main__":unittest.main()
