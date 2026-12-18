import importlib.util, os, subprocess, tempfile, unittest
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "connectors/telegram/hooks/browser-relay-hardening.sh")
def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, rel))
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod
tg = load("tg34", "connectors/telegram/bin/telegram.py")
gw = load("gw34", "connectors/telegram/bin/file-gateway.py")
def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as fh:
        return fh.read()

class HardeningEnvDiscovery(unittest.TestCase):
    def test_version(self):
        self.assertEqual(tg.VERSION, "3.9.55")
        self.assertEqual(gw.GATEWAY_VERSION, "3.9.55")
        self.assertIn('RELAY_VERSION = "3.9.55"',
                      read("connectors/telegram/server-relay/src/lib/config.ts"))

    def discover(self, unit_text, dropins=None, extra_env=None):
        with tempfile.TemporaryDirectory() as td:
            unit = os.path.join(td, "muse-browser-relay.service")
            dropin_dir = os.path.join(td, "dropins")
            os.makedirs(dropin_dir)
            with open(unit, "w", encoding="utf-8") as fh:
                fh.write(unit_text)
            for name, text in (dropins or {}).items():
                with open(os.path.join(dropin_dir, name), "w", encoding="utf-8") as fh:
                    fh.write(text)
            env = dict(os.environ,
                       RELAY_UNIT_FILE=unit,
                       RELAY_DROPIN_DIR_OVERRIDE=dropin_dir,
                       RELAY_DEFAULT_ENV_FILE=os.path.join(td, "created.env"))
            env.pop("RELAY_ENV_FILE", None)
            env.update(extra_env or {})
            r = subprocess.run(["bash", SCRIPT, "--discover-env"],
                               capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            return dict(line.split("=", 1) for line in r.stdout.splitlines())

    def test_owner_layout_no_env_file_creates_via_dropin(self):
        # Regression: the owner's relay unit keeps settings as
        # Environment= and has no /etc/muse-browser-relay.env; the
        # script used to die before even asking for the token.
        out = self.discover(
            "[Service]\nUser=ubuntu\n"
            "Environment=RELAY_SECRET=keepme\nEnvironment=RELAY_PORT=2053\n")
        self.assertEqual(out["env_source"], "create")
        self.assertEqual(out["env_exists"], "no")
        self.assertEqual(out["env_needs_dropin"], "1")
        self.assertTrue(out["env_file"].endswith("created.env"))

    def test_unit_environment_file_discovered(self):
        out = self.discover(
            "[Service]\nEnvironmentFile=-/etc/custom/relay.env\n")
        self.assertEqual(out["env_file"], "/etc/custom/relay.env")
        self.assertEqual(out["env_source"], "unit")
        self.assertEqual(out["env_needs_dropin"], "0")

    def test_dropin_environment_file_wins_last(self):
        out = self.discover(
            "[Service]\nEnvironmentFile=/etc/unit.env\n",
            {"10-x.conf": "[Service]\nEnvironmentFile=/etc/dropin.env\n"})
        self.assertEqual(out["env_file"], "/etc/dropin.env")
        self.assertEqual(out["env_needs_dropin"], "0")

    def test_explicit_env_file_needs_dropin_when_unreferenced(self):
        out = self.discover("[Service]\nUser=ubuntu\n",
                            extra_env={"RELAY_ENV_FILE": "/tmp/explicit.env"})
        self.assertEqual(out["env_file"], "/tmp/explicit.env")
        self.assertEqual(out["env_source"], "explicit")
        self.assertEqual(out["env_needs_dropin"], "1")

    def test_script_creates_and_rolls_back_created_env(self):
        s = read("connectors/telegram/hooks/browser-relay-hardening.sh")
        self.assertNotIn('relay env file not found', s)
        self.assertIn("relay.env.absent", s)
        self.assertIn('rm -f "$ENV_FILE"', s)
        self.assertIn('echo "EnvironmentFile=$ENV_FILE" >> "$RELAY_DROPIN"', s)
        self.assertIn('mkdir -p "$(dirname "$ENV_FILE")"', s)
        self.assertIn('chmod 600 "$ENV_FILE"', s)
        # Existing settings preserved: unit itself never rewritten
        # for env purposes, secret still hidden-input HMAC only.
        self.assertIn("read -r -s BOT_TOKEN", s)
        self.assertIn("unset BOT_TOKEN", s)

    def test_shell_syntax(self):
        r = subprocess.run(["bash", "-n", SCRIPT],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

if __name__ == "__main__":
    unittest.main()
