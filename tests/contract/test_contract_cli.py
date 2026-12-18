"""Contract: hot CLI commands — argv, JSON shape, exit codes."""
import fcntl
import os
import sys
import unittest

try:
    from .harness import (SKILL, VERSION_RE, ContractBase, assert_subset,
                          fixture, paired_state)
except ImportError:  # discover -s tests/contract
    from harness import (SKILL, VERSION_RE, ContractBase, assert_subset,
                         fixture, paired_state)

HOT = fixture("cli_hot.json")
_VOLATILE = {"heartbeat_age_s", "alive_age_s", "last_check_age_s"}


def _stable(obj):
    if isinstance(obj, dict):
        return {k: _stable(v) for k, v in obj.items()
                if k not in _VOLATILE}
    if isinstance(obj, list):
        return [_stable(v) for v in obj]
    return obj


class TestHotCliCases(ContractBase):
    def test_fixture_cases(self):
        for case in HOT["cases"]:
            with self.subTest(case=case["name"]):
                self.write_state(paired_state(HOT))
                self.set_scenario({})
                self.assert_case(case)

    def test_status_version_shape(self):
        self.write_state(paired_state(HOT))
        code, out, _, _ = self.run_cli("status")
        self.assertEqual(code, 0)
        self.assertRegex(out["version"], VERSION_RE)
        self.assertIs(out["watchman"]["running"], False)
        self.assertIn("heartbeat_age_s", out["watchman"])
        self.assertIn("pid", out["watchman"])

    def test_send_ack_ids_flow(self):
        # Delivered inbox entry + send --ack-ids: acked only on success,
        # reported in the send JSON, removed from durable inbox.
        st = paired_state(HOT)
        st["delivered"] = {"10": {
            "msg": {"update_id": 10, "message_id": 10, "chat_id": 111,
                    "chat_type": "private", "text": "hi",
                    "from": {"id": 111}, "from_owner": True},
            "n": 1, "until": 9999999999, "delivered_at": 1700000000}}
        self.write_state(st)
        code, out, _, proc = self.run_cli(
            "send", "--chat-id", "111", "--text", "جواب",
            "--ack-ids", "10", "--confirm")
        self.assertEqual(code, 0, proc.stderr)
        assert_subset(self, out, {"ok": True, "ack": {"acked": 1}})
        self.assertEqual(self.read_state()["delivered"], {})

    def test_send_telegram_failure_exit1_and_no_ack(self):
        st = paired_state(HOT)
        st["delivered"] = {"10": {
            "msg": {"update_id": 10, "message_id": 10, "chat_id": 111,
                    "chat_type": "private", "text": "hi",
                    "from": {"id": 111}, "from_owner": True},
            "n": 1, "until": 9999999999, "delivered_at": 1700000000}}
        self.write_state(st)
        self.set_scenario({"fail": {"sendMessage": [[400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: chat not found"}]]}})
        code, _, err, _ = self.run_cli(
            "send", "--chat-id", "111", "--text", "x",
            "--ack-ids", "10", "--confirm")
        self.assertEqual(code, 1)
        self.assertEqual(err["ok"], False)
        self.assertIn("10", self.read_state()["delivered"])

    def test_watch_both_idle_when_intentionally_down(self):
        # Dual hot hold with the only configured bot stopped: immediate
        # idle JSON, no polling. (Live dual polling cannot run in an
        # isolated harness by design — the guard refuses it.)
        self.write_state(paired_state(HOT))
        with open(os.path.join(self.home, "watchman.stopped"), "w") as fh:
            fh.write("2026-01-01T00:00:00Z")
        code, out, _, proc = self.run_cli("watch-both", timeout=15)
        self.assertEqual(code, 0, proc.stderr)
        assert_subset(self, out,
                      {"ok": True, "event": "idle", "bot": "both"})

    def test_watch_both_already_running(self):
        self.write_state(paired_state(HOT))
        lock_path = os.path.join(self.home, "watch-both.lock")
        with open(lock_path, "a+") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            code, out, _, proc = self.run_cli("watch-both", timeout=15)
        self.assertEqual(code, 0, proc.stderr)
        assert_subset(self, out, {"ok": True,
                                  "event": "already_running",
                                  "bot": "both"})

    def test_fast_launcher_matches_cli_on_state_only_commands(self):
        # tg.py (python3 -S) is the hot-path entry point; its JSON/exit
        # contract must match telegram.py for commands needing no API.
        launcher = [sys.executable, "-S",
                    os.path.join(SKILL, "bin", "tg.py")]
        for argv in (["status"], ["chats"], ["ack"],
                     ["send", "--chat-id", "111", "--text", "سلام"],
                     ["--bot", "nope", "status"]):
            with self.subTest(argv=argv):
                self.write_state(paired_state(HOT))
                a = self.run_cli(*argv, cmd=[sys.executable, os.path.join(
                    SKILL, "bin", "telegram.py")])
                self.write_state(paired_state(HOT))
                b = self.run_cli(*argv, cmd=launcher)
                self.assertEqual(a[0], b[0], argv)
                self.assertEqual(_stable(a[1]), _stable(b[1]), argv)
                self.assertEqual(_stable(a[2]), _stable(b[2]), argv)


if __name__ == "__main__":
    unittest.main()
