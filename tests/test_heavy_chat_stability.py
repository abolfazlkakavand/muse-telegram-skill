import json, os
from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update

class TestHeavyChatStability(W):
    def _set(self, handled, rp=None):
        kw={"session":{"id":"s","started":"","handled":handled,"rotating_until":0}}
        if rp is not None: kw["rotation_prompt"]=rp
        self.put_state(**kw)
    def _deliver(self,uid):
        self.fake.updates.append(msg(uid,111,"hello")); _,res,_=self.watch(); return res
    def test_warns_at_40_not_39(self):
        self.pair(); self._set(38); self.assertFalse(self._deliver(10)["session"].get("should_warn",False))
        self._set(39); self.assertTrue(self._deliver(11)["session"]["should_warn"])
    def test_strong_at_100_with_recent_latency(self):
        self.pair(); self._set(99)
        with open(tg.spath("events.log"),"a",encoding="utf-8") as fh:
            fh.write(json.dumps({"event":"ack","deliver_to_ack_s":[6.0,8.0]})+"\n")
        s=self._deliver(10)["session"]
        self.assertTrue(s["rotation_strong"]); self.assertEqual(s["recent_reply_median_s"],7.0)
    def test_change_tap_defaults_summary_one_click(self):
        self.pair(); self._set(40,{"state":"warned","remind_at_handled":None,"memory_mode":None,"prompt_id":"abc12345","warned_at_handled":40})
        self.fake.updates.append(cb_update(10,111,"rot:change:abc12345")); self.watch()
        rp=tg.load_state()["rotation_prompt"]
        self.assertEqual((rp["state"],rp["memory_mode"]),("confirmed","summary"))
    def test_pending_notes_in_memory_show_and_native_memory(self):
        self.pair()
        code,res,_=self.run_cli("memory","note","add","--text","durable fact","--quote","owner words","--message-id","77")
        self.assertEqual(code,0)
        code,res,_=self.run_cli("memory","show")
        self.assertEqual(res["pending_notes"][0]["text"],"durable fact")
        self.fake.updates.append(msg(20,111,"/memory")); self.watch()
        sent=[c for c in self.fake.calls if c[0]=="sendMessage"]
        self.assertTrue(any("durable fact" in str(c[1].get("text","")) for c in sent))
