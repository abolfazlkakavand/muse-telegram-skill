"""Phase 4 item 11: transcript.jsonl + `memory note add`."""
import json
import os
import stat
import unittest

from test_telegram import Base


def _entries(path):
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                out.append(json.loads(line))
    return out


class TestMemoryNoteAdd(Base):
    def _path(self):
        return os.path.join(self.tmp, "state", "transcript.jsonl")

    def _add(self, text="decided X", quote="let us do X", message_id=None):
        argv = ["memory", "note", "add", "--text", text, "--quote", quote]
        if message_id is not None:
            argv += ["--message-id", str(message_id)]
        return self.run_cli(*argv)

    def test_add_creates_entry_with_id_ts_and_owner_chat(self):
        self.pair()  # owner chat 111
        code, res, _ = self._add(message_id=42)
        self.assertEqual(code, 0, res)
        self.assertEqual(res["id"], 1)
        self.assertEqual(res["entries"], 1)
        self.assertEqual(res["dropped"], 0)
        path = self._path()
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        entries = _entries(path)
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry["id"], 1)
        self.assertTrue(entry["ts"])
        self.assertEqual(entry["chat_id"], 111)
        self.assertEqual(entry["message_id"], 42)
        self.assertEqual(entry["text"], "decided X")
        self.assertEqual(entry["quote"], "let us do X")

    def test_add_without_owner_records_null_chat_id(self):
        code, res, _ = self._add()
        self.assertEqual(code, 0, res)
        self.assertIsNone(_entries(self._path())[0]["chat_id"])

    def test_ids_ascend(self):
        code, res, _ = self._add()
        self.assertEqual(res["id"], 1)
        code, res, _ = self._add(text="second")
        self.assertEqual(res["id"], 2)
        self.assertEqual([e["id"] for e in _entries(self._path())], [1, 2])

    def test_duplicate_message_id_rejected(self):
        code, _, _ = self._add(message_id=7)
        self.assertEqual(code, 0)
        code, res, err = self._add(text="again", message_id=7)
        self.assertEqual(code, 2)
        self.assertIn("already has a note", err["error"])
        self.assertEqual(len(_entries(self._path())), 1)

    def test_add_requires_text_and_quote(self):
        code, _, err = self.run_cli("memory", "note", "add", "--quote", "q")
        self.assertEqual(code, 2)
        self.assertIn("--text", err["error"])
        code, _, err = self.run_cli("memory", "note", "add", "--text", "t")
        self.assertEqual(code, 2)
        self.assertIn("--quote", err["error"])
        self.assertFalse(os.path.exists(self._path()))

    def test_note_without_subcommand_rejected(self):
        code, _, err = self.run_cli("memory", "note")
        self.assertEqual(code, 2)

    def test_quote_truncated_to_200_chars(self):
        code, res, _ = self._add(quote="q" * 300)
        self.assertEqual(code, 0, res)
        self.assertEqual(len(_entries(self._path())[0]["quote"]), 200)

    def test_entry_cap_100_keeps_newest(self):
        for i in range(105):
            code, res, _ = self._add(text=f"note {i}")
            self.assertEqual(code, 0, res)
        entries = _entries(self._path())
        self.assertEqual(len(entries), 100)
        self.assertEqual([e["id"] for e in entries],
                         list(range(6, 106)))

    def test_bytes_cap_drops_oldest(self):
        # Each note text is capped at 1000 chars, so 60 of them are needed
        # to pass the 64 KB file cap (20 no longer suffice).
        for i in range(60):
            code, res, _ = self._add(text="x" * 4000)
            self.assertEqual(code, 0, res)
        path = self._path()
        self.assertLessEqual(os.path.getsize(path), 64 * 1024)
        entries = _entries(path)
        self.assertLess(len(entries), 60)
        self.assertGreater(entries[0]["id"], 1)
        self.assertEqual(entries[-1]["id"], 60)

    def test_gitignore_lists_transcript(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, ".gitignore"), encoding="utf-8") as fh:
            self.assertIn("transcript.jsonl", fh.read())


if __name__ == "__main__":
    unittest.main()
