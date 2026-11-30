"""Tests whose expected behaviour was changed on purpose in the v3.2.0 phases.

They live apart from test_fixes.py so that each phase only has to touch this
small file. Everything not listed here keeps its old behaviour.
"""
import os
from unittest import mock

from test_telegram import tg, msg
from test_watch import W

ERR = {"ok": False, "error_code": 502, "description": "bad gateway"}


class TestOutage(W):
    def test_default_survives_a_long_outage_and_still_exits_eventually(self):
        self.assertGreaterEqual(tg.DEFAULT_CONFIG["max_errors"], 30)
        self.fake.fail["getUpdates"] = [(502, ERR)] * 34
        code, res, _ = self.watch(40)
        self.assertEqual((code, res["event"]), (0, "idle"))
        self.fake.fail["getUpdates"] = [(502, ERR)] * 35
        code, res, _ = self.watch(40)
        self.assertEqual((code, res["event"], res["consecutive_errors"]), (6, "unhealthy", 35))


class TestMessageKinds(W):
    def test_edits_are_only_requested_when_asked_for(self):
        self.pair()
        self.watch()
        last = [b for m, b, _ in self.fake.calls if m == "getUpdates"][-1]
        self.assertEqual(last["allowed_updates"], ["message"])
        edited = msg(10, 111, "fixed")
        edited["edited_message"] = edited.pop("message")
        self.fake.updates.append(edited)
        _, r, _ = self.run_cli("poll", "--include-edited")
        self.assertTrue(r["messages"][0]["edited"])
        last = [b for m, b, _ in self.fake.calls if m == "getUpdates"][-1]
        self.assertEqual(last["allowed_updates"], ["message", "edited_message"])


class TestOwnerlessGroup(W):
    def test_group_without_a_known_owner_hears_nobody_until_it_is_paired_again(self):
        self.put_state(allowed_chats=[-100], owners=[])
        self.fake.updates.append(msg(10, -100, "hi", sender=999))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "idle")                    # nobody is heard
        held = tg.load_state()["delivered"]["10"]
        self.assertTrue(held["held"])
        events = self.run_cli("events")[1]["events"]
        self.assertTrue(any(e["event"] == "group_held_no_owner" for e in events))
