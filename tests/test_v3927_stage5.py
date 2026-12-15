import importlib.util, os, unittest
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, rel))
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod
tg = load("tg27", "connectors/telegram/bin/telegram.py")
gw = load("gw27", "connectors/telegram/bin/file-gateway.py")
class Stage5(unittest.TestCase):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.47")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.47")
    def test_egress_script_safe_defaults(self):
        with open(os.path.join(ROOT, "connectors/telegram/hooks/browser-egress-firewall.sh"), encoding="utf-8") as fh:
            s = fh.read()
        self.assertIn("dry run", s)
        self.assertIn("refusing: CHROME_USER", s)
        self.assertIn("169.254.0.0/16", s)
        self.assertIn("EGRESS_FIREWALL_ACTIVE=1", s)
    def test_doctor_warns_panel_and_egress(self):
        with open(os.path.join(ROOT, "connectors/telegram/bin/telegram.py"), encoding="utf-8") as fh:
            s = fh.read()
        self.assertIn("panel_initdata_configured", s)
        self.assertIn("egress_firewall_configured", s)
        self.assertIn("/panel is closed (fail-closed)", s)
if __name__ == "__main__":
    unittest.main()
