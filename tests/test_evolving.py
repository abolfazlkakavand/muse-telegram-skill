"""Tests whose expected behaviour was changed on purpose in the v3.2.0 phases.

They live apart from test_fixes.py so that each phase only has to touch this
small file. Everything not listed here keeps its old behaviour.
"""
from test_telegram import tg, msg
from test_watch import W

ERR = {"ok": False, "error_code": 502, "description": "bad gateway"}


class TestOutage(W):
    def test_default_survives_a_long_outage_without_giving_up(self):
        # Item 4: max_errors defaults to 0 (unlimited retries for transient errors),
        # so a long outage never causes the watchman to give up on its own.
        self.assertEqual(tg.DEFAULT_CONFIG["max_errors"], 0)
        self.fake.fail["getUpdates"] = [(502, ERR)] * 50
        code, res, _ = self.watch(55)
        self.assertEqual((code, res["event"]), (0, "idle"))


class TestMessageKinds(W):
    def test_edits_are_only_requested_when_asked_for(self):
        # Item 34: live watchman always requests edited_message (to update
        # unacked messages in place), while manual poll only asks when flagged.
        # Stage 3: both also request poll/poll_answer so smart-poll votes
        # are collected; manual poll still never takes callback taps.
        self.pair()
        self.watch()
        last = [b for m, b, _ in self.fake.calls if m == "getUpdates"][-1]
        self.assertEqual(
            last["allowed_updates"],
            ["message", "edited_message", "callback_query", "my_chat_member",
             "poll", "poll_answer"])
        self.run_cli("poll")
        last = [b for m, b, _ in self.fake.calls if m == "getUpdates"][-1]
        self.assertEqual(last["allowed_updates"],
                         ["message", "my_chat_member", "poll", "poll_answer"])
        edited = msg(10, 111, "fixed")
        edited["edited_message"] = edited.pop("message")
        self.fake.updates.append(edited)
        _, r, _ = self.run_cli("poll", "--include-edited")
        self.assertTrue(r["messages"][0]["edited"])
        last = [b for m, b, _ in self.fake.calls if m == "getUpdates"][-1]
        self.assertEqual(last["allowed_updates"],
                         ["message", "edited_message", "my_chat_member",
                          "poll", "poll_answer"])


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
