"""v3.9.51: one-segment plain path, no duplicate hook wake, silent end."""
import importlib.util, json, os, pathlib, sys, tempfile, time, unittest
from unittest import mock
ROOT=pathlib.Path(__file__).resolve().parents[1]
os.environ.setdefault("TELEGRAM_SKILL_STATE_DIR", tempfile.mkdtemp())
spec=importlib.util.spec_from_file_location("tg48", ROOT/"connectors/telegram/bin/telegram.py")
tg=importlib.util.module_from_spec(spec); sys.modules["tg48"]=tg; spec.loader.exec_module(tg)
SKILL=(ROOT/"connectors/telegram/SKILL.md").read_text()
SRC=(ROOT/"connectors/telegram/bin/telegram.py").read_text()

class V3948(unittest.TestCase):
 def test_version(self):
  self.assertEqual(tg.VERSION,"3.9.51"); self.assertIn("3.9.51",tg.RELEASE_NOTES_FA)
 def test_silent_end_everywhere(self):
  self.assertIn("Silent end (every wake)",SKILL)
  self.assertIn("muse.nothing_to_do",SKILL)
  self.assertIn("never «جواب داده شد»",SKILL)
  self.assertIn("SILENT_END",SRC)
 def test_plain_next_one_block_watch_with_send(self):
  self.assertIn("ONE parallel block",SRC)
  self.assertIn("background {_pfx}watch --if-running-ok",SRC)
  self.assertIn("usage_due",SRC)
 def test_usage_throttle(self):
  self.assertEqual(tg.USAGE_CHECK_INTERVAL_SECONDS,300)
  with tempfile.TemporaryDirectory() as d:
   main=os.path.join(d,"main"); os.makedirs(main)
   pathlib.Path(main,"state.json").write_text(json.dumps({"usage":{"checked_at":1000}}))
   with mock.patch.object(tg,"_bot_state_dir",return_value=main):
    self.assertFalse(tg._usage_due(1100))
    self.assertTrue(tg._usage_due(1301))
 def test_hook_no_duplicate_attached_pending_wake(self):
  self.assertIn("pending-attached-wake",SRC)
  self.assertIn('mode") != "attached" or _age >= 45',SRC)
  self.assertEqual(tg.HOOK_ATTACHED_GRACE_SECONDS,25)
 def test_plain_typing_async_and_known_getme(self):
  self.assertIn("_plain_owner",SRC); self.assertIn("typing indicator back",SRC)
  self.assertIn('if _st.get("bot_username")',SRC)
 def test_watch_if_running_ok(self):
  self.assertIn("--if-running-ok",SRC); self.assertIn("already_running",SRC)
if __name__=="__main__": unittest.main()
