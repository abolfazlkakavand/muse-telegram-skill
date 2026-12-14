import importlib.util,pathlib,unittest
p=pathlib.Path(__file__).parents[1]/"connectors/telegram/bin/telegram.py";sp=importlib.util.spec_from_file_location("tg",p);tg=importlib.util.module_from_spec(sp);sp.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_version_repo(self):self.assertEqual(tg.VERSION,"3.9.23");self.assertEqual(tg.UPDATE_REPO,"abolfazlmsr/muse-telegram-skill")
 def test_both_daily(self):
  s=p.read_text();self.assertIn("_maybe_daily_update_check()\n                if BOT_NAME",s)
 def test_fallback(self):self.assertIn("releases/latest",p.read_text());self.assertIn("rate-limited",p.read_text())
 def test_queue(self):self.assertIn("side-notices.json",p.read_text());self.assertIn("notices ack",p.read_text())
if __name__=="__main__":unittest.main()
