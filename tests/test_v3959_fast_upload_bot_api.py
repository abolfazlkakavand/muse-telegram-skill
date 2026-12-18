"""v3.9.60 root fix for slow server->Telegram upload.

Stock TDLib caps in-flight upload at 4 MiB with 64 KiB parts and
4 upload sessions on DC2/DC4 (non-premium), throttling large sends
to ~1.5-3 MB/s on a high-RTT path even on a gigabit server. The
pinned Bot API build raises the window to 32 MiB, uses 512 KiB
upload parts and 8 explicit upload sessions in NetQueryDispatcher (no session_count hack). The server
update script installs it SHA256-pinned with backup + rollback.
"""
import pathlib, unittest
ROOT = pathlib.Path(__file__).resolve().parent.parent
def read(*p): return ROOT.joinpath(*p).read_text()
WF = read(".github", "workflows", "release-asset.yml")
SETUP = read("connectors", "telegram", "hooks", "file-bot-setup.sh")
UPDATE = read("connectors", "telegram", "hooks", "file-bot-server-update.sh")
class T(unittest.TestCase):
    def test_workflow_patch(self):
        self.assertIn("MAX_UPLOAD_RESOURCE_LIMIT = 32 << 20", WF)
        self.assertIn("is_upload_ ? (512 << 10)", WF)
        self.assertIn("upload_session_count = 8", WF)
        self.assertIn("NetQueryDispatcher.cpp", WF)
        self.assertIn("muse-upload dc=", WF)
        self.assertNotIn("optionValueInteger>(2)", WF)
        self.assertIn("5df614c91dab8662cfbb24a501ec89949fdcfebb", WF)
    def test_setup_and_update_pin_same_asset(self):
        self.assertIn("releases/download/v3.9.60/telegram-bot-api", SETUP)
        self.assertIn("releases/download/v3.9.60/telegram-bot-api", UPDATE)
        import re
        sha_setup = re.search(r'PREBUILT_SHA256="([0-9a-f]{64})"', SETUP)
        sha_update = re.search(r'BOT_API_SHA256="([0-9a-f]{64})"', UPDATE)
        self.assertIsNotNone(sha_setup); self.assertIsNotNone(sha_update)
        self.assertEqual(sha_setup.group(1), sha_update.group(1))
    def test_update_rollback(self):
        self.assertIn("telegram-bot-api.bak-", UPDATE)
        self.assertIn("rolling back", UPDATE)
        self.assertIn("systemctl restart telegram-bot-api", UPDATE)
        self.assertIn("sha256sum -c", UPDATE)
    def test_version(self):
        self.assertIn('VERSION = "3.9.60"',
                      read("connectors", "telegram", "bin", "telegram.py"))
        self.assertIn('GATEWAY_VERSION = "3.9.60"',
                      read("connectors", "telegram", "bin", "file-gateway.py"))
if __name__ == "__main__":
    unittest.main()
