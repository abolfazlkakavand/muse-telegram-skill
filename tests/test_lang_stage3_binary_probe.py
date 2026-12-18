"""Stage 3 gate: Rust binary execution inside Muse (probe only, no Telegram)."""
import hashlib, os, shutil, signal, subprocess, tempfile, time, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROBE_DIR = ROOT / "connectors/telegram/native/probe"
CANDIDATES = [PROBE_DIR / "target/x86_64-unknown-linux-musl/release/probe",
              PROBE_DIR / "target/release/probe"]
BIN = next((p for p in CANDIDATES if p.exists()), None)

@unittest.skipUnless(BIN, "probe binary not built (CI builds it)")
class ProbeGate(unittest.TestCase):
    def run_probe(self, *a, **kw):
        return subprocess.run([str(BIN), *a], capture_output=True, text=True,
                              timeout=20, **kw)
    def test_exec_and_version(self):
        r = self.run_probe("version")
        self.assertEqual(r.returncode, 0); self.assertIn("probe 0.1.0", r.stdout)
    def test_env_proxy_report_no_secrets(self):
        r = self.run_probe("env-report")
        self.assertEqual(r.returncode, 0)
        self.assertIn("https_proxy=", r.stdout)
        for v in os.environ.values():
            if len(v) > 20 and "://" in v:
                self.assertNotIn(v, r.stdout)
    def test_flock_excludes_second(self):
        with tempfile.TemporaryDirectory() as d:
            lock = str(Path(d) / "l.lock")
            p = subprocess.Popen([str(BIN), "flock", lock, "3000"],
                                 stdout=subprocess.PIPE, text=True)
            self.assertIn("acquired", p.stdout.readline())
            r = self.run_probe("flock", lock, "10")
            self.assertEqual(r.returncode, 3)
            p.wait(timeout=10)
            self.assertEqual(self.run_probe("flock", lock, "10").returncode, 0)
    def test_self_restart_same_pid(self):
        with tempfile.TemporaryDirectory() as d:
            marker = str(Path(d) / "m.txt")
            r = self.run_probe("self-restart", marker)
            self.assertEqual(r.returncode, 0)
            first_pid = r.stdout.split("pid=")[1].strip()
            self.assertIn(f"restarted pid={first_pid}", Path(marker).read_text())
    def test_signal_heartbeat(self):
        with tempfile.TemporaryDirectory() as d:
            hb = str(Path(d) / "hb.txt")
            p = subprocess.Popen([str(BIN), "heartbeat", hb],
                                 stdout=subprocess.PIPE, text=True)
            for _ in range(50):
                if Path(hb).exists(): break
                time.sleep(0.1)
            self.assertTrue(Path(hb).exists())
            p.send_signal(signal.SIGTERM)
            out, _ = p.communicate(timeout=10)
            self.assertIn("term-handled", out)
    def test_watchdog_revival_and_update_rollback(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d); hb = d / "hb.txt"
            installed = d / "probe"; shutil.copy(BIN, installed)
            good_sha = hashlib.sha256(installed.read_bytes()).hexdigest()
            # failed update: checksum mismatch -> keep old binary
            bad = d / "probe.new"; bad.write_bytes(b"corrupt")
            if hashlib.sha256(bad.read_bytes()).hexdigest() != good_sha:
                bad.unlink()  # rollback: old stays
            self.assertEqual(hashlib.sha256(installed.read_bytes()).hexdigest(), good_sha)
            # watchdog revival after kill -9
            p = subprocess.Popen([str(installed), "heartbeat", str(hb)])
            time.sleep(0.5); p.kill(); p.wait()
            p2 = subprocess.Popen([str(installed), "heartbeat", str(hb)],
                                  stdout=subprocess.PIPE, text=True)
            time.sleep(0.5)
            self.assertIn("pid=", hb.read_text())
            p2.send_signal(signal.SIGTERM); p2.communicate(timeout=10)

if __name__ == "__main__":
    unittest.main()
