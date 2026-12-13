"""Phase 4 follow-up: rotation snooze must never shorten remind_at.

Live bug (2026-12-05): the owner tapped snooze-20 at handled 50 (remind 70),
then an ordinary message was treated as "not now" and the agent ran
`session set-rotation-prompt --state snoozed` with no --remind-at-handled,
which overwrote remind 70 with handled+10 = 60 — so the warning fired again
at handled 60. The CLI path also logged no event, so the overwrite left no
trace. The fix makes remind_at_handled monotonic in the snoozed branch and
logs every snooze set.
"""
import json

from test_telegram import tg
from test_watch import W


def _rotation_events():
    try:
        with open(tg.spath("events.log")) as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return [r for r in out if r.get("event") == "rotation_answer"]


class TestSnoozeNeverShortensRemind(W):
    def _set_handled(self, n):
        self.put_state(session={"id": "s", "started": "", "handled": n,
                                "rotating_until": 0})

    def _snooze(self, *extra):
        code, res, _ = self.run_cli("session", "set-rotation-prompt",
                                    "--state", "snoozed", *extra)
        self.assertEqual(code, 0)
        return res["rotation_prompt"]["remind_at_handled"]

    def test_no_arg_snooze_keeps_later_remind(self):
        self.pair()
        self._set_handled(50)
        self.assertEqual(self._snooze("--remind-at-handled", "70"), 70)
        # A no-arg snooze (handled+10 = 60) must NOT shorten remind 70.
        self.assertEqual(self._snooze(), 70)

    def test_explicit_earlier_remind_keeps_later_remind(self):
        self.pair()
        self._set_handled(50)
        self.assertEqual(self._snooze("--remind-at-handled", "70"), 70)
        self.assertEqual(self._snooze("--remind-at-handled", "65"), 70)

    def test_explicit_later_remind_moves_forward(self):
        self.pair()
        self._set_handled(50)
        self.assertEqual(self._snooze("--remind-at-handled", "70"), 70)
        self.assertEqual(self._snooze("--remind-at-handled", "80"), 80)

    def test_no_arg_snooze_without_existing_remind_defaults_to_handled_plus_10(self):
        self.pair()
        self._set_handled(50)
        self.assertEqual(self._snooze(), 60)

    def test_snooze_set_is_logged_with_old_and_new_remind(self):
        self.pair()
        self._set_handled(50)
        self._snooze("--remind-at-handled", "70")
        self._snooze()
        events = _rotation_events()
        self.assertTrue(events)
        last = events[-1]
        self.assertEqual(last.get("action"), "snoozed")
        self.assertEqual(last.get("remind_at_handled"), 70)
        self.assertEqual(last.get("prev_remind_at_handled"), 70)

    def test_should_warn_uses_monotonic_remind(self):
        from test_telegram import msg
        self.pair()
        self._set_handled(50)
        self._snooze("--remind-at-handled", "70")
        self._snooze()  # no-arg snooze must not shorten 70 to 60
        self._set_handled(59)
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertFalse(res["session"].get("should_warn", False))
        self._set_handled(69)
        self.fake.updates.append(msg(11, 111, "hello again"))
        _, res, _ = self.watch()
        self.assertTrue(res["session"]["should_warn"])
