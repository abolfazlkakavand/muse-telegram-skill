"""Phase 4 item 16: out() prints compact JSON (no indent, nulls kept)."""
import contextlib
import io
import json
import unittest

from test_telegram import Base, tg


def _capture_out(obj):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        tg.out(obj)
    return buf.getvalue()


class TestCompactJson(Base):
    def test_output_is_valid_compact_json(self):
        obj = {"ok": True, "event": "messages", "count": 2}
        raw = _capture_out(obj)
        self.assertEqual(json.loads(raw), obj)
        self.assertEqual(raw.strip(), json.dumps(
            obj, ensure_ascii=False, separators=(",", ":")))
        self.assertNotIn("\n", raw.strip())

    def test_persian_is_not_escaped(self):
        raw = _capture_out({"text": "سلام حاجی"})
        self.assertIn("سلام", raw)
        self.assertNotIn("\\u", raw)

    def test_null_keys_stay_in_output(self):
        raw = _capture_out({"heartbeat_age_s": None, "killed_pid": None,
                            "mime_type": None, "ok": True})
        parsed = json.loads(raw)
        self.assertIn("heartbeat_age_s", parsed)
        self.assertIn("killed_pid", parsed)
        self.assertIn("mime_type", parsed)
        self.assertIsNone(parsed["heartbeat_age_s"])
        self.assertIsNone(parsed["killed_pid"])
        self.assertIsNone(parsed["mime_type"])
        self.assertIn('"heartbeat_age_s":null', raw)
        self.assertIn('"killed_pid":null', raw)
        self.assertIn('"mime_type":null', raw)

    def test_status_output_is_compact_and_has_null_heartbeat(self):
        code, res, _ = self.run_cli("status")
        self.assertEqual(code, 0, res)
        self.assertIsNone(res["watchman"]["heartbeat_age_s"])


if __name__ == "__main__":
    unittest.main()
