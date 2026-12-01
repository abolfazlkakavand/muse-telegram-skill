"""Phase B review fix: the watchdog hook must hand valid JSON details to
`log` and `wake` when it raises an alert (item 14)."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(HERE, "..", "connectors", "telegram", "hooks",
                    "watchman-watchdog.sh")


class TestHookAlertDetailsAreValidJson(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        runtime = os.path.join(self.tmp, "runtime.sh")
        with open(runtime, "w") as fh:
            fh.write('log(){ echo "LOG|$1|$2"; }\n'
                     'silent(){ echo "SILENT|$1|$2"; exit 0; }\n'
                     'wake(){ echo "WAKE|$1|$2"; exit 0; }\n'
                     'disable_after_run(){ echo "DISABLE"; }\n')
        self.env = dict(os.environ, HOME=self.tmp, HATCH_HOOK_RUNTIME=runtime,
                        WATCHDOG_STATE_DIR=os.path.join(self.tmp, "hook_state"))
        self.env.pop("HATCH_HOOK_DRY_RUN", None)
        with open(HOOK) as fh:
            self.text = fh.read()

    def run_hook(self, skill_dir=None):
        text = self.text if skill_dir is None else \
            self.text.replace("__SKILL_DIR__", skill_dir)
        script = os.path.join(self.tmp, "hook.sh")
        with open(script, "w") as fh:
            fh.write(text)
        r = subprocess.run(["bash", script], env=self.env, capture_output=True,
                           text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return [ln for ln in r.stdout.splitlines()
                if ln.startswith(("LOG|", "WAKE|", "SILENT|"))]

    def details_of(self, lines, kind, reason):
        found = [ln for ln in lines if ln.startswith(f"{kind}|{reason}|")]
        self.assertTrue(found, (kind, reason, lines))
        return json.loads(found[0].split("|", 2)[2])      # must be valid JSON

    def test_not_configured_alert_passes_empty_json_object(self):
        lines = self.run_hook()
        self.assertEqual(self.details_of(lines, "LOG", "hook-not-configured"), {})
        self.assertEqual(self.details_of(lines, "WAKE", "hook-not-configured"), {})

    def test_check_failed_alert_passes_valid_json_with_scrubbed_stderr(self):
        skill = os.path.join(self.tmp, "skill")
        os.makedirs(os.path.join(skill, "bin"))
        with open(os.path.join(skill, "bin", "telegram.py"), "w") as fh:
            fh.write('import sys\n'
                     'print("boom 123456789:AAH0123456789abcdefGHIJKLMNOPQRSTUV",'
                     ' file=sys.stderr)\n'
                     'sys.exit(1)\n')
        lines = self.run_hook(skill)
        for kind in ("LOG", "WAKE"):
            d = self.details_of(lines, kind, "hook-check-failed")
            self.assertEqual(d, {"stderr": "boom [redacted]"})

    def test_check_failed_with_silent_stderr_passes_empty_json_object(self):
        skill = os.path.join(self.tmp, "skill2")
        os.makedirs(os.path.join(skill, "bin"))
        with open(os.path.join(skill, "bin", "telegram.py"), "w") as fh:
            fh.write("import sys\nsys.exit(1)\n")
        lines = self.run_hook(skill)
        self.assertEqual(self.details_of(lines, "WAKE", "hook-check-failed"), {})


if __name__ == "__main__":
    unittest.main()
