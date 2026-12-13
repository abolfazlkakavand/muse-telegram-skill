"""Phase 4 item 2: hard guard — never rotate without the owner's confirmation."""
from test_telegram import tg, msg
from test_watch import W


class TestRotationGuard(W):
    def _session_id(self):
        _, res, _ = self.run_cli("session", "status")
        return res["session"]["id"]

    def test_rotate_begin_refused_without_confirmation(self):
        sid = self._session_id()
        code, _, err = self.run_cli("session", "rotate-begin")
        self.assertEqual(code, 3)
        self.assertIn("not confirmed", err["error"])
        self.assertIn("confirm-rotate", err["hint"])
        # The guidance must not name the test-only bypass.
        self.assertNotIn("set-rotation-prompt", err["hint"])
        self.assertEqual(self._session_id(), sid)

    def test_rotate_begin_allowed_after_confirmation(self):
        self.run_cli("session", "set-rotation-prompt", "--state", "confirmed")
        code, res, _ = self.run_cli("session", "rotate-begin")
        self.assertEqual(code, 0)
        self.assertFalse(res["watchman_still_running"])

    def _deliver_owner_message(self, text, uid=10, **extra):
        self.fake.updates.append(msg(uid, 111, text, **extra))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        return res

    def test_confirm_rotate_accepts_owner_message_by_update_id(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt", "--state", "warned")
        self._deliver_owner_message("عوض کن")
        code, res, _ = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "10")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["state"], "confirmed")
        self.assertEqual(self.run_cli("session", "rotate-begin")[0], 0)

    def test_confirm_rotate_accepts_owner_message_by_telegram_message_id(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt", "--state", "warned")
        self._deliver_owner_message("عوض کن", uid=10, message_id=777)
        code, res, _ = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "777")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["state"], "confirmed")

    def test_confirm_rotate_records_memory_mode(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt", "--state", "warned")
        self._deliver_owner_message("عوض کن")
        code, res, _ = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "10",
                                    "--memory-mode", "main")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["memory_mode"], "main")

    def test_confirm_rotate_rejects_unknown_message_id(self):
        self.pair()
        code, _, err = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "9999")
        self.assertEqual(code, 3)
        self.assertIn("not in the inbox", err["error"])

    def test_confirm_rotate_rejects_after_ack(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt", "--state", "warned")
        self._deliver_owner_message("عوض کن")
        self.run_cli("ack", "--ids", "10")
        code, _, err = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "10")
        self.assertEqual(code, 3)
        self.assertIn("not in the inbox", err["error"])

    def test_confirm_rotate_rejects_non_owner_message(self):
        self.pair()
        delivered = {"10": {"msg": {"update_id": 10, "chat_id": 111,
                                    "chat_type": "private", "message_id": 10,
                                    "from": {"id": 999, "first_name": "Ali"},
                                    "from_owner": False, "text": "عوض کن"},
                            "n": 0, "until": 0}}
        self.put_state(delivered=delivered)
        code, _, err = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "10")
        self.assertEqual(code, 3)
        self.assertIn("only the owner", err["error"])

    def test_confirm_rotate_rejects_group_message(self):
        self.pair()
        delivered = {"10": {"msg": {"update_id": 10, "chat_id": -100,
                                    "chat_type": "supergroup", "message_id": 10,
                                    "from": {"id": 111, "first_name": "Ali"},
                                    "from_owner": True, "text": "عوض کن"},
                            "n": 0, "until": 0}}
        self.put_state(delivered=delivered)
        code, _, err = self.run_cli("session", "confirm-rotate",
                                    "--message-id", "10")
        self.assertEqual(code, 3)
        self.assertIn("private chat", err["error"])

    def test_set_memory_choice_records_mode_and_confirms(self):
        self.pair()
        self.run_cli("session", "set-rotation-prompt",
                     "--state", "asked_memory")
        self._deliver_owner_message("خلاصه کامل")
        code, res, _ = self.run_cli("session", "set-memory-choice",
                                    "--mode", "summary", "--message-id", "10")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["state"], "confirmed")
        self.assertEqual(res["rotation_prompt"]["memory_mode"], "summary")
        self.assertEqual(self.run_cli("session", "rotate-begin")[0], 0)

    def test_set_memory_choice_requires_mode_and_message_id(self):
        self.pair()
        code, _, err = self.run_cli("session", "set-memory-choice",
                                    "--mode", "main")
        self.assertEqual(code, 2)
        code, _, err = self.run_cli("session", "set-memory-choice",
                                    "--message-id", "10")
        self.assertEqual(code, 2)

    def test_new_command_confirms_rotation(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "/new"))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"))
        self.assertEqual(res["messages"][0].get("owner_command"), "new")
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "confirmed")
        self.assertEqual(self.run_cli("session", "rotate-begin")[0], 0)

    def test_deliver_next_warns_when_rotation_unconfirmed(self):
        self.pair()
        self.put_state(session={"id": "s", "started": "", "handled": 49,
                                "rotating_until": 0})
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_rotate"])
        self.assertIn("Rotation unconfirmed", res["next"])
        self.assertIn("do not rotate", res["next"])

    def test_deliver_next_silent_when_rotation_confirmed(self):
        self.pair()
        self.put_state(session={"id": "s", "started": "", "handled": 49,
                                "rotating_until": 0})
        self.run_cli("session", "set-rotation-prompt", "--state", "confirmed")
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_rotate"])
        self.assertNotIn("unconfirmed", res["next"])
