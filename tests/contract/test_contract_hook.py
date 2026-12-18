"""Contract: watchdog hook decision — 25s pending / 90s idle grace."""
import json
import os
import shutil
import time
import unittest

try:
    from .harness import ContractBase, fixture
except ImportError:
    from harness import ContractBase, fixture

FX = fixture("hook_grace.json")


class TestHookGrace(ContractBase):
    def _setup_case(self, case):
        shutil.rmtree(self.home, ignore_errors=True)
        os.makedirs(self.home)
        now = time.time()
        configured = case.get("configured", True)
        st = {"version": 4, "offset": 11,
              "allowed_chats": [111] if configured else [],
              "owners": [111] if configured else [],
              "owner_of": {"111": 111} if configured else {},
              "config": {"ack": "typing"}, "bot_username": "mybot",
              "delivered": {}}
        if case.get("pending"):
            st["delivered"] = {"10": {
                "msg": {"update_id": 10, "message_id": 10, "chat_id": 111,
                        "chat_type": "private", "text": "hi",
                        "from": {"id": 111}, "from_owner": True},
                "n": 1, "until": now + 600, "delivered_at": now,
                "held": False}}
        self.write_state(st)
        hb = os.path.join(self.home, "watchman.heartbeat")
        with open(hb, "w") as fh:
            fh.write("")
        age = case["heartbeat_age_s"]
        os.utime(hb, (now - age, now - age))
        with open(os.path.join(self.home, "watchman.mode"), "w") as fh:
            fh.write("attached")
        if case.get("stopped_marker"):
            with open(os.path.join(self.home, "watchman.stopped"),
                      "w") as fh:
                fh.write("2026-01-01T00:00:00Z")
        self.set_scenario({"updates": []})

    def _hook_state(self):
        path = os.path.join(self.home, "hook", "state.json")
        if not os.path.exists(path):
            return {}
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)

    def test_grace_cases(self):
        for case in FX["cases"]:
            with self.subTest(case=case["name"]):
                self._setup_case(case)
                code, out, _, proc = self.run_cli("hook-check", timeout=30)
                self.assertEqual(code, 0, proc.stderr)
                self.assertIn(out["action"], ("silent", "wake"))
                self.assertIn("reason", out)
                self.assertIn("details", out)
                self.assertNotIn("disable", json.dumps(out))
                if "expect_action" in case:
                    self.assertEqual(out["action"], case["expect_action"])
                if "expect_reason" in case:
                    self.assertEqual(out["reason"], case["expect_reason"])
                bots = (self._hook_state().get("bots") or {})
                spawned = bool((bots.get("main") or {}).get("last_spawn"))
                self.assertEqual(spawned, case["expect_spawn"],
                                 f"{case['name']}: hook state {bots!r}, "
                                 f"decision {out!r}")

    def test_thresholds_are_the_documented_ones(self):
        self.assertEqual(FX["grace_pending_seconds"], 25)
        self.assertEqual(FX["grace_idle_seconds"], 90)

    def test_hook_check_dry_run_and_reset_shapes(self):
        self._setup_case({"pending": False, "heartbeat_age_s": 10})
        code, out, _, proc = self.run_cli("hook-check", "--dry-run")
        self.assertEqual(code, 0, proc.stderr)
        self.assertIn(out["action"], ("silent", "wake"))
        code, out, _, proc = self.run_cli("hook-check", "--reset")
        self.assertEqual(code, 0, proc.stderr)
        self.assertEqual(out["action"], "reset")


if __name__ == "__main__":
    unittest.main()
