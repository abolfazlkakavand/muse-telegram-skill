"""v3.8.7 speed round 2: plain-message fast path, leaner core.

Owner evidence: slowness appeared only after the 3.8.5 split. The
split inserted a reference-routing decision before hot mode and
(for handled>=50 chats, until 3.8.6) routed the rotation reference
on every plain message. These tests pin the revert of that
plain-path overhead while keeping the token-saving split: plain
wakes carry a directive fast-path `next`, no reference routing,
and the core stays lean with moved detail verbatim in references.
"""
import os
import unittest

from test_telegram import tg, msg, skill_docs_text
from test_watch import W

OWNER = 111
HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.join(HERE, "..", "connectors", "telegram")


def read(*parts):
    with open(os.path.join(SKILL_DIR, *parts), encoding="utf-8") as fh:
        return fh.read()


class TestPlainFastPathWake(W):
    def test_plain_owner_message_gets_fast_path_next(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        self.assertNotIn("read_references", res)
        self.assertIn("PLAIN fast path", res["next"])
        self.assertIn("send --ack-ids 10", res["next"])
        self.assertIn("foreground watch 120s", res["next"])
        self.assertIn("No background watch", res["next"])
        self.assertIn("no reference read", res["next"])

    def test_owner_command_is_not_plain(self):
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "/browser"))
        _, res, _ = self.watch()
        self.assertNotIn("PLAIN fast path", res["next"])
        self.assertEqual(res.get("read_references"),
                         ["references/browser.md"])

    def test_group_message_is_not_plain(self):
        self.pair(chat=-100, sender=OWNER)
        self.fake.updates.append(msg(10, -100, "/muse سلام", sender=OWNER))
        _, res, _ = self.watch()
        if res.get("event") == "messages":
            self.assertNotIn("PLAIN fast path", res["next"])

    def test_rotation_warning_due_is_not_plain(self):
        self.pair()
        with tg.state_lock():
            st = tg.load_state()
            st["session"] = {"id": "t", "handled": 60}
            tg.save_state(st)
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"].get("should_warn"))
        self.assertNotIn("PLAIN fast path", res["next"])
        self.assertIn("references/rotation-memory-usage.md",
                      res.get("read_references") or [])


class TestCoreFastPathDocs(unittest.TestCase):
    def test_fast_path_precedes_routing_and_hot_conflict_removed(self):
        core = read("SKILL.md")
        self.assertLess(core.index("Plain-message fast path"),
                        core.index("Reference routing (non-plain"))
        self.assertIn("decide in one glance", core)
        self.assertIn("Never start a background `watch` on the single-bot plain path",
                      core)
        self.assertIn("Dual-bot installs never hot-hold", core)
        # Usage is batched in parallel, never dropped, never serial
        # before the reply or the hold.
        self.assertIn("subscription-status status", core)
        self.assertIn("usage record", core)
        self.assertIn("never dropped, never before the reply", core)
        self.assertIn("Ending a single-bot plain turn without the foreground hold "
                      "is a bug", core)

    def test_moved_detail_survives_verbatim_in_references(self):
        docs = skill_docs_text()
        for needle in (
                # live status + polls (tasks.md)
                "status-start --chat-id <owner private>",
                "Never claim cancellation before the work has stopped",
                "send-poll --chat-id C --question Q",
                "event: poll_closed",
                # group replies (groups.md)
                "DEFAULT PRIVATE",
                "fails closed to a private DM",
                "--important",
                # effects + output forms (commands.md)
                "Tap-to-copy rule",
                "||spoiler||",
                "send-visual-report",
                "send-media-group",
                # watchdog install (setup.md)
                "hook-check --reset",
                "hooks.dry_run",
        ):
            self.assertIn(needle, docs, needle)

    def test_core_summaries_route_to_references(self):
        core = read("SKILL.md")
        for needle in ("Live status (summary; detail in "
                       "`references/tasks.md`)",
                       "Smart polls (summary; detail in "
                       "`references/tasks.md`)",
                       "Group replies: public vs private (summary; "
                       "detail in `references/groups.md`)",
                       "Message effects (detail `references/commands.md`)",
                       "Output form (summary; detail in "
                       "`references/commands.md`)"):
            self.assertIn(needle, core, needle)

    def test_version_bumped(self):
        self.assertEqual(tg.VERSION, "3.9.47")


class TestRotationKeepsInbox(W):
    def test_unacked_message_survives_rotate_end(self):
        # Owner screenshot 2026-12-13: messages around /new looked
        # unanswered. Events showed every delivered message acked
        # and the inbox empty afterwards (the gap id was the native
        # owner-confirmation tap). Pin the invariant: rotation
        # never clears the inbox, so a message that arrives during
        # rotation is still delivered to the fresh chat.
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "سلام"))
        code, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        self.assertIn("10", tg.load_state()["delivered"])
        code, res, _ = self.run_cli("session", "rotate-end")
        self.assertEqual(code, 0, res)
        st = tg.load_state()
        self.assertIn("10", st["delivered"])
        self.assertEqual(st["session"]["handled"], 0)
