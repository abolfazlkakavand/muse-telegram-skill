"""Phase 4 item 12: rebuild memory from notes (pending / mark-refreshed / replace)."""
import io
import json
import os
import unittest
from unittest import mock

from test_telegram import Base, tg


def _entries(path):
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                out.append(json.loads(line))
    return out


class TestMemoryNoteRebuild(Base):
    def _path(self):
        return os.path.join(self.tmp, "state", "transcript.jsonl")

    def _add(self, text="decided X", quote="let us do X"):
        code, res, _ = self.run_cli("memory", "note", "add",
                                    "--text", text, "--quote", quote)
        self.assertEqual(code, 0, res)
        return res["id"]

    def test_refresh_watermark_defaults_to_zero(self):
        self.assertEqual(tg._blank_state()["refresh_watermark"], 0)
        self.assertEqual(tg._normalize_state({})["refresh_watermark"], 0)
        self.assertEqual(tg._normalize_state({"refresh_watermark": 5})
                         ["refresh_watermark"], 5)
        self.assertEqual(tg._normalize_state({"refresh_watermark": -1})
                         ["refresh_watermark"], 0)
        self.assertEqual(tg._normalize_state({"refresh_watermark": "x"})
                         ["refresh_watermark"], 0)

    def test_pending_empty_when_no_notes(self):
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["watermark"], 0)
        self.assertEqual(res["entries"], [])

    def test_pending_lists_only_entries_above_watermark(self):
        self._add(text="one")
        self._add(text="two")
        self._add(text="three")
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual([e["id"] for e in res["entries"]], [1, 2, 3])
        code, res, _ = self.run_cli("memory", "note", "mark-refreshed",
                                    "--upto", "2")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["refresh_watermark"], 2)
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["watermark"], 2)
        self.assertEqual([e["id"] for e in res["entries"]], [3])

    def test_add_after_mark_refreshed_uses_id_above_watermark(self):
        code, res, _ = self.run_cli("memory", "note", "mark-refreshed",
                                    "--upto", "50")
        self.assertEqual(code, 0, res)
        nid = self._add(text="after refresh")
        self.assertEqual(nid, 51)
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(code, 0, res)
        self.assertEqual([e["id"] for e in res["entries"]], [51])

    def test_add_caps_note_text_at_1000_chars(self):
        nid = self._add(text="x" * 1500)
        self.assertEqual(nid, 1)
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(code, 0, res)
        self.assertEqual(len(res["entries"][0]["text"]), 1000)

    def test_mark_refreshed_requires_upto(self):
        code, _, err = self.run_cli("memory", "note", "mark-refreshed")
        self.assertEqual(code, 2)
        self.assertIn("--upto", err["error"])

    def test_mark_refreshed_is_monotonic_and_persists(self):
        self.run_cli("memory", "note", "mark-refreshed", "--upto", "3")
        code, res, _ = self.run_cli("memory", "note", "mark-refreshed",
                                    "--upto", "2")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["refresh_watermark"], 3)
        self.assertEqual(tg.load_state()["refresh_watermark"], 3)

    def test_replace_keeps_ids_and_sets_watermark(self):
        self._add(text="one")
        self._add(text="two")
        self._add(text="three")
        new = [{"id": 10, "ts": "2026-01-01T00:00:00Z", "chat_id": 111,
                "message_id": None, "text": "kept ten", "quote": "ten"},
               {"id": 11, "ts": "2026-01-02T00:00:00Z", "chat_id": 111,
                "message_id": None, "text": "kept eleven", "quote": "eleven"}]
        payload = "\n".join(json.dumps(e) for e in new) + "\n"
        with mock.patch("sys.stdin", io.StringIO(payload)):
            code, res, _ = self.run_cli("memory", "note", "replace")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["entries"], 2)
        self.assertEqual(res["refresh_watermark"], 11)
        self.assertEqual([e["id"] for e in _entries(self._path())], [10, 11])
        self.assertEqual(tg.load_state()["refresh_watermark"], 11)
        code, res, _ = self.run_cli("memory", "note", "pending")
        self.assertEqual(res["entries"], [])

    def test_replace_rejects_empty_stdin(self):
        self._add(text="one")
        with mock.patch("sys.stdin", io.StringIO("")):
            code, _, err = self.run_cli("memory", "note", "replace")
        self.assertEqual(code, 2)
        self.assertIn("needs entries", err["error"])
        self.assertEqual(len(_entries(self._path())), 1)

    def test_replace_rejects_bad_json_and_bad_id(self):
        with mock.patch("sys.stdin", io.StringIO("{not json\n")):
            code, _, err = self.run_cli("memory", "note", "replace")
        self.assertEqual(code, 2)
        with mock.patch("sys.stdin", io.StringIO('{"text": "no id"}\n')):
            code, _, err = self.run_cli("memory", "note", "replace")
        self.assertEqual(code, 2)
        self.assertIn("integer id", err["error"])
        self.assertFalse(os.path.exists(self._path()))


if __name__ == "__main__":
    unittest.main()
