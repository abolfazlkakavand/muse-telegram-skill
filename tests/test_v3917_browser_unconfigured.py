import importlib.util, pathlib, unittest
p=pathlib.Path(__file__).parents[1]/'connectors/telegram/bin/telegram.py'
spec=importlib.util.spec_from_file_location('tg17',p); tg=importlib.util.module_from_spec(spec); spec.loader.exec_module(tg)
class T(unittest.TestCase):
 def test_version(self): self.assertEqual(tg.VERSION,'3.9.18')
 def test_unconfigured_text_no_loop(self):
  tg.BOT_NAME='file'; t=tg._browser_unconfigured_text()
  self.assertIn('ربات فایل',t); self.assertIn('تنظیم نشده',t); self.assertIn('کار نمی‌کند',t)
 def test_menu_hides_live_commands(self):
  st={'config':{}}; cmds=[c['command'] for c in tg._effective_bot_commands(st)]
  self.assertIn('browser',cmds); self.assertNotIn('openmebrowser',cmds); self.assertNotIn('closemebrowser',cmds); self.assertNotIn('panel',cmds)
 def test_docs(self):
  d=(p.parents[1]/'references/browser.md').read_text(); self.assertIn('browser_setup',d); self.assertIn('NEVER tell',d)
if __name__=='__main__': unittest.main()
