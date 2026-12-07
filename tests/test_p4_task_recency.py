"""Phase 4 /task: hide stale 'active' threads (recency filter).

The platform never flips finished work to `finished`, so threads with
status = 'active' pile up for days after their work ended (verified live
2026-12-05: 11 of 12 'active' threads were dead, last action Nov 26-Dec 4,
while only the live Telegram session had fresh actions). /task therefore
shows a thread ONLY if its most recent action is within the last 8 hours
(28800 seconds) of now; last real activity is the truth.

The SKILL.md query is Postgres (schema-qualified, `::timestamptz`,
`now() - interval '8 hours'`). The executable test below runs the same
query shape — same JOIN / GROUP BY / HAVING structure, same status filter
— against an in-memory SQLite database seeded with fixture threads, with
the 8-hour threshold passed in as an ISO parameter (all fixture times are
Z-normalised ISO strings, so lexicographic comparison is chronological).
"""
import os
import sqlite3
import unittest
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Fixed "now" so the fixtures are deterministic, not time-of-run dependent.
NOW = datetime(2026, 12, 5, 12, 0, 0, tzinfo=timezone.utc)
WINDOW = timedelta(hours=8)

# Same shape as the SKILL.md Postgres query; the threshold is a parameter
# because SQLite has no `now() - interval` spelling.
RECENCY_QUERY = """
SELECT t.activity_thread_id, t.name,
       MAX(a.created_at) AS last_action_at
FROM activity_monitor_threads t
LEFT JOIN activity_monitor_thread_actions a
  ON a.activity_thread_id = t.activity_thread_id
WHERE t.status = 'active'
GROUP BY t.activity_thread_id, t.name
HAVING MAX(a.created_at) >= ?
ORDER BY last_action_at DESC
"""


def _iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


class TestTaskRecencyFilter(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.executescript("""
            CREATE TABLE activity_monitor_threads (
                activity_thread_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                subtitle TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL);
            CREATE TABLE activity_monitor_thread_actions (
                action_id TEXT PRIMARY KEY,
                activity_thread_id TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL);
        """)
        threads = [
            # (id, name, subtitle, status, created_at)
            ("live-session", "Send Telegram alerts and tasks",
             "Live Telegram session", "active",
             _iso(NOW - timedelta(minutes=14))),
            ("recent-worker", "Recent worker", "Working", "active",
             _iso(NOW - timedelta(hours=3))),
            ("stale-worker", "Stale worker", "Went quiet", "active",
             _iso(NOW - timedelta(hours=5))),
            ("dead-week", "Start Telegram watch", "Old watch start", "active",
             _iso(NOW - timedelta(days=9))),
            ("no-actions", "No actions at all", "Never acted", "active",
             _iso(NOW - timedelta(minutes=30))),
            ("finished-recent", "Finished but recent", "Done", "finished",
             _iso(NOW - timedelta(minutes=10))),
            ("finished-old", "Finished long ago", "Done", "finished",
             _iso(NOW - timedelta(days=5))),
        ]
        self.db.executemany(
            "INSERT INTO activity_monitor_threads VALUES (?,?,?,?,?)", threads)
        actions = [
            # (id, thread_id, title, status, created_at)
            ("a1", "live-session", "Watch poll", "running",
             _iso(NOW - timedelta(minutes=1))),
            ("a2", "live-session", "Sent reply", "success",
             _iso(NOW - timedelta(minutes=60))),
            ("a3", "recent-worker", "Did work", "success",
             _iso(NOW - timedelta(minutes=479))),
            ("a4", "stale-worker", "Did work", "success",
             _iso(NOW - timedelta(minutes=541))),
            ("a5", "dead-week", "Did work", "success",
             _iso(NOW - timedelta(days=9))),
            ("a6", "finished-recent", "Did work", "success",
             _iso(NOW - timedelta(minutes=5))),
            ("a7", "finished-old", "Did work", "success",
             _iso(NOW - timedelta(days=5))),
        ]
        self.db.executemany(
            "INSERT INTO activity_monitor_thread_actions VALUES (?,?,?,?,?)",
            actions)

    def tearDown(self):
        self.db.close()

    def _shown(self):
        threshold = _iso(NOW - WINDOW)
        return self.db.execute(RECENCY_QUERY, (threshold,)).fetchall()

    def test_stale_active_thread_is_hidden(self):
        names = [row[1] for row in self._shown()]
        self.assertNotIn("Stale worker", names)      # last action 541 min ago
        self.assertNotIn("Start Telegram watch", names)  # last action 9 days ago

    def test_active_thread_with_no_actions_is_hidden(self):
        names = [row[1] for row in self._shown()]
        self.assertNotIn("No actions at all", names)

    def test_recent_active_thread_is_shown(self):
        rows = self._shown()
        names = [row[1] for row in rows]
        # The answering thread itself: fresh action 1 minute ago.
        self.assertIn("Send Telegram alerts and tasks", names)
        # Just inside the 8-hour window (479 minutes).
        self.assertIn("Recent worker", names)
        # Newest first by last action: the live session acted most recently.
        self.assertEqual(names[0], "Send Telegram alerts and tasks")

    def test_header_count_matches_shown_set_only(self):
        rows = self._shown()
        self.assertEqual(len(rows), 2)
        header = "تسک‌های فعال (%d):" % len(rows)
        self.assertEqual(header, "تسک‌های فعال (2):")
        # The raw count of status = 'active' rows is 5; the header must
        # never use it.
        raw_active = self.db.execute(
            "SELECT COUNT(*) FROM activity_monitor_threads"
            " WHERE status = 'active'").fetchone()[0]
        self.assertEqual(raw_active, 5)
        self.assertNotEqual(len(rows), raw_active)

    def test_finished_thread_is_hidden_even_with_recent_action(self):
        names = [row[1] for row in self._shown()]
        self.assertNotIn("Finished but recent", names)
        self.assertNotIn("Finished long ago", names)


class TestTaskRecencyRuleDocumented(unittest.TestCase):
    def test_skill_documents_recency_rule(self):
        with open(os.path.join(ROOT, "connectors", "telegram", "SKILL.md"),
                  encoding="utf-8") as fh:
            skill = fh.read()
        for needle in (
                "Recency rule",
                "within the last 8 hours (28800 seconds)",
                "last real activity is the truth",
                "activity_monitor_thread_actions",
                "MAX(a.created_at)",
                "now() - interval '8 hours'",
                "never the raw count of `status = 'active'` rows",
                "A thread with no actions at all has no evidence of activity",
                "always has a fresh action, so it stays visible"):
            self.assertIn(needle, skill, needle)


if __name__ == "__main__":
    unittest.main()
