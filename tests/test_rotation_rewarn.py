"""Rotation warning re-reminder (owner report 2026-12-12).

Live bug: the heavy-chat warning appeared a few times, the owner tapped
remind-later, then it never warned again. Live state was
rotation_prompt={state:'warned', remind_at_handled:None} with handled=269
and rotate_after=50: once state is 'warned', should_warn was false
forever, so a missed/dismissed warning (or a later-tap on an older
warning message, whose prompt_id no longer matched and was silently
dropped) silenced rotation for good.

Fix: warned_at_handled tracks when the warning was shown; an unanswered
warning re-warns after max(10, rotate_after//2) further handled
messages; legacy warned state without the field re-warns at once; stale
later/snooze taps still snooze (change stays strict).
"""
from test_telegram import tg, msg
from test_watch import W
from test_c1_callbacks_menu import cb_update


class TestRotationRewarn(W):
    def _set(self, handled, rp=None, config=None):
        kw = {"session": {"id": "s", "started": "", "handled": handled,
                          "rotating_until": 0}}
        if rp is not None:
            kw["rotation_prompt"] = rp
        if config is not None:
            kw["config"] = config
        self.put_state(**kw)

    def _warned(self, at, pid="abc12345"):
        return {"state": "warned", "remind_at_handled": None,
                "memory_mode": None, "prompt_id": pid,
                "warned_at_handled": at}

    def _deliver(self, uid):
        self.fake.updates.append(msg(uid, 111, "hello"))
        _, res, _ = self.watch()
        return res["session"].get("should_warn", False)

    def test_warned_rewarns_after_interval_not_before(self):
        self.pair()
        # Warned at handled 50; interval is 25 (half of rotate_after=50).
        self._set(73, self._warned(50))
        self.assertFalse(self._deliver(10))   # projected 74 < 75
        self._set(74, self._warned(50))
        self.assertTrue(self._deliver(11))    # projected 75 >= 75

    def test_set_warned_records_warned_at_handled(self):
        self.pair()
        self._set(50)
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "warned")
        self.assertEqual(code, 0)
        self.assertEqual(res["rotation_prompt"]["warned_at_handled"], 50)
        self.assertTrue(res["prompt_id"])

    def test_legacy_warned_without_warn_count_rewarns_at_once(self):
        self.pair()
        # Exact live shape: warned, no warned_at_handled, handled >> limit.
        self._set(269, {"state": "warned", "remind_at_handled": None,
                        "memory_mode": None, "prompt_id": "ce5ef6c0"})
        self.assertTrue(self._deliver(10))

    def test_snooze_rewarns_at_remind_and_again_after_second_snooze(self):
        self.pair()
        self._set(50, self._warned(50))
        self.fake.updates.append(cb_update(10, 111, "rot:snooze:abc12345"))
        self.watch()
        rp = tg.load_state()["rotation_prompt"]
        self.assertEqual((rp["state"], rp["remind_at_handled"]),
                         ("snoozed", 70))
        self._set(68, rp)
        self.assertFalse(self._deliver(11))   # projected 69 < 70
        self._set(69, rp)
        self.assertTrue(self._deliver(12))    # projected 70 >= 70
        # Agent re-warns, owner snoozes again: remind moves to 90.
        self._set(70, self._warned(70, pid="def67890"))
        self.fake.updates.append(cb_update(13, 111, "rot:snooze:def67890"))
        self.watch()
        rp = tg.load_state()["rotation_prompt"]
        self.assertEqual((rp["state"], rp["remind_at_handled"]),
                         ("snoozed", 90))
        self._set(89, rp)
        self.assertTrue(self._deliver(14))

    def test_stale_later_tap_still_snoozes(self):
        self.pair()
        # Warning was re-sent (new prompt_id); owner taps «later» on the
        # OLD warning message. It must snooze, not vanish silently.
        self._set(60, self._warned(55, pid="newprompt"))
        self.fake.updates.append(cb_update(10, 111, "rot:later:oldprompt"))
        self.watch()
        rp = tg.load_state()["rotation_prompt"]
        self.assertEqual((rp["state"], rp["remind_at_handled"]),
                         ("snoozed", 70))

    def test_stale_change_tap_still_rejected(self):
        self.pair()
        self._set(60, self._warned(55, pid="newprompt"))
        self.fake.updates.append(cb_update(10, 111, "rot:change:oldprompt"))
        self.watch()
        self.assertEqual(tg.load_state()["rotation_prompt"]["state"],
                         "warned")

    def test_confirmed_never_warns(self):
        self.pair()
        self._set(500, {"state": "confirmed", "remind_at_handled": None,
                        "memory_mode": None, "prompt_id": None,
                        "warned_at_handled": None})
        self.assertFalse(self._deliver(10))

    def test_rotation_warning_off_suppresses_rewarn(self):
        self.pair()
        self._set(269, {"state": "warned", "remind_at_handled": None,
                        "memory_mode": None, "prompt_id": "ce5ef6c0"},
                  config={"rotation_warning": False})
        self.assertFalse(self._deliver(10))
