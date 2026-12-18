import time, unittest
from test_v396_lease import V396
from test_telegram import tg
OWNER=111
class TestCancelDelay(V396):
    def test_stale_no_status_redelivered_early(self):
        self.pair(); self.seed(10,n=1,delivered_ago=200,until_ago=-400)
        due,dropped=tg._due(); self.assertEqual([m["update_id"] for m in due],[10]); self.assertEqual(dropped,[])
    def test_auto_status_no_heartbeat_stale(self):
        self.pair(); self.seed(10,n=1,delivered_ago=200,until_ago=-400); self.set_status("10:work",auto=True,heartbeat=None)
        due,_=tg._due(); self.assertEqual([m["update_id"] for m in due],[10])
    def test_fresh_heartbeat_protects_long_work(self):
        self.pair(); self.seed(10,n=1,delivered_ago=700,until_ago=-400); self.set_status("10:work",heartbeat=time.time())
        due,_=tg._due(); self.assertEqual(due,[])
    def test_recent_delivery_not_redelivered(self):
        self.pair(); self.seed(10,n=1,delivered_ago=30,until_ago=-400)
        due,_=tg._due(); self.assertEqual(due,[])
    def test_group_not_early(self):
        self.pair(); self.seed(20,chat_id=-100123,chat_type="supergroup",n=1,delivered_ago=200,until_ago=-400)
        due,_=tg._due(); self.assertEqual(due,[])
    def test_version(self): self.assertEqual(tg.VERSION,"3.9.59")
if __name__=="__main__": unittest.main()
