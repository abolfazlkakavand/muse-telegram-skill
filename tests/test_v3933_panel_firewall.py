import importlib.util, os, subprocess, unittest
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, rel))
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod
tg = load("tg33", "connectors/telegram/bin/telegram.py")
gw = load("gw33", "connectors/telegram/bin/file-gateway.py")
def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as fh:
        return fh.read()

class PanelFirewall(unittest.TestCase):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.55")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.55")
        self.assertIn('RELAY_VERSION = "3.9.55"',
                      read("connectors/telegram/server-relay/src/lib/config.ts"))

    def test_external_chrome_never_spawns_fallback(self):
        # Stages 11+13: config in src/lib/config.ts, Chrome
        # supervision in src/lib/chrome.ts.
        s = read("connectors/telegram/server-relay/src/lib/config.ts")
        s += read("connectors/telegram/server-relay/src/lib/chrome.ts")
        self.assertIn('CHROME_EXTERNAL === "1"', s)
        self.assertIn("not spawning a fallback", s)
        self.assertIn('chromeMode = "external"', s)

    def test_hardening_script_is_safe_and_reversible(self):
        s = read("connectors/telegram/hooks/browser-relay-hardening.sh")
        # Hidden token entry, HMAC only, token unset, never echoed.
        self.assertIn("read -r -s BOT_TOKEN", s)
        self.assertIn('hmac.new(b"WebAppData"', s)
        self.assertIn("unset BOT_TOKEN", s)
        self.assertNotIn('echo "$BOT_TOKEN"', s)
        self.assertNotIn("printf '%s' \"$BOT_TOKEN\" | tee", s)
        # Dedicated user/service, profile copied not moved, rollback.
        self.assertIn("muse-chrome.service", s)
        self.assertIn("CHROME_EXTERNAL=1", s)
        self.assertIn('cp -a "$OLD_PROFILE/."', s)
        self.assertIn("automatic rollback", s)
        self.assertIn("--rollback", s)
        self.assertIn("--verify", s)
        self.assertIn("EGRESS_FIREWALL_ACTIVE=1", s)
        self.assertIn("TELEGRAM_INITDATA_SECRET_HEX", s)
        # Same headed geometry as the relay launch: zoom/touch unchanged.
        self.assertIn("--window-size=1280,900", s)
        self.assertIn("1366x1024x24", s)
        self.assertIn("--num-raster-threads=2", s)

    def test_firewall_rollback_and_verify(self):
        s = read("connectors/telegram/hooks/browser-egress-firewall.sh")
        self.assertIn("--rollback", s)
        self.assertIn("--verify", s)
        self.assertIn("nft delete table inet muse_browser_egress", s)
        self.assertIn("never flushed", s)

    def test_shell_syntax(self):
        for rel in ("connectors/telegram/hooks/browser-relay-hardening.sh",
                    "connectors/telegram/hooks/browser-egress-firewall.sh"):
            r = subprocess.run(["bash", "-n", os.path.join(ROOT, rel)],
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)

    def test_docs_give_one_step_command(self):
        s = read("connectors/telegram/docs/server-browser-setup.md")
        self.assertIn("browser-relay-hardening.sh", s)
        self.assertIn("hidden", s.lower())
        self.assertIn("--rollback", s)

if __name__ == "__main__":
    unittest.main()
