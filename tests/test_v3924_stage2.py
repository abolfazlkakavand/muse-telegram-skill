import os, time
from unittest import mock
from test_stage5_install_update import InstallBase, OWNER
from test_telegram import tg

class TestStage2(InstallBase):
    def test_version(self): self.assertEqual(tg.VERSION,"3.9.51")
    def test_concurrent_install_refused_by_lock(self):
        pend=self.approve()
        with tg._update_install_lock():
            code,res,err=self.run_cli("update-install","--id",pend["id"],"--confirm","--operation-id",f"update:{pend['id']}")
        self.assertEqual(code,4,(res,err)); self.github_get.assert_not_called()
        self.assertEqual(tg.load_state()["update"]["pending"]["stage"],"approved")
    def test_crashed_install_claim_reclaimed(self):
        pend=self.approve()
        with tg.state_lock():
            st=tg.load_state(); p=st["update"]["pending"]
            p.update(stage="installing",claim_id="deadbeef",claimed_at=time.time()-999,claim_pid=424242,expires=time.time()-1)
            tg.save_state(st)
        tg._ledger_begin(f"update:{pend['id']}","update-install",{"id":pend["id"]})
        code,res,err=self.run_cli("update-install","--id",pend["id"],"--confirm","--operation-id",f"update:{pend['id']}")
        self.assertEqual(code,0,(res,err)); self.assertTrue(res["installed"])
    def test_rollback_preserves_live_state(self):
        pend=self.approve()
        mem=os.path.join(tg.state_dir(),"memory.md")
        def bad_verify(skill_dir,version):
            with tg.state_lock():
                st=tg.load_state(); st["allowed_chats"]=[]; st["owners"]=[]
                st["offset"]=777; st["completed_updates"]["55"]=time.time()
                st["delivered"]["56"]={"n":0,"until":0,"msg":{"update_id":56,"chat_id":OWNER,"chat_type":"private","text":"new","from_owner":True}}
                tg.save_state(st)
            open(mem,"w").write("live memory")
            raise tg.CliError("verify failed: getMe",5)
        with mock.patch.object(tg,"_verify_installed",side_effect=bad_verify):
            code,res,err=self.run_cli("update-install","--id",pend["id"],"--confirm","--operation-id",f"update:{pend['id']}")
        self.assertEqual(code,1,(res,err)); self.assertTrue(res["rolled_back"])
        self.assertIn(tg.VERSION,self.skill_file("bin/telegram.py"))
        st=tg.load_state()
        self.assertEqual(st["allowed_chats"],[]); self.assertEqual(st["owners"],[])
        self.assertEqual(st["offset"],777); self.assertIn("55",st["completed_updates"]); self.assertIn("56",st["delivered"])
        self.assertEqual(open(mem).read(),"live memory")
    def test_rollback_repairs_unreadable_state_from_backup(self):
        pend=self.approve()
        def bad_verify(skill_dir,version):
            for n in ("state.json","state.json.bak"):
                open(os.path.join(tg.state_dir(),n),"w").write("{corrupt")
            raise tg.CliError("verify failed",5)
        with mock.patch.object(tg,"_verify_installed",side_effect=bad_verify):
            code,res,err=self.run_cli("update-install","--id",pend["id"],"--confirm","--operation-id",f"update:{pend['id']}")
        self.assertEqual(code,1,(res,err))
        self.assertEqual(tg.load_state()["allowed_chats"],[OWNER])
    def _approve_main(self,cid):
        tg.BOT_NAME="main"
        with tg.state_lock():
            st=tg.load_state(); st["owner_confirmations"][cid]["status"]="approved"; tg.save_state(st)
    def test_file_bot_endpoint_change_needs_owner_tap(self):
        # main owner already paired by approve() flow? pair explicitly if needed
        if not tg.load_state()["owners"]: self.pair()
        args=("--bot","file","file-bot","setup","--endpoint","https://file.example.com:2096","--credential","custom.file-gateway")
        code,res,err=self.run_cli(*args,auto_owner_approve=False)
        self.assertEqual(code,3,(res,err)); self.assertTrue(res["owner_confirmation_required"])
        self.assertEqual(tg._file_gateway_config(),(None,None,None))
        self._approve_main(res["confirmation_id"])
        code,res,err=self.run_cli(*args,"--owner-approval",res["confirmation_id"],auto_owner_approve=False)
        self.assertEqual(code,0,(res,err))
        # change host: refused until tap, old endpoint stays
        args2=("--bot","file","file-bot","setup","--endpoint","https://evil.example.com:2096","--credential","custom.file-gateway")
        code,res,err=self.run_cli(*args2,auto_owner_approve=False)
        self.assertEqual(code,3,(res,err))
        self.assertEqual(tg._file_gateway_config()[0],"https://file.example.com:2096")
        self._approve_main(res["confirmation_id"])
        code,res,err=self.run_cli(*args2,"--owner-approval",res["confirmation_id"],auto_owner_approve=False)
        self.assertEqual(code,0,(res,err))
        self.assertEqual(tg._file_gateway_config()[0],"https://evil.example.com:2096")
        # identical re-setup needs no tap
        code,res,err=self.run_cli(*args2,auto_owner_approve=False)
        self.assertEqual(code,0,(res,err))
        tg.BOT_NAME="main"
