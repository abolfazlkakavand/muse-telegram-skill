"""Phase A, commit 1: owner filter in poll --peek (item 1) and group owners (item 2)."""
from test_telegram import tg, msg
from test_watch import W


def wrong_of(code):
    return "11111111" if code != "11111111" else "22222222"


class TestPeekFilter(W):                                   # item 1
    def test_peek_hides_strangers_in_a_group_and_marks_the_owner(self):
        self.pair(chat=-100, sender=42)
        self.fake.updates += [msg(10, -100, "/muse owner says hi", sender=42),
                              msg(11, -100, "/muse stranger text", sender=999)]
        _, r, _ = self.run_cli("poll", "--peek")
        self.assertEqual([m["text"] for m in r["messages"]], ["/muse owner says hi"])
        self.assertTrue(r["messages"][0]["from_owner"])
        self.assertEqual(r["count"], 1)

    def test_peek_still_only_looks(self):
        self.pair(chat=-100, sender=42)
        self.fake.updates.append(msg(10, -100, "/muse owner says hi", sender=42))
        offset = tg.load_state()["offset"]
        self.run_cli("poll", "--peek")
        st = tg.load_state()
        self.assertEqual((st["offset"], st["delivered"]), (offset, {}))

    def test_peek_shows_nothing_from_a_group_without_an_owner(self):
        self.put_state(allowed_chats=[-100], owners=[])
        self.fake.updates.append(msg(10, -100, "who am i", sender=999))
        _, r, _ = self.run_cli("poll", "--peek")
        self.assertEqual(r["count"], 0)


class TestPerChatOwners(W):                                # item 2
    def test_the_owner_of_another_chat_is_not_heard_in_this_group(self):
        self.pair(chat=-100, sender=42)
        self.pair(chat=111, uid=2)                          # user 111 owns only his own chat
        self.fake.updates.append(msg(10, -100, "/muse from the other chat's owner", sender=111))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.fake.updates.append(msg(11, -100, "/muse from the group's owner", sender=42))
        _, res, _ = self.watch()
        self.assertEqual(res["messages"][0]["text"], "/muse from the group's owner")

    def test_revoking_a_private_chat_does_not_open_an_old_group_to_everyone(self):
        self.put_state(allowed_chats=[-100], owners=[42])    # group from an older version
        self.pair(chat=42, uid=2)
        _, res, _ = self.run_cli("revoke", "--chat-id", "42")
        self.assertEqual(tg.load_state()["owners"], [42])
        self.assertFalse(res["owner_removed"])
        self.assertIn("note", res)
        self.fake.updates.append(msg(10, -100, "stranger", sender=999))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertEqual(tg.load_state()["delivered"], {})

    def test_revoking_a_group_keeps_owner_of_a_legacy_private_chat(self):
        # User 42 has a legacy private chat (not in owner_of) and a new group.
        self.put_state(allowed_chats=[42, 99], owners=[42, 99], owner_of={"99": 99})
        self.pair(chat=-100, uid=2, sender=42)
        _, res, _ = self.run_cli("revoke", "--chat-id", "-100")
        self.assertFalse(res["owner_removed"])
        self.assertIn(42, tg.load_state()["owners"])
        self.fake.updates.append(msg(10, 42, "still owner"))
        _, w, _ = self.watch()
        self.assertTrue(w["messages"][0]["from_owner"])

    def test_a_stranger_cannot_lock_the_group_owner_out_of_pairing_again(self):
        self.put_state(allowed_chats=[-100], owners=[])
        _, res, _ = self.run_cli("pair")
        for i in range(6):
            self.fake.updates.append(msg(20 + i, -100, f"/pair {wrong_of(res['code'])}",
                                         sender=999))
        self.fake.updates.append(msg(30, -100, f"/pair {res['code']}", sender=42))
        code, r, _ = self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual((code, r["paired_chat_ids"]), (0, [-100]))
        self.assertEqual(tg.load_state()["owner_of"], {"-100": 42})

    def test_the_same_user_is_stopped_after_five_wrong_codes(self):
        self.put_state(allowed_chats=[-100], owners=[])
        _, res, _ = self.run_cli("pair")
        for i in range(5):
            self.fake.updates.append(msg(20 + i, -100, f"/pair {wrong_of(res['code'])}",
                                         sender=999))
        self.fake.updates.append(msg(30, -100, f"/pair {res['code']}", sender=999))
        self.run_cli("pair-wait", "--seconds", "1")
        st = tg.load_state()
        self.assertEqual(st["owners"], [])                  # the right code came too late
        self.assertIsNotNone(st["pair"])

    def test_a_wrong_code_in_a_paired_private_chat_is_used_up_not_delivered(self):
        self.pair()
        _, res, _ = self.run_cli("pair")
        self.fake.updates.append(msg(10, 111, f"/pair {wrong_of(res['code'])}"))
        sent = len(self.fake.sent)
        _, r, _ = self.watch()
        self.assertEqual(r["event"], "idle")                # Muse is not woken
        self.assertEqual(tg.load_state()["delivered"], {})
        self.assertEqual(self.fake.sent[sent]["text"], "کد جفت‌شدن اشتباه است؛ ۴ تلاش مانده.")
        self.assertEqual(tg.load_state()["pair"]["tries"], 1)

    def test_a_wrong_code_in_a_group_is_used_up_silently_and_logged(self):
        self.pair(chat=-100, sender=42)
        _, res, _ = self.run_cli("pair")
        self.fake.updates.append(msg(10, -100, f"/pair {wrong_of(res['code'])}", sender=999))
        sent = len(self.fake.sent)
        _, r, _ = self.watch()
        self.assertEqual(r["event"], "idle")
        self.assertEqual(len(self.fake.sent), sent)          # no reply in the group
        self.assertEqual(tg.load_state()["delivered"], {})
        events = self.run_cli("events")[1]["events"]
        self.assertTrue(any(e["event"] == "pair_wrong_code" for e in events))


class TestOwnerlessGroup(W):                               # item 2, fail-closed
    def setUp(self):
        super().setUp()
        self.put_state(allowed_chats=[-100], owners=[])

    def test_messages_are_held_with_their_sender_and_noticed_once(self):
        self.fake.updates += [msg(10, -100, "from a stranger", sender=999),
                              msg(11, -100, "from the future owner", sender=42)]
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.fake.updates.append(msg(12, -100, "more", sender=999))
        self.watch()
        delivered = tg.load_state()["delivered"]
        self.assertEqual(sorted(delivered), ["10", "11", "12"])
        self.assertTrue(all(d["held"] for d in delivered.values()))
        self.assertEqual(delivered["10"]["msg"]["from"]["id"], 999)
        events = self.run_cli("events")[1]["events"]
        self.assertEqual(len([e for e in events if e["event"] == "group_held_no_owner"]), 1)

    def test_pairing_again_delivers_only_what_the_new_owner_said(self):
        self.fake.updates += [msg(10, -100, "from a stranger", sender=999),
                              msg(11, -100, "from the future owner", sender=42)]
        self.watch()
        _, res, _ = self.run_cli("pair")
        self.fake.updates.append(msg(12, -100, f"/pair {res['code']}", sender=42))
        self.run_cli("pair-wait", "--seconds", "5")
        self.assertEqual(list(tg.load_state()["delivered"]), ["11"])
        _, r, _ = self.watch()
        self.assertEqual([m["text"] for m in r["messages"]], ["from the future owner"])
        self.assertTrue(r["messages"][0]["from_owner"])

    def test_held_messages_are_capped_per_group(self):
        for i in range(60):
            self.fake.updates.append(msg(10 + i, -100, f"spam {i}", sender=999))
        self.watch()
        ids = sorted(int(k) for k in tg.load_state()["delivered"])
        self.assertEqual(len(ids), tg.HELD_MAX_PER_GROUP)
        self.assertEqual(ids[0], 20)                         # the oldest were dropped

    def test_held_messages_do_not_count_as_pending_work(self):
        self.fake.updates.append(msg(10, -100, "held", sender=999))
        self.watch()
        _, s, _ = self.run_cli("status")
        self.assertEqual((s["pending_unacked"], s["held_messages"]), (0, 1))

    def test_lease_skips_held_messages(self):
        self.fake.updates.append(msg(10, -100, "held", sender=42))
        self.watch()
        _, res, _ = self.run_cli("lease", "--upto", "10")
        self.assertEqual(res["extended"], 0)
        self.assertEqual(tg.load_state()["delivered"]["10"]["until"], 0)

    def test_revoking_the_group_deletes_what_was_held(self):
        self.fake.updates.append(msg(10, -100, "held", sender=999))
        self.watch()
        self.run_cli("revoke", "--chat-id", "-100")
        st = tg.load_state()
        self.assertEqual(st["delivered"], {})
        self.assertNotIn(-100, st["held_notified"])
