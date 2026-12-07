"""Phase 4 item 17: latency measurement (arrived_at, deliver/ack durations,
watchman gap, median/p95 in status from events.log)."""
import json
import os
import unittest

from test_telegram import tg, msg
from test_watch import W


def _events(tmp):
    path = os.path.join(tmp, "state", "events.log")
    out = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line:
                    out.append(json.loads(line))
    return out


class TestLatencyMeasurement(W):
    def test_median_and_p95_helpers(self):
        self.assertIsNone(tg._median([]))
        self.assertIsNone(tg._percentile95([]))
        self.assertEqual(tg._median([5]), 5)
        self.assertEqual(tg._median([1, 2, 3]), 2)
        self.assertEqual(tg._median([1, 2, 3, 4]), 2.5)
        self.assertEqual(tg._percentile95([5]), 5)
        self.assertEqual(tg._percentile95(list(range(1, 21))), 19)
        self.assertEqual(tg._percentile95(list(range(1, 101))), 95)

    def test_arrived_at_is_stored_on_apply(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.run_cli("poll")
        self.assertEqual(res["count"], 1)
        d = tg.load_state()["delivered"]["10"]
        self.assertIsInstance(d.get("arrived_at"), float)
        self.assertGreater(d["arrived_at"], 0)

    def test_normalize_drops_bad_arrived_at(self):
        st = tg._normalize_state(
            {"delivered": {"10": {"msg": {"chat_id": 111}, "n": 0, "until": 0,
                                  "arrived_at": "soon"}}})
        self.assertNotIn("arrived_at", st["delivered"]["10"])
        st = tg._normalize_state(
            {"delivered": {"10": {"msg": {"chat_id": 111}, "n": 0, "until": 0,
                                  "arrived_at": 1700000000.5}}})
        self.assertEqual(st["delivered"]["10"]["arrived_at"], 1700000000.5)

    def test_deliver_event_records_arrival_to_deliver(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hello"))
        _, res, _ = self.watch()
        self.assertEqual(res["event"], "messages")
        evs = [e for e in _events(self.tmp) if e["event"] == "deliver"]
        self.assertEqual(len(evs), 1)
        durs = evs[0].get("arrival_to_deliver_s")
        self.assertEqual(len(durs), 1)
        self.assertIsInstance(durs[0], (int, float))
        self.assertGreaterEqual(durs[0], 0)

    def test_ack_event_records_deliver_to_ack(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hello"))
        self.watch()
        _, res, _ = self.run_cli("ack", "--upto", "10")
        self.assertEqual(res["acked"], 1)
        evs = [e for e in _events(self.tmp) if e["event"] == "ack"]
        self.assertEqual(len(evs), 1)
        durs = evs[0].get("deliver_to_ack_s")
        self.assertEqual(len(durs), 1)
        self.assertIsInstance(durs[0], (int, float))
        self.assertGreaterEqual(durs[0], 0)

    def test_watch_start_records_gap(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hello"))
        self.watch()
        evs = [e for e in _events(self.tmp) if e["event"] == "watch_start"]
        self.assertEqual(len(evs), 1)
        # First start: no heartbeat file yet, so no gap.
        self.assertIsNone(evs[0].get("gap_s"))
        # Second start: a heartbeat exists, so the gap is a number >= 0.
        self.fake.updates.append(msg(11, 111, "again"))
        self.watch()
        evs = [e for e in _events(self.tmp) if e["event"] == "watch_start"]
        self.assertEqual(len(evs), 2)
        self.assertIsInstance(evs[1].get("gap_s"), int)
        self.assertGreaterEqual(evs[1]["gap_s"], 0)

    def test_status_shows_latency_from_events_log(self):
        self.pair()
        self.fake.updates.append(msg(10, 111, "hello"))
        self.watch()
        self.run_cli("ack", "--upto", "10")
        code, res, _ = self.run_cli("status")
        self.assertEqual(code, 0, res)
        lat = res["latency"]
        self.assertEqual(lat["arrival_to_deliver"]["samples"], 1)
        self.assertEqual(lat["deliver_to_ack"]["samples"], 1)
        self.assertIsInstance(lat["arrival_to_deliver"]["median_s"], float)
        self.assertIsInstance(lat["arrival_to_deliver"]["p95_s"], float)
        self.assertIsInstance(lat["deliver_to_ack"]["median_s"], float)
        self.assertIsInstance(lat["deliver_to_ack"]["p95_s"], float)
        text = tg.status_text(res)
        self.assertIn("Latency arrival→deliver: median", text)
        self.assertIn("Latency deliver→ack: median", text)

    def test_status_latency_empty_when_no_samples(self):
        code, res, _ = self.run_cli("status")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["latency"]["arrival_to_deliver"]["samples"], 0)
        self.assertIsNone(res["latency"]["arrival_to_deliver"]["median_s"])
        self.assertIsNone(res["latency"]["arrival_to_deliver"]["p95_s"])
        self.assertNotIn("Latency", tg.status_text(res))


if __name__ == "__main__":
    unittest.main()
