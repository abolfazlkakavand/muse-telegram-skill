import importlib.util, json, os, sys, tempfile, unittest
from unittest import mock

ROOT = os.path.join(os.path.dirname(__file__), "..", "connectors", "telegram")
spec = importlib.util.spec_from_file_location(
    "telegram", os.path.join(ROOT, "bin", "telegram.py"))
tg = importlib.util.module_from_spec(spec); spec.loader.exec_module(tg)


class FileBot(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        os.environ["TELEGRAM_SKILL_HOME"] = os.path.join(self.tmp, "state")
        os.environ["TELEGRAM_SKILL_FILES_ROOT"] = self.tmp
        tg.BOT_NAME = "main"

    def _file_state(self, paired=True, gateway=True):
        d = os.path.join(self.tmp, "state", "bots", "file")
        os.makedirs(d, exist_ok=True)
        st = {"allowed_chats": [42] if paired else [],
              "config": {"file_gateway_url": "https://abolmsrp.cv:2053",
                         "file_gateway_secret": "s" * 32} if gateway else {}}
        with open(os.path.join(d, "state.json"), "w") as fh:
            json.dump(st, fh)

    def _big(self, name="big.bin", size=51 * 1024 * 1024):
        p = os.path.join(self.tmp, name)
        with open(p, "wb") as fh:
            fh.seek(size - 1); fh.write(b"x")
        return p

    def _args(self, path, **kw):
        a = mock.Mock(chat_id="42", file=path, url=None, caption=None,
                      button=None, button_row=None, reply_to=None,
                      thread_id=None, silent=False, operation_id=None,
                      ack_ids=None, ack_upto=None, confirm=True,
                      delete_after_send=False, owner_approval=None)
        for k, v in kw.items(): setattr(a, k, v)
        return a

    def test_state_dir_separation(self):
        tg.BOT_NAME = "file"
        self.assertTrue(tg.state_dir().endswith(os.path.join("bots", "file")))
        tg.BOT_NAME = "main"
        self.assertFalse(tg.state_dir().endswith("file"))

    def test_large_without_gateway_persian_error(self):
        with mock.patch.object(tg, "require_allowed", return_value=42):
            with self.assertRaises(tg.CliError) as cm:
                tg.cmd_send_document(self._args(self._big()))
        self.assertIn("ربات فایل", str(cm.exception))

    def test_large_routes_via_gateway_and_retains_spool_10min(self):
        self._file_state()
        spool = os.path.join(self.tmp, "browser-downloads")
        os.makedirs(spool)
        p = os.path.join(spool, "big-test.bin")
        with open(p, "wb") as fh:
            fh.seek(51*1024*1024-1); fh.write(b"x")
        with mock.patch.object(tg, "require_allowed", return_value=42), \
             mock.patch.object(tg, "_gateway_send_file",
                               return_value={"message_id": 7}) as send, \
             mock.patch.object(tg, "out") as out:
            tg.cmd_send_document(self._args(p, delete_after_send=True))
        self.assertTrue(send.called)
        # Owner rule v3.9.5: sent spool stays 10 minutes for a
        # re-request, then the watchman deletes it (verified gone).
        self.assertTrue(os.path.exists(p))
        self.assertIsNotNone(
            out.call_args[0][0]["spool_retained_until"])
        tg._spool_tick(now=out.call_args[0][0]["spool_retained_until"] + 1)
        self.assertFalse(os.path.exists(p))
        self.assertEqual(out.call_args[0][0]["via_bot"], "file")

    def test_large_unpaired_file_bot_error(self):
        self._file_state(paired=False)
        with mock.patch.object(tg, "require_allowed", return_value=42):
            with self.assertRaises(tg.CliError) as cm:
                tg.cmd_send_document(self._args(self._big()))
        self.assertIn("جفت", str(cm.exception))

    def test_gateway_config_secret_not_in_public(self):
        self._file_state()
        url, secret, credential = tg._file_gateway_config()
        self.assertEqual(url, "https://abolmsrp.cv:2053")
        self.assertIsNone(credential)
        pub = tg._public_config({"config": {
            "file_gateway_url": url, "file_gateway_secret": secret}})
        self.assertIs(pub["file_gateway_secret"], True)

    def test_gateway_credential_config_and_surrogate_auth(self):
        # Vault credential mode: only the name is stored, no raw secret,
        # and requests carry a surrogate via the credential helper.
        d = os.path.join(self.tmp, "state", "bots", "file")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "state.json"), "w") as fh:
            json.dump({"allowed_chats": [42], "config": {
                "file_gateway_url": "https://file.example.com:2096",
                "file_gateway_secret": None,
                "file_gateway_credential": "custom.file-gateway"}}, fh)
        url, secret, credential = tg._file_gateway_config()
        self.assertEqual(url, "https://file.example.com:2096")
        self.assertIsNone(secret)
        self.assertEqual(credential, "custom.file-gateway")
        req = tg.urllib.request.Request(url + "/api/getMe", method="POST")
        fake = mock.Mock()
        def add_surrogate(r, name, allowed_hosts):
            r.add_header("Authorization", "Bearer hsurr:test")
        fake.add_surrogate_to_request.side_effect = add_surrogate
        with mock.patch.object(tg, "helper", return_value=fake):
            tg._gateway_auth(req, url, secret, credential)
        fake.add_surrogate_to_request.assert_called_once_with(
            req, "custom.file-gateway", allowed_hosts=["file.example.com"])
        self.assertEqual(req.get_header("Authorization"), "Bearer hsurr:test")

    def test_file_bot_setup_credential_stores_no_secret(self):
        tg.BOT_NAME = "file"
        a = mock.Mock(action="setup",
                      endpoint="https://file.example.com:2096",
                      credential="custom.file-gateway")
        with mock.patch.object(tg, "out") as out:
            tg.cmd_file_bot(a)
        self.assertEqual(out.call_args[0][0]["credential"],
                         "custom.file-gateway")
        self.assertFalse(out.call_args[0][0]["secret_stored"])
        url, secret, credential = tg._file_gateway_config()
        self.assertIsNone(secret)
        self.assertEqual(credential, "custom.file-gateway")

    def test_manifest_includes_file_bot(self):
        with open(os.path.join(ROOT, "SKILL.md")) as fh:
            manifest = tg._skill_manifest(fh.read())
        for name in ("references/file-bot.md", "bin/file-gateway.py",
                     "hooks/file-bot-setup.sh"):
            self.assertIn(name, manifest)
            self.assertTrue(os.path.isfile(os.path.join(ROOT, name)))

    def test_setup_script_port_and_precheck(self):
        with open(os.path.join(ROOT, "hooks", "file-bot-setup.sh")) as fh:
            sh = fh.read()
        self.assertIn('PORT="${PORT:-2053}"', sh)
        self.assertIn("listen $PORT ssl;", sh)
        self.assertIn('ufw allow "$PORT"/tcp', sh)
        self.assertIn("https://$DOMAIN:$PORT/health", sh)
        # Certificate (hard fail) comes before installing the server.
        self.assertLess(sh.index("certbot certonly"),
                        sh.index("Downloading prebuilt"))
        # Prebuilt download is checksum-verified; source build is fallback.
        self.assertIn("releases/download/v3.9.60/telegram-bot-api-ubuntu24.04-x86_64.tar.gz", sh)
        self.assertIn("sha256sum -c", sh)
        self.assertIn("No prebuilt for this OS/arch", sh)
        # Hidden-input note for api_hash/token/gateway secret.
        self.assertIn("typed HIDDEN", sh)
        # Existing cert: port 80 (x-ui/xray) need not be freed.
        self.assertIn('[ -f "$CERT_FILE" ] || PORTS_TO_CHECK="80', sh)
        self.assertNotIn("--register-unsafely-without-email || true", sh)
        # Prechecks run before secret prompts.
        self.assertLess(sh.index("Precheck:"), sh.index('read -rp "api_id'))

    def test_gateway_allowlist_covers_every_api_method(self):
        # Regression (v3.9.4): deleteMyCommands/editMessageReplyMarkup/
        # leaveChat were missing from the gateway allowlist, so the file
        # bot's menu sync failed (set_commands_failed) on every cycle.
        # The allowlist must cover every method telegram.py can send
        # through api()/_gateway_api/_gateway_send_file, including the
        # dynamic _send_media methods (api(method) with a variable).
        import ast, re
        with open(os.path.join(ROOT, "bin", "telegram.py")) as fh:
            src = fh.read()
        with open(os.path.join(ROOT, "bin", "file-gateway.py")) as fh:
            gw = fh.read()
        allowed = set()
        for node in ast.walk(ast.parse(gw)):
            if isinstance(node, ast.Assign) and any(
                    isinstance(x, ast.Name) and x.id == "ALLOWED_METHODS"
                    for x in node.targets):
                allowed = {e.value for e in node.value.elts}
        self.assertTrue(allowed)
        used = set(re.findall(r'\bapi\(\s*["\']([A-Za-z]+)["\']', src))
        used |= set(re.findall(r'_send_media\(a,\s*["\']([A-Za-z]+)["\']', src))
        # _send_album's method= is an internal operation name only
        # (e.g. sendVisualReport); it always calls api("sendMediaGroup").
        self.assertIn("sendMediaGroup", used)
        self.assertEqual(used - allowed, set(),
                         f"gateway allowlist misses: {sorted(used - allowed)}")
        for m in ("deleteMyCommands", "editMessageReplyMarkup", "leaveChat"):
            self.assertIn(m, used)
            self.assertIn(m, allowed)


if __name__ == "__main__":
    unittest.main()
