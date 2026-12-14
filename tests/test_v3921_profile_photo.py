import importlib.util, json, os, pathlib, tempfile, unittest
ROOT=pathlib.Path(__file__).parents[1]/"connectors/telegram"
def load(name,path):
 sp=importlib.util.spec_from_file_location(name,path);m=importlib.util.module_from_spec(sp);sp.loader.exec_module(m);return m
tg=load("tg_profile",ROOT/"bin/telegram.py")
gw=load("gw_profile",ROOT/"bin/file-gateway.py")
class T(unittest.TestCase):
 def test_gateway_allowlist_and_version(self):
  self.assertEqual(tg.VERSION,"3.9.29")
  self.assertEqual(gw.GATEWAY_VERSION,"3.9.29")
  self.assertIn("setMyProfilePhoto",gw.ALLOWED_METHODS)
  self.assertIn("getUserProfilePhotos",gw.ALLOWED_METHODS)
 def test_set_then_verify(self):
  calls=[];outs=[]
  old_api,old_out,old_bot=tg.api,tg.out,tg.BOT_NAME
  old_root=os.environ.get("TELEGRAM_SKILL_FILES_ROOT")
  try:
   with tempfile.TemporaryDirectory() as d:
    p=pathlib.Path(d)/"profile.jpg";p.write_bytes(b"\xff\xd8\xff"+b"x"*100)
    os.environ["TELEGRAM_SKILL_FILES_ROOT"]=d
    tg.BOT_NAME="file";tg.out=outs.append
    def fake_api(method,params=None,**kw):
     calls.append((method,params,kw))
     if method=="setMyProfilePhoto":return True
     if method=="getMe":return {"id":9088666167,"username":"museaimsr2_bot"}
     if method=="getUserProfilePhotos":
      return {"total_count":1,"photos":[[{"file_id":"small","file_size":10},{"file_id":"large","file_size":20}]]}
     raise AssertionError(method)
    tg.api=fake_api
    tg._ledger_completed=lambda *a:None
    tg._ledger_begin=lambda *a:None
    tg._ledger_complete=lambda *a:None
    class A:file=str(p);check_only=False;confirm=True;operation_id="profile-test"
    tg.cmd_profile_photo(A())
   self.assertEqual([c[0] for c in calls],["setMyProfilePhoto","getMe","getUserProfilePhotos"])
   photo=json.loads(calls[0][1]["photo"])
   self.assertEqual(photo,{"type":"static","photo":"attach://profile_photo"})
   self.assertEqual(calls[0][2]["multipart"][0],"profile_photo")
   self.assertEqual(outs[-1]["username"],"museaimsr2_bot")
   self.assertEqual(outs[-1]["profile_photos"],1)
   self.assertEqual(outs[-1]["profile_photo_file_id"],"large")
  finally:
   tg.api,tg.out,tg.BOT_NAME=old_api,old_out,old_bot
   if old_root is None:os.environ.pop("TELEGRAM_SKILL_FILES_ROOT",None)
   else:os.environ["TELEGRAM_SKILL_FILES_ROOT"]=old_root
if __name__=="__main__":unittest.main()
