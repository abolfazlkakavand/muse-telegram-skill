"""v3.9.6 lease/redelivery fix.

Field evidence: file-bot events showed arrival_to_deliver of
601/604/1204/602s — lease redeliveries during long work — and one
update was dropped after MAX_DELIVERIES unacknowledged hand-overs.
The watchman auto-started live status carried no model heartbeat,
so it never extended the lease.

Fix: (1) the owner's own private-chat messages are never dropped
for exceeding the delivery cap (the cap applies only to non-owner
and group messages); (2) a running live status — manual or
auto-started — extends the lease, capped at 2 hours per delivery;
(3) fresh messages are delivered before redeliveries.
"""
import os
import time
import unittest

from test_telegram import tg, msg
from test_watch import W

OWNER = 111
GROUP = -100123
HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.join(HERE, "..", "connectors", "telegram")


def read(*parts):
    with open(os.path.join(SKILL_DIR, *parts), encoding="utf-8") as fh:
        return fh.read()


class V396(W):
    def seed(self, uid, chat_id=OWNER, chat_type="private",
             from_owner=True, n=3, delivered_ago=700, until_ago=1,
             sender=None):
        now = time.time()
        m = {"update_id": uid, "chat_id": chat_id,
             "chat_type": chat_type, "from_owner": from_owner,
             "message_id": uid, "text": "کار طولانی"}
        if sender is not None:
            m["from"] = {"id": sender}
        with tg.state_lock():
            st = tg.load_state()
            if chat_id not in st["allowed_chats"]:
                st["allowed_chats"].append(chat_id)
            st["delivered"][str(uid)] = {
                "msg": m, "n": n, "until": now - until_ago,
                "delivered_at": now - delivered_ago,
                "arrived_at": now - delivered_ago}
            tg.save_state(st)
        return now

    def set_status(self, task_id, state="running", auto=False,
                   heartbeat=None, chat_id=OWNER):
        now = time.time()
        with tg.state_lock():
            st = tg.load_state()
            st.setdefault("live_statuses", {})[task_id] = {
                "chat_id": chat_id, "owner_id": chat_id,
                "state": state, "label": "کار می‌کنه",
                "message_id": 55, "started_at": now - 700,
                "updated_at": now, "last_edit_at": now,
                "model_heartbeat_at": heartbeat, "auto": auto}
            tg.save_state(st)


class TestOwnerNeverDropped(V396):
    def test_owner_private_redelivered_past_cap_with_spacing(self):
        self.pair()
        for expected_n in (4, 5, 6, 7):
            now = self.seed(10, n=expected_n - 1)
            due, dropped = tg._due()
            self.assertEqual([m["update_id"] for m in due], [10])
            self.assertEqual(dropped, [])
            d = tg.load_state()["delivered"]["10"]
            self.assertEqual(d["n"], expected_n)
            # Lease spacing: next redelivery only after the lease.
            self.assertGreater(d["until"], now + 500)
            due, dropped = tg._due()
            self.assertEqual((due, dropped), ([], []))

    def test_group_message_still_dropped_at_cap(self):
        self.pair()
        self.seed(20, chat_id=GROUP, chat_type="supergroup",
                  from_owner=True, n=tg.MAX_DELIVERIES)
        due, dropped = tg._due()
        self.assertEqual(due, [])
        self.assertEqual([m["update_id"] for m in dropped], [20])
        self.assertNotIn("20", tg.load_state()["delivered"])

    def test_non_owner_private_still_dropped_at_cap(self):
        self.pair()
        self.seed(21, from_owner=False, n=tg.MAX_DELIVERIES)
        due, dropped = tg._due()
        self.assertEqual(due, [])
        self.assertEqual([m["update_id"] for m in dropped], [21])

    def test_owner_flag_with_foreign_sender_not_exempt(self):
        self.pair()
        self.seed(22, from_owner=True, sender=999,
                  n=tg.MAX_DELIVERIES)
        due, dropped = tg._due()
        self.assertEqual(due, [])
        self.assertEqual([m["update_id"] for m in dropped], [22])

    def test_unpaired_chat_still_discarded(self):
        self.pair()
        now = time.time()
        with tg.state_lock():
            st = tg.load_state()
            st["delivered"]["23"] = {
                "msg": {"update_id": 23, "chat_id": 555,
                        "chat_type": "private", "from_owner": True,
                        "message_id": 23, "text": "x"},
                "n": 9, "until": now - 1, "delivered_at": now - 700}
            tg.save_state(st)
        due, dropped = tg._due()
        self.assertEqual((due, dropped), ([], []))
        self.assertNotIn("23", tg.load_state()["delivered"])


class TestLiveStatusExtendsLease(V396):
    def test_fresh_heartbeat_extends(self):
        self.pair()
        now = self.seed(10, n=1)
        self.set_status("10:work", auto=True, heartbeat=time.time())
        due, dropped = tg._due()
        self.assertEqual((due, dropped), ([], []))
        d = tg.load_state()["delivered"]["10"]
        self.assertEqual(d["n"], 1)          # no redelivery counted
        self.assertGreater(d["until"], now + 500)
        # Extension is capped at 2h from delivered_at.
        self.assertLessEqual(
            d["until"],
            d["delivered_at"] + tg.LEASE_LIVE_STATUS_CAP_SECONDS)

    def test_manual_status_stale_heartbeat_redelivers(self):
        self.pair()
        self.seed(10, n=2)
        self.set_status("10:work", heartbeat=time.time() - 10000)
        due, dropped = tg._due()
        self.assertEqual([m["update_id"] for m in due], [10])
        self.assertEqual(tg.load_state()["delivered"]["10"]["n"], 3)

    def test_two_hour_cap_then_owner_redelivered_not_dropped(self):
        self.pair()
        self.seed(10, n=tg.MAX_DELIVERIES + 2,
                  delivered_ago=2 * 3600 + 60)
        self.set_status("10:work", auto=True)
        due, dropped = tg._due()
        self.assertEqual([m["update_id"] for m in due], [10])
        self.assertEqual(dropped, [])
        # The redelivery restarts the 2h window: the still-running
        # status extends the fresh lease at its next expiry.
        self.set_status("10:work", auto=True, heartbeat=time.time())
        with tg.state_lock():
            st = tg.load_state()
            st["delivered"]["10"]["until"] = time.time() - 1
            tg.save_state(st)
        due, dropped = tg._due()
        self.assertEqual((due, dropped), ([], []))

    def test_terminal_status_does_not_extend(self):
        self.pair()
        for state in ("error", "cancelled"):
            self.seed(10, n=1)
            self.set_status("10:work", state=state, auto=True)
            due, _ = tg._due()
            self.assertEqual([m["update_id"] for m in due], [10],
                             state)

    def test_other_messages_status_does_not_extend(self):
        self.pair()
        self.seed(10, n=1)
        self.set_status("99:work", auto=True)
        due, _ = tg._due()
        self.assertEqual([m["update_id"] for m in due], [10])

    def test_long_work_no_redelivery_until_ack(self):
        # End to end: deliver, auto-start the status, then let many
        # leases pass inside the 2h cap — never redelivered.
        self.pair()
        self.fake.updates.append(msg(10, OWNER, "اینو دانلود کن"))
        code, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        with tg.state_lock():
            st = tg.load_state()
            d = st["delivered"]["10"]
            d["delivered_at"] = time.time() - 7
            d["until"] = time.time() + 600
            tg.save_state(st)
        tg._auto_start_live_statuses()
        self.assertIn("10:work", tg.load_state()["live_statuses"])
        for _ in range(5):
            self.set_status("10:work", auto=True, heartbeat=time.time())
            with tg.state_lock():
                st = tg.load_state()
                st["delivered"]["10"]["until"] = time.time() - 1
                tg.save_state(st)
            due, dropped = tg._due()
            self.assertEqual((due, dropped), ([], []))
        self.assertEqual(tg.load_state()["delivered"]["10"]["n"], 1)


class TestNewBeforeRedelivery(V396):
    def test_fresh_messages_come_first(self):
        self.pair()
        # Old unacked owner message (lower update id) + two fresh.
        self.seed(10, n=2)
        self.seed(30, n=0, delivered_ago=0)
        self.seed(25, n=0, delivered_ago=0)
        due, dropped = tg._due()
        self.assertEqual([m["update_id"] for m in due], [25, 30, 10])
        self.assertEqual(dropped, [])

    def test_redeliveries_keep_update_order(self):
        self.pair()
        self.seed(12, n=1)
        self.seed(10, n=4)
        self.seed(11, n=0, delivered_ago=0)
        due, _ = tg._due()
        self.assertEqual([m["update_id"] for m in due], [11, 10, 12])


class TestDocsAndVersion(unittest.TestCase):
    def test_version_bumped_both(self):
        self.assertEqual(tg.VERSION, "3.9.10")
        self.assertIn('RELAY_VERSION = "3.9.10"',
                      read("server-relay", "server.js"))
        self.assertIn("version 3.9.10", read("SKILL.md"))

    def test_docs_carry_lease_rule(self):
        core = read("SKILL.md")
        self.assertIn("NEVER dropped", core)
        self.assertIn("fresh messages are always delivered before "
                      "redeliveries", core)
        self.assertIn("cap 2 hours", core)
        tasks = read("references", "tasks.md")
        self.assertIn("Lease rule (v3.9.10)", tasks)
        self.assertIn("never dropped", tasks)


if __name__ == "__main__":
    unittest.main()
