"""Shared black-box harness for the contract suite.

Language-neutral by construction: tests drive the real CLI as a
subprocess, seed/read durable state as JSON files, and observe the fake
Bot API call log. No product module is imported. The only
implementation-specific seam is fixtures/fake_transport.py (installed as
sitecustomize for the Python CLI); CONTRACT_CLI_CMD can point the suite
at another build of the CLI (same argv/JSON/exit contract) without
changing fixtures.

Safety: every run uses an isolated TELEGRAM_SKILL_HOME + global lock dir
in a temp directory and the fake transport, so a contract run can never
poll a live bot (the CLI's own isolated-state guard also refuses).
"""
import copy
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
SKILL = os.path.join(ROOT, "connectors", "telegram")
FIXTURES = os.path.join(HERE, "fixtures")
VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")


def fixture(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as fh:
        return json.load(fh)


def cli_cmd():
    override = os.environ.get("CONTRACT_CLI_CMD")
    if override:
        return shlex.split(override)
    # tg.py is the documented hot-path entry point; without -S it still
    # loads the sitecustomize fake transport. The source entry point
    # (telegram.py) is compared against it in test_contract_cli.
    return [sys.executable, os.path.join(SKILL, "bin", "tg.py")]


def assert_subset(case, actual, subset, path="$"):
    """Every key/value in subset must be present in actual (dicts recurse,
    lists/scalars compare exactly)."""
    if isinstance(subset, dict):
        case.assertIsInstance(actual, dict, f"{path}: {actual!r}")
        for key, want in subset.items():
            case.assertIn(key, actual, f"{path}.{key} missing in {actual!r}")
            assert_subset(case, actual[key], want, f"{path}.{key}")
    else:
        case.assertEqual(actual, subset, path)


class ContractBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="contract-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "state")
        self.ws = os.path.join(self.tmp, "ws")
        os.makedirs(self.home)
        os.makedirs(self.ws)
        stub = os.path.join(self.tmp, "stub")
        os.makedirs(stub)
        shutil.copy(os.path.join(FIXTURES, "fake_transport.py"),
                    os.path.join(stub, "sitecustomize.py"))
        # Existing credential-helper fake (tests/dynamic_credentials.py).
        shutil.copy(os.path.join(ROOT, "tests", "dynamic_credentials.py"),
                    os.path.join(stub, "dynamic_credentials.py"))
        self.scenario_path = os.path.join(self.tmp, "scenario.json")
        self.log_path = os.path.join(self.tmp, "fake-calls.jsonl")
        self.set_scenario({})
        env = dict(os.environ)
        env.update({
            "TELEGRAM_SKILL_HOME": self.home,
            "TELEGRAM_SKILL_FILES_ROOT": self.ws,
            "MUSE_TELEGRAM_GLOBAL_LOCK_DIR": os.path.join(self.tmp, "locks"),
            "CONTRACT_FAKE_SCENARIO": self.scenario_path,
            "CONTRACT_FAKE_LOG": self.log_path,
            "PYTHONPATH": stub,
        })
        env.pop("MUSE_WATCHMAN_LOCK_TOKEN", None)
        env.pop("MUSE_WATCHMAN_LOCK_FDS", None)
        env.pop("MUSE_TELEGRAM_FAKE_TRANSPORT", None)
        self.env = env

    # -- state ---------------------------------------------------------
    def write_state(self, state, bot="main"):
        d = self.home if bot == "main" else os.path.join(
            self.home, "bots", bot)
        os.makedirs(d, exist_ok=True)
        if isinstance(state, str):
            with open(os.path.join(d, "state.json"), "w",
                      encoding="utf-8") as fh:
                fh.write(state)
        elif state is not None:
            with open(os.path.join(d, "state.json"), "w",
                      encoding="utf-8") as fh:
                json.dump(state, fh, ensure_ascii=False)
        return d

    def write_backup(self, backup):
        with open(os.path.join(self.home, "state.json.bak"), "w",
                  encoding="utf-8") as fh:
            json.dump(backup, fh, ensure_ascii=False)

    def read_state(self, bot="main"):
        d = self.home if bot == "main" else os.path.join(
            self.home, "bots", bot)
        with open(os.path.join(d, "state.json"), encoding="utf-8") as fh:
            return json.load(fh)

    # -- fake Bot API ----------------------------------------------------
    def set_scenario(self, scenario):
        with open(self.scenario_path, "w", encoding="utf-8") as fh:
            json.dump(scenario, fh, ensure_ascii=False)
        if os.path.exists(self.log_path):
            os.unlink(self.log_path)

    def fake_calls(self):
        if not os.path.exists(self.log_path):
            return []
        with open(self.log_path, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def fake_methods(self):
        return [c["method"] for c in self.fake_calls()]

    def wait_fake_method(self, method, timeout=3.0):
        """Forked typing children can land just after the CLI exits."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            calls = [c for c in self.fake_calls() if c["method"] == method]
            if calls:
                return calls
            time.sleep(0.05)
        return []

    # -- CLI -------------------------------------------------------------
    def run_cli(self, *argv, timeout=30, cmd=None, env=None):
        proc = subprocess.run(
            (cmd or cli_cmd()) + [str(a) for a in argv],
            capture_output=True, text=True, timeout=timeout,
            env=env or self.env, cwd=self.tmp)
        return proc.returncode, _json_or_none(proc.stdout), \
            _json_or_none(proc.stderr), proc

    def assert_case(self, case):
        code, out, err, proc = self.run_cli(*case["argv"])
        self.assertEqual(code, case["exit"],
                         f"{case['name']}: stdout={proc.stdout!r} "
                         f"stderr={proc.stderr!r}")
        if "stdout_subset" in case:
            self.assertIsNotNone(out, f"{case['name']}: stdout not JSON")
            assert_subset(self, out, case["stdout_subset"])
        if "stderr_subset" in case:
            self.assertIsNotNone(err, f"{case['name']}: stderr not JSON")
            assert_subset(self, err, case["stderr_subset"])
        if case.get("stderr_json") is False:
            self.assertIsNone(err, f"{case['name']}: stderr was JSON")
        for key in case.get("stdout_keys", []):
            self.assertIn(key, out, f"{case['name']}: missing {key}")
        methods = self.fake_methods()
        for method in case.get("fake_calls", []):
            self.assertIn(method, methods, case["name"])
        for method in case.get("fake_calls_absent", []):
            self.assertNotIn(method, methods, case["name"])
        return code, out, err, proc


def _json_or_none(text):
    text = (text or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


def paired_state(fixture_dict):
    return copy.deepcopy(fixture_dict["paired_state"])
