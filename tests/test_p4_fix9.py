"""Phase 4 final fix pass: /new guard, single-photo watch wait, FIFO/pending."""
import contextlib
import io
import unittest
from unittest import mock

from test_telegram import Base, tg, msg
from test_watch import W
from test_c3_groups_followups import member_update


class TestNewCommandGuard(W):
    def test_new_from_non_owner_does_not_confirm(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "/new", sender=999))
        self.watch()
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "none")
        code, _, _ = self.run_cli("session", "rotate-begin")
        self.assertNotEqual(code, 0)

    def test_new_from_group_does_not_confirm(self):
        self.pair()
        self.fake.updates.append(member_update(10, -100500, 111, "left",
                                               "member", title="Dev"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.fake.updates.append(msg(11, -100500, "/new", sender=111))
        self.watch()
        st = tg.load_state()
        self.assertEqual(st["rotation_prompt"]["state"], "none")
        code, _, _ = self.run_cli("session", "rotate-begin")
        self.assertNotEqual(code, 0)


class TestSinglePhotoWatchWait(W):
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

    def test_single_photo_through_watch_expects_two_second_wait(self):
        self.pair()
        self.run_cli("config", "set", "batch_wait", "5")
        photo = [{"file_id": "p1", "file_size": 5000,
                  "width": 100, "height": 100}]
        waits = self._step_with_fetch(
            [msg(10, 111, "", photo=photo, caption="a photo")])
        self.assertEqual(waits, [2])
        st = tg.load_state()
        dm = st["delivered"]["10"]["msg"]
        # The real key name on the watch path is "attachments".
        self.assertIn("attachments", dm)
        self.assertEqual(dm["attachments"][0]["type"], "photo")
        self.assertEqual(dm["attachments"][0]["file_id"], "p1")


class TestFifoAndPending(Base):
    def test_fifo_evicts_only_oldest_and_pending_has_no_duplicates(self):
        for i in range(101):
            code, res, _ = self.run_cli("memory", "note", "add",
                                        "--text", f"note {i}", "--quote", "q")
            self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(code, 0, res)
        ids = [e["id"] for e in res["entries"]]
        self.assertEqual(len(ids), 100)
        self.assertEqual(len(set(ids)), 100)
        self.assertEqual(ids, list(range(2, 102)))

    def test_pending_returns_each_unrefreshed_entry_once(self):
        for text in ("one", "two", "three"):
            code, res, _ = self.run_cli("memory", "note", "add",
                                        "--text", text, "--quote", "q")
            self.assertEqual(code, 0, res)
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(code, 0, res)
        self.assertEqual([e["id"] for e in res["entries"]], [1, 2, 3])
        self.assertEqual([e["text"] for e in res["entries"]],
                         ["one", "two", "three"])


if __name__ == "__main__":
    unittest.main()
