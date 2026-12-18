"""v3.9.58 explicit server fetch-send fast path (owner stage 1).

«با سرور بگیر و بفرست» must go straight to fetch-send: no
read_references, no browser/web search/local download/delegation,
status label exactly «سرور فایل را دانلود و ارسال می‌کند».
"""
import os
import unittest

from test_telegram import tg, msg
from test_watch import W

OWNER = 111
HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.join(HERE, "..", "connectors", "telegram")


def owner_msg(text, **kw):
    m = {"update_id": 10, "chat_id": OWNER, "chat_type": "private",
         "from_owner": True, "text": text}
    m.update(kw)
    return m


class TestDetector(unittest.TestCase):
    def test_explicit_variants(self):
        for text in (
                "با سرور خودم بگیر و بفرست",
                "با سرور دریافت کن و بعد بفرست",
                "آخرین پت‌ان‌جی رو با سرور دانلود کن و ارسال کن",
                "از سرورم بگیرش و بفرستش",
                "fetch-send with my server download and send"):
            self.assertTrue(tg._server_fetch_request(owner_msg(text)),
                            text)
            self.assertEqual(tg._work_label(owner_msg(text)),
                             tg.SERVER_FETCH_LABEL, text)

    def test_not_server_fetch(self):
        for text in ("با سرور مشکل دارم", "سرور رو بررسی کن",
                     "اینو دانلود کن و بفرست", "سلام"):
            self.assertFalse(tg._server_fetch_request(owner_msg(text)),
                             text)
        self.assertFalse(tg._server_fetch_request(
            owner_msg("با سرور بگیر و بفرست", from_owner=False)))
        self.assertFalse(tg._server_fetch_request(
            owner_msg("با سرور بگیر و بفرست", chat_type="supergroup")))
        self.assertFalse(tg._server_fetch_request(owner_msg(
            "با سرور بگیر و بفرست",
            forward_origin={"type": "channel"})))

    def test_status_text_exact_label(self):
        rec = {"label": tg.SERVER_FETCH_LABEL, "started_at": 0,
               "state": "running"}
        text = tg._status_text(rec, now=5)
        self.assertIn("⏳ سرور فایل را دانلود و ارسال می‌کند…", text)
        self.assertNotIn("میوز داره سرور", text)

    def test_skill_md_rule(self):
        with open(os.path.join(SKILL_DIR, "SKILL.md"),
                  encoding="utf-8") as fh:
            skill = fh.read()
        self.assertIn("server_fetch_fast_path", skill)
        self.assertIn("سرور فایل را دانلود و ارسال می‌کند", skill)


class TestWake(W):
    def deliver(self, text, uid=10):
        self.pair()
        self.fake.updates.append(msg(uid, OWNER, text))
        code, res, _ = self.watch()
        self.assertEqual((code, res["event"]), (0, "messages"), res)
        return res

    def test_fast_path_wake(self):
        res = self.deliver(
            "آخرین نسخه رو با سرور خودم بگیر و بفرست "
            "https://example.com/app.apk")
        self.assertTrue(res.get("server_fetch_fast_path"), res)
        self.assertNotIn("read_references", res)
        self.assertIn("SERVER FETCH-SEND FAST PATH", res["next"])
        self.assertIn("fetch-send", res["next"])
        self.assertIn("FORBIDDEN", res["next"])
        self.assertIn("browser, web search", res["next"])
        self.assertIn("--label 'سرور فایل را دانلود و ارسال می‌کند'",
                      res["next"])
        rec = tg.load_state()["live_statuses"]["10:work"]
        self.assertEqual(rec["label"], tg.SERVER_FETCH_LABEL)

    def test_plain_download_stays_work(self):
        res = self.deliver("اینو دانلود کن https://example.com/a.apk")
        self.assertNotIn("server_fetch_fast_path", res)
        self.assertEqual(res.get("read_references"),
                         ["references/tasks.md"])


if __name__ == "__main__":
    unittest.main()
