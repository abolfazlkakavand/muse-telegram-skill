"""Capability stage 3: live status, smart polls, ephemeral group replies."""
import time

from test_telegram import tg, msg, Base
from test_c1_callbacks_menu import cb_update

OWNER = 111
GROUP = -100
ASKER = 777


def poll_answer(uid, poll_id, user_id, option_ids, name="Ali"):
    return {"update_id": uid, "poll_answer": {
        "poll_id": poll_id,
        "user": {"id": user_id, "first_name": name, "is_bot": False},
        "option_ids": option_ids,
        "option_persistent_ids": [f"p{i}" for i in option_ids]}}


def poll_update(uid, poll_id, counts, closed=False, anonymous=True,
                question="Q?"):
    total = sum(counts)
    return {"update_id": uid, "poll": {
        "id": poll_id, "question": question,
        "options": [{"persistent_id": f"p{i}", "text": f"opt{i}",
                     "voter_count": c} for i, c in enumerate(counts)],
        "total_voter_count": total, "is_closed": closed,
        "is_anonymous": anonymous, "type": "regular",
        "allows_multiple_answers": False}}


class Stage3(Base):
    def watch(self, loops=1):
        return self.run_cli("watch", "--max-loops", str(loops))

    def pair_owner(self):
        self.pair(chat=OWNER, uid=1)

    def pair_group(self, mode=None):
        self.pair_owner()
        self.pair(chat=GROUP, uid=2, sender=OWNER)
        if mode:
            code, res, err = self.run_cli(
                "groupmode", "--chat-id", str(GROUP), "--mode", mode)
            self.assertEqual(code, 0, (res, err))

    def calls(self, method):
        return [b for m, b, _ in self.fake.calls if m == method]

    def start_status(self, task="10:work", label="is working"):
        code, res, err = self.run_cli(
            "status-start", "--chat-id", str(OWNER), "--task-id", task,
            "--label", label, "--confirm")
        self.assertEqual(code, 0, (res, err))
        return res


class TestLiveStatus(Stage3):
    def test_lifecycle_start_update_done_delete(self):
        self.pair_owner()
        res = self.start_status()
        self.assertEqual(res["status"]["label"], "working")
        sent = self.calls("sendMessage")[-1]
        self.assertIn("میوز داره کار می‌کنه", sent["text"])
        self.assertIn("زمان گذشته: ۰۰:۰۰", sent["text"])
        button = sent["reply_markup"]["inline_keyboard"][0][0]
        self.assertEqual(button["text"], "لغو کردن ✕")
        self.assertEqual(button["callback_data"], "stcancel:10:work")
        # Duplicate start for the same task sends nothing new.
        before = len(self.calls("sendMessage"))
        code, res, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER), "--task-id", "10:work",
            "--label", "searching the web", "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["duplicate"])
        self.assertEqual(len(self.calls("sendMessage")), before)
        # Update after the throttle window edits in place.
        with tg.state_lock():
            st = tg.load_state()
            st["live_statuses"]["10:work"]["last_edit_at"] -= 5
            tg.save_state(st)
        code, res, _ = self.run_cli(
            "status-update", "--task-id", "10:work",
            "--label", "searching the web", "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["edited"])
        edit = self.calls("editMessageText")[-1]
        self.assertIn("میوز داره تو وب جستجو می‌کنه", edit["text"])
        code, res, _ = self.run_cli("status-check", "--task-id", "10:work")
        self.assertFalse(res["cancel_requested"])
        code, res, _ = self.run_cli(
            "status-done", "--task-id", "10:work", "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["deleted"])
        self.assertEqual(len(self.calls("deleteMessage")), 1)
        self.assertNotIn("10:work", tg.load_state()["live_statuses"])
        # Idempotent repeat.
        code, res, _ = self.run_cli(
            "status-done", "--task-id", "10:work", "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["already_done"])

    def test_update_throttle_coalesces_and_watchman_flushes(self):
        self.pair_owner()
        self.start_status()
        code, res, _ = self.run_cli(
            "status-update", "--task-id", "10:work",
            "--label", "fixing bugs", "--confirm")
        self.assertEqual(code, 0)
        self.assertFalse(res["edited"])
        self.assertTrue(res["throttled"])
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertEqual(rec["pending_label"], "fixing bugs")
        self.assertEqual(self.calls("editMessageText"), [])
        # Watchman flush after the 1s window.
        with tg.state_lock():
            st = tg.load_state()
            st["live_statuses"]["10:work"]["last_edit_at"] -= 2
            tg.save_state(st)
        tg._refresh_live_statuses()
        edit = self.calls("editMessageText")[-1]
        self.assertIn("باگ‌ها رو درست می‌کنه", edit["text"])
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertIsNone(rec["pending_label"])

    def test_cancel_tap_flags_and_wakes(self):
        self.pair_owner()
        res = self.start_status()
        mid = res["status"]["message_id"]
        self.fake.updates.append(cb_update(
            20, OWNER, "stcancel:10:work", sender=OWNER, message_id=mid,
            cb_id="cq-cancel"))
        code, res, _ = self.watch(3)
        self.assertEqual(code, 0)
        self.assertEqual(res["event"], "messages")
        wake = res["messages"][0]
        self.assertEqual(wake["live_status_cancel"]["task_id"], "10:work")
        code, res, _ = self.run_cli("status-check", "--task-id", "10:work")
        self.assertTrue(res["cancel_requested"])
        # status-done refuses until cancelled (or answer already sent).
        code, _, err = self.run_cli(
            "status-done", "--task-id", "10:work", "--confirm")
        self.assertEqual(code, 3)
        code, res, _ = self.run_cli(
            "status-cancelled", "--task-id", "10:work", "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["shown"])
        edit = self.calls("editMessageText")[-1]
        self.assertIn("لغو شد", edit["text"])
        self.assertEqual(edit["reply_markup"], {"inline_keyboard": []})

    def test_cancel_only_owner(self):
        self.pair_owner()
        res = self.start_status()
        mid = res["status"]["message_id"]
        # Another user tapping (forged chat/sender) is rejected, no wake.
        self.fake.updates.append(cb_update(
            20, OWNER, "stcancel:10:work", sender=999, message_id=mid,
            cb_id="cq-x"))
        code, res, _ = self.watch(2)
        self.assertEqual(res["event"], "idle")
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertFalse(rec["cancel_requested"])
        answers = self.calls("answerCallbackQuery")
        self.assertTrue(any(a.get("show_alert") for a in answers))

    def test_cancelled_without_tap_is_refused(self):
        self.pair_owner()
        self.start_status()
        code, _, _ = self.run_cli(
            "status-cancelled", "--task-id", "10:work", "--confirm")
        self.assertEqual(code, 3)

    def test_error_path_shows_error(self):
        self.pair_owner()
        self.start_status()
        code, res, _ = self.run_cli(
            "status-error", "--task-id", "10:work",
            "--text", "the build failed", "--confirm")
        self.assertEqual(code, 0)
        self.assertTrue(res["shown"])
        edit = self.calls("editMessageText")[-1]
        self.assertIn("میوز به خطا خورد", edit["text"])
        self.assertIn("the build failed", edit["text"])
        self.assertEqual(edit["reply_markup"], {"inline_keyboard": []})

    def test_status_group_chat_refused_and_label_validated(self):
        self.pair_group()
        code, _, _ = self.run_cli(
            "status-start", "--chat-id", str(GROUP), "--task-id", "t1",
            "--label", "working", "--confirm")
        self.assertEqual(code, 4)
        code, _, _ = self.run_cli(
            "status-start", "--chat-id", str(OWNER), "--task-id", "t1",
            "--label", "<b>کار</b>", "--confirm")
        self.assertEqual(code, 2)

    def test_reserved_callback_prefixes_rejected(self):
        self.pair_owner()
        for data in ("stcancel:x", "ephchoice:x:private"):
            code, _, _ = self.run_cli(
                "send", "--chat-id", str(OWNER), "--text", "hi",
                "--button", f"Tap|cb:{data}", "--confirm")
            self.assertEqual(code, 2, data)


class TestSmartPolls(Stage3):
    def send_poll(self, *extra, chat=OWNER):
        code, res, err = self.run_cli(
            "send-poll", "--chat-id", str(chat), "--question", "Q?",
            "--option", "opt0", "--option", "opt1", "--confirm", *extra)
        self.assertEqual(code, 0, (res, err))
        return res

    def test_create_collect_change_and_close_wake(self):
        self.pair_group(mode="everyone")
        res = self.send_poll("--non-anonymous", chat=GROUP)
        poll_id = res["poll"]["poll_id"]
        self.assertFalse(res["poll"]["is_anonymous"])
        # Votes collect zero-token: watch stays idle.
        self.fake.updates.append(poll_answer(20, poll_id, ASKER, [0]))
        self.fake.updates.append(poll_answer(21, poll_id, 888, [1],
                                             name="Sara"))
        code, res, _ = self.watch(2)
        self.assertEqual(res["event"], "idle")
        rec = tg.load_state()["polls"][poll_id]
        self.assertEqual(sorted(rec["voters"]), ["777", "888"])
        # Vote change + retraction.
        self.fake.updates.append(poll_answer(22, poll_id, ASKER, [1]))
        self.fake.updates.append(poll_answer(23, poll_id, 888, []))
        self.watch(2)
        rec = tg.load_state()["polls"][poll_id]
        self.assertEqual(rec["voters"]["777"]["option_ids"], [1])
        self.assertNotIn("888", rec["voters"])
        # Close wakes with final results.
        self.fake.updates.append(poll_update(
            24, poll_id, [0, 1], closed=True, anonymous=False))
        code, res, _ = self.watch(3)
        self.assertEqual(res["event"], "poll_closed")
        poll = res["polls"][0]
        self.assertEqual(poll["total_voter_count"], 1)
        self.assertEqual(poll["options"][1]["voter_count"], 1)
        self.assertEqual(poll["voters"][0]["user_id"], ASKER)
        # Ack drops voter details.
        code, _, _ = self.run_cli("poll-ack", "--poll-id", poll_id)
        self.assertEqual(code, 0)
        self.assertEqual(tg.load_state()["polls"][poll_id]["voters"], {})

    def test_anonymous_totals_only(self):
        self.pair_owner()
        res = self.send_poll()
        poll_id = res["poll"]["poll_id"]
        self.assertTrue(res["poll"]["is_anonymous"])
        self.assertNotIn("voters", res["poll"])
        # Anonymous poll_answer carries no user; totals come from Poll.
        self.fake.updates.append({"update_id": 20, "poll_answer": {
            "poll_id": poll_id, "option_ids": [0],
            "option_persistent_ids": ["p0"]}})
        self.fake.updates.append(poll_update(21, poll_id, [3, 1]))
        self.watch(2)
        rec = tg.load_state()["polls"][poll_id]
        self.assertEqual(rec["voters"], {})
        self.assertEqual(rec["total_voter_count"], 4)
        code, res, _ = self.run_cli("poll-status", "--poll-id", poll_id)
        self.assertEqual(res["poll"]["options"][0]["percent"], 75.0)
        self.assertNotIn("voters", res["poll"])

    def test_deadline_stops_poll_and_wakes(self):
        self.pair_owner()
        res = self.send_poll("--deadline-seconds", "60")
        poll_id = res["poll"]["poll_id"]
        with tg.state_lock():
            st = tg.load_state()
            st["polls"][poll_id]["deadline_at"] = time.time() - 1
            tg.save_state(st)
        # Fake stopPoll returns the stored poll (zero votes here).
        code, res, _ = self.watch(3)
        self.assertEqual(res["event"], "poll_closed")
        self.assertEqual(res["polls"][0]["close_reason"], "deadline")
        self.assertEqual(len(self.calls("stopPoll")), 1)

    def test_manual_stop_returns_results_no_wake(self):
        self.pair_owner()
        res = self.send_poll()
        poll_id = res["poll"]["poll_id"]
        code, res, _ = self.run_cli(
            "stop-poll", "--poll-id", poll_id, "--confirm")
        self.assertEqual(code, 0)
        self.assertEqual(res["poll"]["status"], "closed")
        self.assertEqual(res["poll"]["close_reason"], "manual")
        code, res, _ = self.watch(2)
        self.assertEqual(res["event"], "idle")

    def test_poll_validation_and_group_owner_rule(self):
        self.pair_owner()
        code, _, _ = self.run_cli(
            "send-poll", "--chat-id", str(OWNER), "--question", "Q?",
            "--confirm")
        self.assertNotEqual(code, 0)      # no options
        code, _, _ = self.run_cli(
            "send-poll", "--chat-id", str(OWNER), "--question", "Q?",
            "--option", "a", "--open-period", "3", "--confirm")
        self.assertEqual(code, 2)         # below Bot API minimum
        # Owner-less group: refused.
        with tg.state_lock():
            st = tg.load_state()
            st["allowed_chats"].append(GROUP)
            st["owner_of"].pop(str(GROUP), None)
            st["owners"] = []
            tg.save_state(st)
        code, _, _ = self.run_cli(
            "send-poll", "--chat-id", str(GROUP), "--question", "Q?",
            "--option", "a", "--confirm")
        self.assertEqual(code, 4)


class TestGroupReply(Stage3):
    def group_reply(self, *extra, user=ASKER, visibility="private",
                    text="secret answer"):
        argv = ["group-reply", "--chat-id", str(GROUP),
                "--user-id", str(user), "--visibility", visibility,
                "--confirm"]
        if text is not None:
            argv += ["--text", text]
        argv += list(extra)
        return self.run_cli(*argv)

    def test_private_admin_ephemeral_never_group(self):
        self.pair_group(mode="everyone")
        self.fake.chat_members[(GROUP, 1)] = "administrator"   # bot admin
        code, res, err = self.group_reply()
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["delivery"], "ephemeral_admin")
        sent = self.calls("sendMessage")[-1]
        self.assertEqual(sent["chat_id"], GROUP)
        self.assertEqual(
            sent["ephemeral_message_parameters"]["receiver_user_id"], ASKER)
        # No ordinary group message carried the private answer.
        for body in self.calls("sendMessage"):
            if body.get("chat_id") == GROUP and "secret" in body.get("text", ""):
                self.assertIn("ephemeral_message_parameters", body)

    def test_private_fallback_dm_not_group(self):
        self.pair_group(mode="everyone")
        # Bot is a plain member: no admin path, no window -> DM.
        code, res, err = self.group_reply()
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["delivery"], "dm")
        sent = self.calls("sendMessage")[-1]
        self.assertEqual(sent["chat_id"], ASKER)
        self.assertNotIn("ephemeral_message_parameters", sent)

    def test_ephemeral_refusal_falls_back_to_dm(self):
        self.pair_group(mode="everyone")
        self.fake.chat_members[(GROUP, 1)] = "administrator"
        self.fake.fail["sendMessage"] = [(400, {
            "ok": False, "error_code": 400,
            "description": "Bad Request: ephemeral message not allowed"})]
        code, res, err = self.group_reply()
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["delivery"], "dm")
        sent = self.calls("sendMessage")[-1]
        self.assertEqual(sent["chat_id"], ASKER)

    def test_important_goes_straight_to_dm(self):
        self.pair_group(mode="everyone")
        self.fake.chat_members[(GROUP, 1)] = "administrator"
        code, res, _ = self.group_reply("--important")
        self.assertEqual(code, 0)
        self.assertEqual(res["delivery"], "dm")

    def test_callback_window_path(self):
        self.pair_group(mode="everyone")
        # The owner taps an option button in the group; the watchman
        # records the 15-second window and delivers the tap. (Non-owner
        # group taps are not delivered as choices; their window comes
        # from the ephchoice tap itself.)
        self.fake.updates.append(cb_update(
            20, GROUP, "opt:more", sender=OWNER, message_id=60,
            cb_id="cq-win"))
        code, res, _ = self.watch(3)
        self.assertEqual(res["event"], "messages")
        code, res, err = self.group_reply(
            "--callback-query-id", "cq-win", user=OWNER)
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["delivery"], "ephemeral_callback")
        sent = self.calls("sendMessage")[-1]
        params = sent["ephemeral_message_parameters"]
        self.assertEqual(params["callback_query_id"], "cq-win")
        self.assertEqual(params["receiver_user_id"], OWNER)
        # A forged/stale window id is refused.
        code, _, _ = self.group_reply("--callback-query-id", "cq-fake",
                                      user=OWNER)
        self.assertEqual(code, 2)

    def test_non_member_and_ineligible_rejected(self):
        self.pair_group(mode="everyone")
        self.fake.chat_members[(GROUP, ASKER)] = "left"
        code, _, _ = self.group_reply()
        self.assertEqual(code, 4)
        self.assertFalse(any("secret" in b.get("text", "")
                             for b in self.calls("sendMessage")))
        # Owner-only mode: a non-owner asker is ineligible.
        code, _, _ = self.run_cli(
            "groupmode", "--chat-id", str(GROUP), "--mode", "owner")
        self.assertEqual(code, 0)
        self.fake.chat_members[(GROUP, ASKER)] = "member"
        code, _, _ = self.group_reply()
        self.assertEqual(code, 4)

    def test_public_only_when_explicit(self):
        self.pair_group(mode="everyone")
        code, res, _ = self.group_reply(visibility="public",
                                        text="for everyone")
        self.assertEqual(code, 0)
        self.assertEqual(res["delivery"], "public")
        sent = self.calls("sendMessage")[-1]
        self.assertEqual(sent["chat_id"], GROUP)
        self.assertNotIn("ephemeral_message_parameters", sent)

    def test_ask_flow_private_choice(self):
        self.pair_group(mode="everyone")
        self.fake.chat_members[(GROUP, 1)] = "administrator"
        code, res, err = self.group_reply(visibility="ask", text=None)
        self.assertEqual(code, 0, (res, err))
        choice_id = res["choice_id"]
        sent = self.calls("sendMessage")[-1]
        self.assertIn("فقط برای خودت", sent["text"])
        self.assertIn("ephemeral_message_parameters", sent)
        buttons = sent["reply_markup"]["inline_keyboard"][0]
        self.assertEqual(buttons[0]["callback_data"],
                         f"ephchoice:{choice_id}:private")
        # Asker taps «فقط برای خودم» in the group.
        self.fake.updates.append(cb_update(
            30, GROUP, f"ephchoice:{choice_id}:private", sender=ASKER,
            message_id=0, cb_id="cq-choice"))
        code, res, _ = self.watch(3)
        self.assertEqual(res["event"], "messages")
        wake = res["messages"][0]
        self.assertEqual(wake["group_reply_choice"]["choice"], "private")
        # Wrong visibility against the choice is refused.
        code, _, _ = self.group_reply(
            "--choice-id", choice_id, visibility="public")
        self.assertEqual(code, 2)
        # Matching private send consumes the choice.
        code, res, err = self.group_reply("--choice-id", choice_id)
        self.assertEqual(code, 0, (res, err))
        self.assertEqual(res["delivery"], "ephemeral_admin")
        rec = tg.load_state()["group_reply_choices"][choice_id]
        self.assertEqual(rec["status"], "consumed")

    def test_ask_rejects_text_and_stranger_tap(self):
        self.pair_group(mode="everyone")
        code, _, _ = self.group_reply(visibility="ask",
                                      text="secret riding along")
        self.assertEqual(code, 2)
        code, res, _ = self.group_reply(visibility="ask", text=None)
        self.assertEqual(code, 0)
        choice_id = res["choice_id"]
        # Someone else taps: rejected, no wake, choice still pending.
        self.fake.updates.append(cb_update(
            30, GROUP, f"ephchoice:{choice_id}:public", sender=999,
            message_id=0, cb_id="cq-stranger"))
        code, res, _ = self.watch(2)
        self.assertEqual(res["event"], "idle")
        rec = tg.load_state()["group_reply_choices"][choice_id]
        self.assertEqual(rec["status"], "pending")


class TestStage3State(Stage3):
    def test_state_normalization_and_migration(self):
        self.pair_group(mode="everyone")
        res = self.start_status()
        code, poll, _ = self.run_cli(
            "send-poll", "--chat-id", str(GROUP), "--question", "Q?",
            "--option", "a", "--confirm")
        self.assertEqual(code, 0)
        poll_id = poll["poll"]["poll_id"]
        # Garbage stage-3 state is normalized away, valid records kept.
        with tg.state_lock():
            st = tg.load_state()
            st["live_statuses"]["bad"] = {"chat_id": "x"}
            st["polls"]["bad"] = 42
            st["group_reply_choices"]["bad"] = {"state": "weird"}
            st["callback_windows"]["bad"] = None
            tg.save_state(st)
        st = tg.load_state()
        self.assertNotIn("bad", st["live_statuses"])
        self.assertNotIn("bad", st["polls"])
        self.assertIn(poll_id, st["polls"])
        # Chat migration moves poll records.
        with tg.state_lock():
            st = tg.load_state()
            self.assertTrue(tg._migrate_chat(st, GROUP, -200))
            tg.save_state(st)
        self.assertEqual(tg.load_state()["polls"][poll_id]["chat_id"], -200)
