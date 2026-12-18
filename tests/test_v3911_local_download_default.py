import importlib.util, os, pathlib, sys, tempfile, unittest, urllib.error
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("tg",ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec); sys.modules["tg"]=tg; spec.loader.exec_module(tg)
def read(p): return (ROOT/"connectors/telegram"/p).read_text()
class T(unittest.TestCase):
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.60")
 def test_probe_403_old_gateway_falls_back(self):
  orig=tg._file_gateway_config; orig_open=tg._gateway_open
  tg._file_gateway_config=lambda: ("https://x:2096",None,None)
  def boom(req,timeout): raise urllib.error.HTTPError(req.full_url,403,"forbidden",{},None)
  tg._gateway_open=boom
  try: self.assertIsNone(tg._gateway_fetch_probe(1,"https://e/f","f"))
  finally: tg._file_gateway_config=orig; tg._gateway_open=orig_open
 def test_local_downloads_spool_root(self):
  with tempfile.TemporaryDirectory() as d:
   os.environ["TELEGRAM_SKILL_FILES_ROOT"]=d
   p=os.path.join(d,"downloads","f.apk"); os.makedirs(os.path.dirname(p)); pathlib.Path(p).write_bytes(b"x")
   self.assertTrue(tg._in_spool(p))
   del os.environ["TELEGRAM_SKILL_FILES_ROOT"]
 def test_docs_default_local(self):
  skill=read("SKILL.md"); fb=read("references/file-bot.md")
  self.assertIn("DEFAULT download it yourself",skill)
  self.assertIn("only when truly necessary or the owner explicitly asks",fb)
  self.assertNotIn("prefer `fetch-send`",skill)
 def test_hook_persian_and_alive_watchman(self):
  self.assertIn("never send «هوک نگهبان غیرفعال شد»",read("SKILL.md"))
  self.assertNotIn("watchman failing, hook disabled",read("SKILL.md"))
  src=(ROOT/"connectors/telegram/bin/telegram.py").read_text()
  self.assertIn('"alive-erroring"',src)
if __name__=="__main__": unittest.main()
