import time, unittest
from test_telegram import tg
from test_watch import W
class V397(W):
 def test_orphan_auto_status_deleted(self):
  self.pair(); now=time.time()
  with tg.state_lock():
   st=tg.load_state(); st.setdefault("live_statuses",{})["999:work"]={"chat_id":111,"owner_id":111,"message_id":31,"label":"فایل رو دانلود می‌کنه","state":"running","started_at":now-3600,"updated_at":now,"last_edit_at":now,"cancel_requested":False,"auto":True,"auto_delete_pending":False}; tg.save_state(st)
  tg._refresh_live_statuses(now)
  self.assertNotIn("999:work",tg.load_state().get("live_statuses") or {})
  self.assertTrue(True)
 def test_dropped_persian_and_status_gone(self):
  self.pair(); now=time.time()
  with tg.state_lock():
   st=tg.load_state(); st.setdefault("live_statuses",{})["998:work"]={"chat_id":111,"owner_id":111,"message_id":32,"label":"کار","state":"running","started_at":now,"updated_at":now,"last_edit_at":now,"cancel_requested":False,"auto":True,"auto_delete_pending":False}; tg.save_state(st)
  tg._effects([],[],[{"chat_id":111,"message_id":20,"update_id":998}],[],"typing")
  texts=[c.get("text","") for c in self.fake.sent if True]
  self.assertTrue(any("۳ بار تلاش" in t for t in texts))
  self.assertNotIn("998:work",tg.load_state().get("live_statuses") or {})
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.11")
