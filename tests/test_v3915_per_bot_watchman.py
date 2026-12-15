import importlib.util,pathlib,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("tg",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec);spec.loader.exec_module(tg)
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
class T(unittest.TestCase):
 def test_version(self):self.assertEqual(tg.VERSION,"3.9.41")
 def test_per_bot_names(self):
  self.assertIn("ربات اصلی (واچمن) قطع شد",tg._side_chat_notice("stopped","manual",bot="main")["text"])
  n=tg._side_chat_notice("started","restart",bot="file");self.assertIn("ربات فایل (واچمن) وصل شد",n["text"]);self.assertEqual(n["bot"],"file")
  self.assertNotIn('bot="both"',SRC);self.assertIn('"side_chat_notices"',SRC)
 def test_hook_requires_live_pid_not_fresh_heartbeat(self):
  self.assertIn('if info["pending"]:',SRC)
  self.assertIn("_spawn_watchman(bot, wait_s=12)",SRC)
 def test_pending_stale_60(self):self.assertEqual(tg.OWNER_STALE_REDELIVER_SECONDS,60)
 def test_telegram_notice_only_that_bot(self):self.assertIn("def _send_watchman_notice(bot, notice)",SRC)
if __name__=="__main__":unittest.main()
