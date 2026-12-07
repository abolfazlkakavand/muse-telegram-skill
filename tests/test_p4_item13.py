"""Phase 4 item 13: adaptive batching in _step (text 1s, media 2s, cap 5s)."""
import contextlib
import io
import unittest
from unittest import mock

from test_telegram import Base, tg, msg
from test_watch import W


class TestAdaptiveBatching(W):
    def test_config_defaults_and_rules(self):
        self.assertEqual(tg.DEFAULT_CONFIG["batch_wait"], 0)
        self.assertEqual(tg.DEFAULT_CONFIG["batch_wait_text"], 1)
        self.assertEqual(tg.DEFAULT_CONFIG["batch_wait_media"], 2)
        self.assertEqual(tg.CONFIG_RULES["batch_wait_text"], (0, 10))
        self.assertEqual(tg.CONFIG_RULES["batch_wait_media"], (0, 10))
        code, res, _ = self.run_cli("config", "show")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["config"]["batch_wait"], 0)
        self.assertEqual(res["config"]["batch_wait_text"], 1)
        self.assertEqual(res["config"]["batch_wait_media"], 2)

    def test_config_set_validates_range(self):
        code, res, _ = self.run_cli("config", "set", "batch_wait_text", "0")
        self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("config", "set", "batch_wait_media", "10")
        self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("config", "set", "batch_wait_text", "11")
        self.assertNotEqual(code, 0)
        code, res, _ = self.run_cli("config", "set", "batch_wait_media", "-1")
        self.assertNotEqual(code, 0)

    def test_is_media_message(self):
        self.assertFalse(tg._is_media_message({"text": "hello"}))
        self.assertFalse(tg._is_media_message({"text": "x" * 3500}))
        self.assertTrue(tg._is_media_message({"text": "x" * 3501}))
        self.assertTrue(tg._is_media_message(
            {"text": "pic", "media_group_id": "g1"}))
        self.assertTrue(tg._is_media_message(
            {"text": "fwd", "forward_origin": {"type": "user"}}))
        self.assertTrue(tg._is_media_message(
            {"text": "", "attachments": [{"type": "photo"}]}))

    def test_batch_wait_seconds(self):
        st = tg._blank_state()
        # Default cap is 0: no waiting at all unless the owner raises it.
        self.assertEqual(tg._batch_wait_seconds(st, [{"text": "hi"}]), 0)
        self.assertEqual(tg._batch_wait_seconds(
            st, [{"text": "hi", "media_group_id": "g1"}]), 0)
        self.assertEqual(tg._batch_wait_seconds(
            st, [{"text": "hi"}, {"text": "x" * 4000}]), 0)
        st["config"] = {"batch_wait": 1}
        self.assertEqual(tg._batch_wait_seconds(
            st, [{"text": "hi", "media_group_id": "g1"}]), 1)
        st["config"] = {"batch_wait": 0}
        self.assertEqual(tg._batch_wait_seconds(st, [{"text": "hi"}]), 0)
        st["config"] = {"batch_wait_text": 0}
        self.assertEqual(tg._batch_wait_seconds(st, [{"text": "hi"}]), 0)

    def _step_with_fetch(self, updates, fetch_returns=None):
        """Run _step with _fetch stubbed; return the recorded wait values."""
        waits = []

        def fake_fetch(wait, **kw):
            waits.append(wait)
            return fetch_returns if fetch_returns is not None else []

        with mock.patch.object(tg, "_fetch", fake_fetch):
            with contextlib.redirect_stdout(io.StringIO()):
                tg._step(updates)
        return waits

    def test_step_uses_text_wait_for_plain_text(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        waits = self._step_with_fetch([msg(10, 111, "hello")])
        self.assertEqual(waits, [1])

    def test_step_uses_media_wait_for_album_member(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        waits = self._step_with_fetch(
            [msg(10, 111, "pic", media_group_id="album1")])
        self.assertEqual(waits, [2])

    def test_step_uses_media_wait_for_forward(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        waits = self._step_with_fetch([msg(
            10, 111, "fwd",
            forward_origin={"type": "user",
                            "sender_user": {"id": 5, "first_name": "X"},
                            "date": 1700000000})])
        self.assertEqual(waits, [2])

    def test_step_skips_batching_when_text_wait_is_zero(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait_text", "0")
        waits = self._step_with_fetch([msg(10, 111, "hello")])
        self.assertEqual(waits, [])

    def test_step_total_cap_five_seconds(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        times = [1000.0, 1004.5, 1005.5]

        def fake_monotonic():
            return times.pop(0) if times else 1006.0

        with mock.patch.object(tg.time, "monotonic", fake_monotonic):
            waits = self._step_with_fetch([msg(10, 111, "hello")],
                                          fetch_returns=[msg(11, 111, "two")])
        # First fetch waited 1s; the second would pass the 5s cap, so it stops.
        self.assertEqual(waits, [1])

    def test_album_arriving_in_two_fetches_is_delivered_together(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        self.fake.script = [
            [msg(10, 111, "a", media_group_id="g9")],
            [msg(11, 111, "b", media_group_id="g9")],
        ]
        _, res, _ = self.watch()
        self.assertEqual((res["count"], res["ack_upto"]), (2, 11))
        self.assertEqual(res["ack_ids"], [10, 11])

    def test_long_split_text_is_delivered_together(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        self.fake.script = [
            [msg(10, 111, "x" * 3600)],
            [msg(11, 111, "y" * 3600)],
        ]
        _, res, _ = self.watch()
        self.assertEqual((res["count"], res["ack_upto"]), (2, 11))


class TestAdaptiveBatchingDocs(Base):
    def test_skill_and_readme_document_adaptive_batching(self):
        with open("connectors/telegram/SKILL.md", encoding="utf-8") as fh:
            skill = fh.read()
        self.assertIn("batch_wait_text", skill)
        self.assertIn("batch_wait_media", skill)
        with open("README.md", encoding="utf-8") as fh:
            readme = fh.read()
        self.assertIn("batch_wait_text", readme)
        self.assertIn("batch_wait_media", readme)


if __name__ == "__main__":
    unittest.main()
