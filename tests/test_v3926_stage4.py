import importlib.util, json, os, time
from unittest import mock
from test_file_bot import FileBot, tg, ROOT

spec = importlib.util.spec_from_file_location(
    "file_gateway", os.path.join(ROOT, "bin", "file-gateway.py"))
gw = importlib.util.module_from_spec(spec); spec.loader.exec_module(gw)
SETUP = open(os.path.join(ROOT, "hooks", "file-bot-setup.sh")).read()
UPDATE = open(os.path.join(ROOT, "hooks",
                           "file-bot-server-update.sh")).read()


class TestStage4(FileBot):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.47")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.47")

    def test_no_old_username_and_pinned_hash(self):
        for root, _d, files in os.walk(os.path.join(ROOT, "..", "..")):
            if "node_modules" in root or ".git" in root:
                continue
            for f in files:
                if f.endswith((".py", ".sh", ".md", ".js")):
                    txt = open(os.path.join(root, f),
                               errors="ignore").read()
                    self.assertNotIn("abolfazl" + "kakavand", txt, f)
        self.assertIn("github.com/abolfazlmsr/muse-telegram-skill",
                      SETUP)
        self.assertIn('PREBUILT_SHA256="b24722ad', SETUP)
        self.assertNotIn(".sha256\"", SETUP)   # not same-release
        self.assertNotIn("PREBUILT_SHA256_URL", SETUP)

    def test_cron_scoped_and_webroot_renewal(self):
        for txt in (SETUP, UPDATE):
            self.assertNotIn(
                "find /var/lib/telegram-bot-api -type f", txt)
            self.assertIn("documents photos videos", txt)
            self.assertIn("renewal-hooks/deploy", txt)
            self.assertIn("systemctl reload nginx", txt)
        self.assertIn("--webroot", SETUP)
        self.assertNotIn("certonly --standalone", SETUP)
        self.assertIn("certbot reconfigure", UPDATE)
        self.assertIn("acme-challenge", UPDATE)

    def _gw_spool(self):
        d = os.path.join(self.tmp, "spool")
        os.makedirs(os.path.join(d, "uploads"), exist_ok=True)
        gw.SPOOL_DIR = d
        return d

    def test_gateway_expired_upload_and_orphan_deleted(self):
        d = self._gw_spool(); now = time.time()
        meta = {"upload_id": "u1", "state": "cancelled",
                "created_at": now - 1000, "expires_at": now - 1,
                "total": 3}
        gw._upload_write_meta(meta)
        dp, mp = gw._upload_paths("u1")
        open(dp, "wb").write(b"abc")
        orphan = os.path.join(d, "crash.bin")
        open(orphan, "wb").write(b"x" * 10)
        os.utime(orphan, (now - 1000, now - 1000))
        gw._spool_prune(now=now)
        self.assertFalse(os.path.exists(dp))
        self.assertFalse(os.path.exists(mp))
        self.assertFalse(os.path.exists(orphan))

    def test_gateway_cap_counts_uploads_and_orphans(self):
        d = self._gw_spool(); now = time.time()
        with mock.patch.object(gw, "SPOOL_CAP_BYTES", 100), \
             mock.patch.object(gw, "_spool_warn_owner"):
            meta = {"upload_id": "u2", "state": "sent",
                    "created_at": now - 500,
                    "expires_at": now + 500, "total": 80}
            gw._upload_write_meta(meta)
            dp, mp = gw._upload_paths("u2")
            open(dp, "wb").write(b"x" * 80)
            orphan = os.path.join(d, "old.bin")
            open(orphan, "wb").write(b"y" * 80)
            os.utime(orphan, (now - 500, now - 500))
            total = gw._spool_prune(now=now)
            self.assertLessEqual(total, 100)
            # oldest (orphan, mtime-500 < upload created-500 tie or
            # upload) pruned; at most one of the two remains
            self.assertTrue(os.path.exists(dp)
                            != os.path.exists(orphan))

    def test_gateway_active_send_never_pruned(self):
        d = self._gw_spool(); now = time.time()
        meta = {"upload_id": "u3", "state": "complete",
                "created_at": now - 1000, "expires_at": now - 1,
                "total": 3}
        gw._upload_write_meta(meta)
        dp, _mp = gw._upload_paths("u3")
        open(dp, "wb").write(b"abc")
        gw._progress_set("upload:u3", phase="sending")
        try:
            gw._spool_prune(now=now)
            self.assertTrue(os.path.exists(dp))
        finally:
            gw._PROGRESS.pop("upload:u3", None)

    def test_local_orphan_cap_and_grace(self):
        self._file_state()
        root = os.path.join(self.tmp, "downloads")
        os.makedirs(root, exist_ok=True)
        old = os.path.join(root, "orphan.bin")
        open(old, "wb").write(b"x" * 10)
        past = time.time() - 7200
        os.utime(old, (past, past))
        tg._spool_tick()
        self.assertFalse(os.path.exists(old))
