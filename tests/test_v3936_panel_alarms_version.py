import os,tempfile,time,unittest
from unittest import mock
from test_telegram import tg,Base
class PanelFix(Base):
 def test_version(self): self.assertEqual(tg.VERSION,"3.9.36")
 def test_installed_version_reads_disk_not_stale_process(self):
  with tempfile.TemporaryDirectory() as d:
   p=os.path.join(d,"telegram.py");open(p,"w").write('VERSION = "9.9.9"\n')
   with mock.patch.object(tg,"__file__",p): self.assertEqual(tg._installed_skill_version(),"9.9.9")
 def test_muse_crons_merged_no_system_heartbeat_past_or_dupes(self):
  with tempfile.TemporaryDirectory() as ws:
   def job(rel,body):
    p=os.path.join(ws,rel);os.makedirs(os.path.dirname(p));open(p,"w").write(body)
   job("goals/g/crons/daily/a.md","---\nid: gemini\ntitle: Message Gemini seller daily 15:00\nenabled: true\nmode: task\nschedule:\n  kind: daily\n  timezone: Asia/Tehran\n  time: 15:00:00\n---\nbody")
   job("goals/m/crons/daily/b.md","---\nid: masner\ntitle: Message Masner Class support daily 18:00\nenabled: true\nmode: task\nschedule:\n  kind: daily\n  timezone: Asia/Tehran\n  time: 18:00:00\n---\nbody")
   job("cron.d/minutely/h.md","---\nid: heartbeat\nmode: heartbeat\nenabled: true\nschedule:\n  kind: interval\n  every: 30m\n---\n")
   job("goals/old/crons/runonce/o.md","---\nid: old\ntitle: Old\nenabled: true\nmode: task\nschedule:\n  kind: runonce\n  timezone: Asia/Tehran\n  at: 2020-01-01T10:00:00\n---\n")
   with mock.patch.dict(os.environ,{"MUSE_WORKSPACE":ws}):
    st=tg.load_state();st["config"]["timezone"]="Asia/Tehran";st["schedules"]=[{"id":"w","mode":"wake","chat_id":111,"text":"check weekly usage reset","kind":"once","next_run":time.time()+86400,"fired_at":None}]
    snap=tg._panel_snapshot(st)
   texts=[a["text"] for a in snap["alarms"]]
   self.assertEqual(snap["alarms_total"],3)
   self.assertIn("Message Gemini seller daily 15:00",texts)
   self.assertIn("Message Masner Class support daily 18:00",texts)
   self.assertNotIn("Old",texts)
if __name__=="__main__":unittest.main()
class WebAppButton(Base):
 def test_send_web_app_button_preview(self):
  self.pair(chat=111,uid=1)
  code,res,_=self.run_cli("send","--chat-id","111","--text","open","--button","🌐 مرورگر سرور|web_app:https://example.com/app","--confirm")
  self.assertEqual(code,0,res)
  btn=self.fake.sent[-1]["reply_markup"]["inline_keyboard"][0][0]
  self.assertEqual(btn["web_app"]["url"],"https://example.com/app")
