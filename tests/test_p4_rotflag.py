"""Phase 4 follow-up: rotation warning only for side chats.

User's rule: if the Telegram bot is connected to a side chat, warn after 50
messages so the owner can rotate; if connected to the main chat, do NOT warn,
because the main chat summarizes itself. A new config key `rotation_warning`
(default true) gates `should_warn`; the agent sets it false in the main chat
at connect time.
"""
from test_telegram import tg, msg
from test_watch import W


class TestRotationWarningFlag(W):
    def _set_handled(self, n):
        self.put_state(session={"id": "s", "started": "", "handled": n,
                                "rotating_until": 0})

    def _set_flag(self, value):
        return self.run_cli("config", "set", "rotation_warning", value)

    def test_config_set_rotation_warning_roundtrip(self):
        self.pair()
        code, res, _ = self._set_flag("false")
        self.assertEqual(code, 0)
        self.assertIs(res["config"]["rotation_warning"], False)
        code, res, _ = self._set_flag("true")
        self.assertEqual(code, 0)
        self.assertIs(res["config"]["rotation_warning"], True)

    def test_config_set_rotation_warning_rejects_non_bool(self):
        self.pair()
        code, _, err = self._set_flag("maybe")
        self.assertEqual(code, 2)
        self.assertIn("rotation_warning", err["error"])

    def test_flag_false_disables_should_warn(self):
        self.pair()
        self._set_handled(49)
        code, _, _ = self._set_flag("false")
        self.assertEqual(code, 0)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_rotate"])
        self.assertFalse(res["session"].get("should_warn", False))

    def test_flag_default_and_true_keep_should_warn(self):
        self.pair()
        self._set_handled(49)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])
        self._set_handled(49)
        code, _, _ = self._set_flag("true")
        self.assertEqual(code, 0)
        self.fake.updates.append(msg(11, 111, "hello again"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])

    def test_normalize_drops_non_bool_rotation_warning(self):
        st = tg._blank_state()
        st["config"] = {"rotation_warning": "yes"}
        tg._write_json_file(tg.spath("state.json"), st)
        loaded = tg.load_state()
        self.assertNotIn("rotation_warning", loaded["config"])
        self.assertIs(tg.cfg(loaded, "rotation_warning"), True)
        st = tg._blank_state()
        st["config"] = {"rotation_warning": 1}
        tg._write_json_file(tg.spath("state.json"), st)
        loaded = tg.load_state()
        self.assertNotIn("rotation_warning", loaded["config"])
        self.assertIs(tg.cfg(loaded, "rotation_warning"), True)
