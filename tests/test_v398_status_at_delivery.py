import time, unittest
from test_telegram import tg
from test_watch import W
class V398(W):
 def test_status_created_at_delivery(self):
  self.pair(); now=time.time()
  m={"update_id":777,"chat_id":111,"from_owner":True,"chat_type":"private","text":"فایل رو دانلود کن"}
  tg._start_work_status_now([(m,"فایل رو دانلود می‌کنه")],now)
  rec=tg.load_state()["live_statuses"]["777:work"]
  self.assertEqual(rec["started_at"],now)
  self.assertEqual(rec["state"],"running")
  self.assertTrue(rec["message_id"])
 def test_no_status_after_finished(self):
  self.pair(); now=time.time()
  with tg.state_lock():
   st=tg.load_state(); tg._record_status_tombstone(st,"778:work"); tg.save_state(st)
  m={"update_id":778,"chat_id":111,"from_owner":True,"chat_type":"private","text":"x"}
  tg._start_work_status_now([(m,"کار می‌کنه")],now)
  self.assertNotIn("778:work",tg.load_state().get("live_statuses") or {})
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.13")
