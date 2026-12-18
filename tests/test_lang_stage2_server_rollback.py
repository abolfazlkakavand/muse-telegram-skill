"""Language-exec stage 2: server rollback + single relay install.

Everything runs in a sandbox: MUSE_SERVER_ROOT prefixes every
server path and systemctl/curl/certbot/nginx/ss/git/npm are PATH
stubs. No live server, no live bot, no real secret is touched.
The health-check stub fails when the installed gateway/relay
marker file contains BAD, which is how the deliberate-failure
rollback is exercised end to end.
"""
import importlib.util
import os
import re
import signal
import stat
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.join(HERE, "..", "connectors", "telegram")
HOOKS = os.path.join(SKILL, "hooks")


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


STUBS = {
    "systemctl": '#!/bin/sh\necho "systemctl $*" >> "$STUB_LOG"\nexit 0\n',
    "nginx": '#!/bin/sh\necho "nginx $*" >> "$STUB_LOG"\nexit 0\n',
    "certbot": (
        '#!/bin/sh\necho "certbot $*" >> "$STUB_LOG"\n'
        'case "$*" in *certonly*)\n'
        '  d="$MUSE_SERVER_ROOT/etc/letsencrypt/live/$STUB_DOMAIN"\n'
        '  mkdir -p "$d"; echo CERT > "$d/fullchain.pem";'
        ' echo KEY > "$d/privkey.pem";;\n'
        'esac\nexit "${STUB_CERTBOT_EXIT:-0}"\n'),
    "ss": '#!/bin/sh\nexit 0\n',
    "getent": '#!/bin/sh\necho "203.0.113.7 STREAM $2"\nexit 0\n',
    "npm": '#!/bin/sh\necho "npm $*" >> "$STUB_LOG"\nexit 0\n',
    "git": (
        '#!/bin/sh\necho "git $*" >> "$STUB_LOG"\n'
        'case "$*" in *"rev-parse HEAD"*) echo deadbeefcafe;; esac\n'
        'exit 0\n'),
    "google-chrome": '#!/bin/sh\necho "Google Chrome 999.0"\nexit 0\n',
    # Health: fail while any installed marker contains BAD; the
    # public-IP probe (ifconfig.me) answers the stub DNS address.
    "curl": (
        '#!/bin/sh\necho "curl $*" >> "$STUB_LOG"\n'
        'case "$*" in *ifconfig.me*) echo 203.0.113.7; exit 0;; esac\n'
        'for f in "$MUSE_SERVER_ROOT/usr/local/bin/file-gateway.py"'
        ' "$STUB_RELAY_MARKER"; do\n'
        '  if [ -n "$f" ] && [ -f "$f" ] && grep -q BAD "$f"; then'
        ' exit 7; fi\ndone\n'
        'case "$*" in *2054*) echo \'{"ok": true}\';;'
        ' *) echo \'{"ok":true}\';; esac\nexit 0\n'),
}


class Sandbox(unittest.TestCase):
    def setUp(self):
        # telegram.py's watchman sets SIGCHLD to SIG_IGN; an earlier
        # in-process test may have triggered it, which makes every
        # subprocess returncode read 0. Restore the default so the
        # scripts' real exit codes are observable.
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        self.tmp = tempfile.mkdtemp(prefix="stage2-")
        self.root = os.path.join(self.tmp, "root")
        self.stub_bin = os.path.join(self.tmp, "bin")
        os.makedirs(self.stub_bin)
        for name, body in STUBS.items():
            p = os.path.join(self.stub_bin, name)
            with open(p, "w") as fh:
                fh.write(body)
            os.chmod(p, 0o755)
        self.log = os.path.join(self.tmp, "stub.log")
        self.marker = os.path.join(self.tmp, "relay-marker")
        self.env = dict(
            os.environ,
            PATH=self.stub_bin + os.pathsep + os.environ["PATH"],
            MUSE_SERVER_ROOT=self.root,
            STUB_LOG=self.log,
            STUB_DOMAIN="browser.example.com",
            STUB_RELAY_MARKER=self.marker,
            HEALTH_RETRIES="2", HEALTH_DELAY="0",
            MUSE_SKIP_PACKAGES="1", MUSE_SKIP_NPM="1",
        )

    def write_root(self, path, content, mode=None):
        full = self.root + path
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w") as fh:
            fh.write(content)
        if mode is not None:
            os.chmod(full, mode)
        return full

    def read_root(self, path):
        with open(self.root + path) as fh:
            return fh.read()

    def run_script(self, name, args=(), env=None, stdin=""):
        e = dict(self.env)
        if env:
            e.update(env)
        return subprocess.run(
            ["bash", os.path.join(HOOKS, name), *args],
            env=e, input=stdin, capture_output=True, text=True,
            timeout=60)

    def stub_log(self):
        if not os.path.exists(self.log):
            return ""
        with open(self.log) as fh:
            return fh.read()


class TestVersionSingleSource(unittest.TestCase):
    def test_version_file_matches_every_language(self):
        with open(os.path.join(SKILL, "VERSION")) as fh:
            version = fh.read().strip()
        self.assertRegex(version, r"^\d+\.\d+\.\d+")
        tg = _load("tg_stage2", os.path.join(SKILL, "bin", "telegram.py"))
        gw = _load("gw_stage2", os.path.join(SKILL, "bin", "file-gateway.py"))
        self.assertEqual(tg.VERSION, version)
        self.assertEqual(gw.GATEWAY_VERSION, version)
        with open(os.path.join(SKILL, "server-relay", "src", "lib", "config.ts")) as fh:
            relay = fh.read()
        m = re.search(r'RELAY_VERSION = "([^"]+)"', relay)
        self.assertEqual(m.group(1), version)
        # Runtime really reads the VERSION file, not only the literal.
        for src in ("bin/telegram.py", "bin/file-gateway.py",
                    "server-relay/src/lib/config.ts"):
            with open(os.path.join(SKILL, src)) as fh:
                self.assertIn('"VERSION"', fh.read(), src)
        with open(os.path.join(SKILL, "SKILL.md")) as fh:
            self.assertIn("v" + version, fh.read())


class TestFileBotUpdate(Sandbox):
    def seed(self, gateway="OLD GATEWAY\n"):
        self.write_root("/etc/letsencrypt/live/file.example.com/fullchain.pem",
                        "CERT\n")
        self.write_root("/usr/local/bin/file-gateway.py", gateway, 0o755)
        self.write_root("/etc/muse-file-bot/env",
                        "GATEWAY_SECRET=fake-secret\n", 0o600)
        self.write_root("/var/lib/telegram-bot-api/state.db", "STATE\n")

    def test_update_success_backs_up_and_preserves_secret_state(self):
        self.seed()
        r = self.run_script("file-bot-server-update.sh",
                            env={"DOMAIN": "file.example.com",
                                 "CERTBOT_DRY_RUN": "1"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("GATEWAY_VERSION", self.read_root(
            "/usr/local/bin/file-gateway.py"))
        # Secret + state untouched, byte for byte.
        self.assertEqual(self.read_root("/etc/muse-file-bot/env"),
                         "GATEWAY_SECRET=fake-secret\n")
        self.assertEqual(self.read_root("/var/lib/telegram-bot-api/state.db"),
                         "STATE\n")
        # Backup holds the previous gateway; latest pointer exists.
        latest = os.path.join(self.root, "var/backups/muse-file-bot/latest")
        self.assertTrue(os.path.islink(latest))
        with open(os.path.join(latest, "manifest.tsv")) as fh:
            self.assertIn("/usr/local/bin/file-gateway.py", fh.read())
        # Webroot renewal + cert dry-run were exercised.
        log = self.stub_log()
        self.assertIn("certbot reconfigure", log)
        self.assertIn("--webroot", log)
        self.assertIn("certbot renew --dry-run", log)
        self.assertIn("systemctl restart muse-file-gateway", log)

    def test_deliberate_health_failure_rolls_back(self):
        self.seed()
        bad = os.path.join(self.tmp, "bad-gateway.py")
        with open(bad, "w") as fh:
            fh.write("# BAD new gateway\n")
        r = self.run_script("file-bot-server-update.sh",
                            env={"DOMAIN": "file.example.com",
                                 "GATEWAY_SRC": bad})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("rolling back", r.stderr)
        # Previous gateway restored exactly; service restarted again.
        self.assertEqual(self.read_root("/usr/local/bin/file-gateway.py"),
                         "OLD GATEWAY\n")
        self.assertGreaterEqual(
            self.stub_log().count("systemctl restart muse-file-gateway"), 2)
        self.assertEqual(self.read_root("/etc/muse-file-bot/env"),
                         "GATEWAY_SECRET=fake-secret\n")

    def test_dry_run_writes_nothing(self):
        self.seed()
        r = self.run_script("file-bot-server-update.sh",
                            env={"DOMAIN": "file.example.com",
                                 "DRY_RUN": "1"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("DRY-RUN", r.stdout)
        self.assertEqual(self.read_root("/usr/local/bin/file-gateway.py"),
                         "OLD GATEWAY\n")
        self.assertFalse(os.path.exists(
            os.path.join(self.root, "var/backups")))

    def test_manual_rollback(self):
        self.seed()
        r = self.run_script("file-bot-server-update.sh",
                            env={"DOMAIN": "file.example.com"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        r = self.run_script("file-bot-server-update.sh", ["--rollback"],
                            env={"DOMAIN": "file.example.com"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.read_root("/usr/local/bin/file-gateway.py"),
                         "OLD GATEWAY\n")


class TestRelaySetup(Sandbox):
    ENV = {"DOMAIN": "browser.example.com", "PORT": "2053",
           "RELAY_USER": "tester"}

    def test_fresh_install_one_command(self):
        r = self.run_script("browser-relay-setup.sh", env=self.ENV,
                            stdin="fake-relay-secret\n")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        env_file = self.read_root("/etc/muse-browser-relay.env")
        self.assertIn("RELAY_SECRET=fake-relay-secret", env_file)
        mode = stat.S_IMODE(os.stat(
            self.root + "/etc/muse-browser-relay.env").st_mode)
        self.assertEqual(mode, 0o600)
        # Typed secret is never printed back.
        self.assertNotIn("fake-relay-secret", r.stdout)
        unit = self.read_root("/etc/systemd/system/muse-browser-relay.service")
        self.assertIn("RELAY_PORT=2053", unit)
        self.assertIn("EnvironmentFile=/etc/muse-browser-relay.env", unit)
        self.assertIn("RELAY_TLS_CERT=/etc/ssl/browser-relay/fullchain.pem",
                      unit)
        # Cert parity: webroot issuance + deploy hook refresh/restart.
        log = self.stub_log()
        self.assertIn("certbot certonly --webroot", log)
        self.assertNotIn("standalone", log)
        hook = self.read_root(
            "/etc/letsencrypt/renewal-hooks/deploy/browser-relay.sh")
        self.assertIn("systemctl restart muse-browser-relay", hook)
        self.assertIn("/etc/ssl/browser-relay", hook)
        self.assertEqual(self.read_root("/etc/ssl/browser-relay/fullchain.pem"),
                         "CERT\n")
        key_mode = stat.S_IMODE(os.stat(
            self.root + "/etc/ssl/browser-relay/privkey.pem").st_mode)
        self.assertEqual(key_mode, 0o600)
        self.assertIn("systemctl restart muse-browser-relay", log)

    def test_rerun_preserves_existing_secret_and_other_keys(self):
        self.write_root("/etc/muse-browser-relay.env",
                        "RELAY_SECRET=keep-me\n"
                        "TELEGRAM_INITDATA_SECRET_HEX=abc123\n", 0o600)
        self.write_root(
            "/etc/letsencrypt/live/browser.example.com/fullchain.pem", "C\n")
        self.write_root(
            "/etc/letsencrypt/live/browser.example.com/privkey.pem", "K\n")
        r = self.run_script("browser-relay-setup.sh", env=self.ENV, stdin="")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        env_file = self.read_root("/etc/muse-browser-relay.env")
        self.assertIn("RELAY_SECRET=keep-me", env_file)
        self.assertIn("TELEGRAM_INITDATA_SECRET_HEX=abc123", env_file)
        # Existing cert renewal moved to webroot, not re-issued.
        self.assertIn("certbot reconfigure", self.stub_log())

    def test_health_failure_rolls_back_previous_install(self):
        self.write_root("/etc/systemd/system/muse-browser-relay.service",
                        "OLD UNIT\n")
        self.write_root("/etc/muse-browser-relay.env",
                        "RELAY_SECRET=keep-me\n", 0o600)
        self.write_root(
            "/etc/letsencrypt/live/browser.example.com/fullchain.pem", "C\n")
        self.write_root(
            "/etc/letsencrypt/live/browser.example.com/privkey.pem", "K\n")
        with open(self.marker, "w") as fh:
            fh.write("BAD\n")
        r = self.run_script("browser-relay-setup.sh", env=self.ENV, stdin="")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("rolling back", r.stderr)
        self.assertEqual(
            self.read_root("/etc/systemd/system/muse-browser-relay.service"),
            "OLD UNIT\n")
        self.assertEqual(self.read_root("/etc/muse-browser-relay.env"),
                         "RELAY_SECRET=keep-me\n")

    def test_precheck_rejects_bad_port_before_changes(self):
        r = self.run_script("browser-relay-setup.sh",
                            env=dict(self.ENV, PORT="9222"), stdin="")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.root, "etc")))

    def test_dry_run_writes_nothing(self):
        r = self.run_script("browser-relay-setup.sh",
                            env=dict(self.ENV, DRY_RUN="1"), stdin="")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("DRY-RUN", r.stdout)
        self.assertFalse(os.path.exists(
            os.path.join(self.root, "etc/muse-browser-relay.env")))


class TestRelayUpdate(Sandbox):
    def seed(self):
        self.write_root("/etc/systemd/system/muse-browser-relay.service",
                        "Environment=RELAY_PORT=2053\n")
        self.write_root("/etc/muse-browser-relay.env",
                        "RELAY_SECRET=keep-me\n", 0o600)

    def test_update_success(self):
        self.seed()
        r = self.run_script("browser-relay-update.sh",
                            env={"CERTBOT_DRY_RUN": "0"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        log = self.stub_log()
        self.assertIn("pull --ff-only", log)
        self.assertIn("systemctl restart muse-browser-relay", log)
        self.assertEqual(self.read_root("/etc/muse-browser-relay.env"),
                         "RELAY_SECRET=keep-me\n")
        latest = os.path.join(
            self.root, "var/backups/muse-browser-relay-update/latest")
        with open(os.path.join(latest, "git-head")) as fh:
            self.assertEqual(fh.read().strip(), "deadbeefcafe")

    def test_deliberate_health_failure_rolls_back_code_and_files(self):
        self.seed()
        with open(self.marker, "w") as fh:
            fh.write("BAD\n")
        r = self.run_script("browser-relay-update.sh")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("rolling back", r.stderr)
        log = self.stub_log()
        # Previous commit checked back out, relay restarted again.
        self.assertIn("checkout --detach deadbeefcafe", log)
        self.assertGreaterEqual(
            log.count("systemctl restart muse-browser-relay"), 2)
        self.assertEqual(self.read_root("/etc/muse-browser-relay.env"),
                         "RELAY_SECRET=keep-me\n")


if __name__ == "__main__":
    unittest.main()
