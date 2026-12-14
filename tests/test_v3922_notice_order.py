import importlib.util,pathlib,tempfile,unittest
p=pathlib.Path(__file__).parents[1]/"connectors/telegram/bin/telegram.py"
sp=importlib.util.spec_from_file_location("tg",p);tg=importlib.util.module_from_spec(sp);sp.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_side_first_then_telegram_seq_order(self):
  with tempfile.TemporaryDirectory() as d:
   tg._bot_state_dir=lambda bot:str(pathlib.Path(d)/bot)
   sent=[];tg._send_watchman_notice=lambda bot,n:(sent.append((bot,n["event"],n["seq"])),tg._finish_telegram_notice(bot,n["id"],True),True)[2]
   outs=[];tg.out=outs.append
   # file event first, main second: pending must keep event order,
   # not main-before-file grouping.
   a=tg._side_chat_notice("stopped","update",bot="file",pid=11)
   b=tg._side_chat_notice("stopped","update",bot="main",pid=12)
   self.assertEqual([x["id"] for x in tg._pending_side_notices()],[a["id"],b["id"]])
   self.assertEqual(sent,[])  # nothing to Telegram before side relay+ack
   class A:action="ack";ids=b["id"]+","+a["id"]  # ack order must not reverse
   tg.cmd_notices(A())
   self.assertEqual([x[0] for x in sent],["file","main"])
   self.assertEqual(tg._pending_side_notices(),[])
   tg.cmd_notices(A())  # repeat ack sends nothing again
   self.assertEqual(len(sent),2)
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.30")
if __name__=="__main__":unittest.main()
