"""Phase C: group control (feature 7) and Phase B review follow-ups (S1, S2, S3)."""
import json
import os
import subprocess
import sys
import threading
import time
from unittest import mock

from test_telegram import tg, msg
from test_watch import W

_REAL_SLEEP = time.sleep
HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "..", "connectors", "telegram", "bin", "telegram.py")


def member_update(uid, chat_id, actor_id, old_status, new_status, title="Team Group",
                  actor_name="Bob"):
    return {
        "update_id": uid,
        "my_chat_member": {
            "chat": {"id": chat_id, "type": "supergroup", "title": title},
            "from": {"id": actor_id, "first_name": actor_name},
            "date": 1700000000,
            "old_chat_member": {"status": old_status},
            "new_chat_member": {"status": new_status},
        },
    }


def gm_callback(uid, priv_chat, target_group, mode, message_id=105):
    return {
        "update_id": uid,
        "callback_query": {
            "id": f"gm-{uid}",
            "from": {"id": priv_chat, "first_name": "Owner"},
            "message": {
                "message_id": message_id,
                "chat": {"id": priv_chat, "type": "private"},
                "date": 1700000000,
            },
            "data": f"gm:{target_group}:{mode}",
        },
    }


def gr_callback(uid, priv_chat, target_group, choice, message_id=105):
    return {
        "update_id": uid,
        "callback_query": {
            "id": f"gr-{uid}",
            "from": {"id": priv_chat, "first_name": "Owner"},
            "message": {
                "message_id": message_id,
                "chat": {"id": priv_chat, "type": "private"},
                "date": 1700000000,
            },
            "data": f"gr:{target_group}:{choice}",
        },
    }


class TestGroupControl(W):                                 # Feature 7
    def test_owner_adds_bot_auto_pairs_checks_admin_asks_mode_and_promotion_does_not_repeat(self):
        self.pair(chat=42, uid=1)
        s0 = len(self.fake.sent)
        self.fake.updates.append(member_update(10, -100500, 42, "left", "member", title="Dev"))
        self.assertEqual(self.watch()[1]["event"], "idle")

        st = tg.load_state()
        self.assertIn(-100500, st["allowed_chats"])
        self.assertEqual(st["owner_of"]["-100500"], 42)
        self.assertEqual(st["group_mode"]["-100500"], "owner")
        # Owner notified privately with 2-button role question + admin hint (Phase 4 item 19)
        self.assertEqual(len(self.fake.sent), s0 + 1)
        prompt = self.fake.sent[-1]
        self.assertEqual(prompt["chat_id"], 42)
        self.assertIn("admin", prompt["text"].lower())
        kb = prompt["reply_markup"]["inline_keyboard"]
        self.assertEqual([row[0]["callback_data"] for row in kb], [
            "gr:-100500:qa", "gr:-100500:control"])

        # Promoting bot from member -> administrator must NOT re-send the join prompt
        s1 = len(self.fake.sent)
        self.fake.updates.append(member_update(11, -100500, 42, "member", "administrator", title="Dev"))
        self.watch()
        self.assertEqual(len(self.fake.sent), s1)

        # Choosing "answer questions" asks who gets answers (3-button gm: question)
        self.fake.updates.append(gr_callback(12, 42, -100500, "qa", message_id=prompt["chat_id"]))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertEqual(len(self.fake.sent), s1 + 1)
        mode_prompt = self.fake.sent[-1]
        kb = mode_prompt["reply_markup"]["inline_keyboard"]
        self.assertEqual([row[0]["callback_data"] for row in kb], [
            "gm:-100500:owner", "gm:-100500:everyone", "gm:-100500:allowlist"])

        # Clicking inline button sets mode to allowlist with zero Muse wake and clears keyboard
        self.fake.updates.append(gm_callback(13, 42, -100500, "allowlist", message_id=mode_prompt["chat_id"]))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertEqual(tg.load_state()["group_mode"]["-100500"], "allowlist")

    def test_stranger_adds_bot_leaves_immediately_and_notifies_owner(self):
        self.pair(chat=42, uid=1)
        s0 = len(self.fake.sent)
        self.fake.updates.append(member_update(10, -100999, 888, "left", "member",
                                               title="SpamGrp", actor_name="Mallory"))
        self.assertEqual(self.watch()[1]["event"], "idle")
        self.assertNotIn(-100999, tg.load_state()["allowed_chats"])
        left = [b for m, b, _ in self.fake.calls if m == "leaveChat"]
        self.assertEqual(left, [{"chat_id": -100999}])
        self.assertEqual(self.fake.sent[s0]["chat_id"], 42)
        self.assertIn("Mallory", self.fake.sent[s0]["text"])
        self.assertIn("left immediately", self.fake.sent[s0]["text"])

    def test_bot_removed_from_group_clears_settings_and_notifies_owner(self):
        self.pair(chat=42, uid=1)
        self.fake.updates.append(member_update(10, -100500, 42, "left", "member", title="Dev"))
        self.watch()
        self.run_cli("groupmode", "--chat-id", "-100500", "--mode", "allowlist", "--allow", "777")
        s0 = len(self.fake.sent)
        self.fake.updates.append(member_update(11, -100500, 42, "member", "kicked", title="Dev"))
        self.watch()
        st = tg.load_state()
        self.assertNotIn(-100500, st["allowed_chats"])
        self.assertNotIn("-100500", st["group_mode"])
        self.assertNotIn("-100500", st["group_allowlist"])
        self.assertIn("removed from group", self.fake.sent[s0]["text"])

    def test_muse_trigger_allowlist_everyone_album_and_rate_limit(self):
        self.pair(chat=42, uid=1)
        self.pair(chat=-100, uid=2, sender=42)

        # 1. Even owner needs /muse in groups; /muse@otherbot ignored; /MUSE@mybot works
        self.fake.updates += [
            msg(10, -100, "ordinary chat without trigger", sender=42),
            msg(11, -100, "/muse@otherbot hello", sender=42),
        ]
        self.assertEqual(self.watch()[1]["event"], "idle")

        self.fake.updates.append(msg(12, -100, "hey /MUSE@mybot help", sender=42))
        _, r, _ = self.watch()
        self.assertEqual((r["event"], len(r["messages"])), ("messages", 1))
        self.assertTrue(r["messages"][0]["from_owner"])

        # 2. Album keeps sibling photos without /muse in same batch
        self.fake.updates += [
            msg(13, -100, "", caption="/muse check these", sender=42, media_group_id="g1",
                photo=[{"file_id": "A1", "width": 10, "height": 10, "file_size": 5}]),
            msg(14, -100, "", sender=42, media_group_id="g1",
                photo=[{"file_id": "A2", "width": 10, "height": 10, "file_size": 5}]),
        ]
        _, r_alb, _ = self.watch()
        self.assertEqual(r_alb["ack_ids"], [13, 14])

        # 3. Allowlist mode: only numeric IDs allowed, non-owner always from_owner=False
        self.assertEqual(self.run_cli(
            "groupmode", "--chat-id", "-100", "--allow", "@alice")[0], 2)
        code, gm_out, _ = self.run_cli(
            "groupmode", "--chat-id", "-100", "--mode", "allowlist", "--allow", "555")
        self.assertEqual((code, gm_out["mode"], gm_out["allowlist"]), (0, "allowlist", [555]))

        self.fake.updates += [
            msg(15, -100, "/muse from blocked", sender=999),
            msg(16, -100, "/muse from allowed", sender=555),
        ]
        _, r_al, _ = self.watch()
        self.assertEqual([m["update_id"] for m in r_al["messages"]], [16])
        self.assertFalse(r_al["messages"][0]["from_owner"])

        # 4. Everyone mode + hourly rate limit warns once and drops further spam
        self.run_cli("groupmode", "--chat-id", "-100", "--mode", "everyone")
        self.run_cli("config", "set", "group_rate_per_sender", "2")
        s0 = len(self.fake.sent)
        self.fake.updates += [
            msg(20, -100, "/muse one", sender=888),
            msg(21, -100, "/muse two", sender=888),
            msg(22, -100, "/muse three", sender=888),
            msg(23, -100, "/muse four", sender=888),
        ]
        _, r_rl, _ = self.watch()
        self.assertEqual([m["update_id"] for m in r_rl["messages"]], [20, 21])
        warns = [s["text"] for s in self.fake.sent[s0:] if "Rate limit" in s["text"]]
        self.assertEqual(len(warns), 1)

    def test_pair_in_private_chat_releases_legacy_group_held_messages(self):
        # A legacy group: it was paired long ago (so it is in
        # allowed_chats) but before owners were stored, so it has no
        # owner_of entry and the global owners list is empty. Its
        # /muse messages are held, not delivered.
        st = tg.load_state()
        st["allowed_chats"].append(-100500)
        tg.save_state(st)
        self.fake.updates += [
            msg(10, -100500, "/muse help from owner", sender=42),
            msg(11, -100500, "/muse help from stranger", sender=999),
        ]
        self.assertEqual(self.watch()[1]["event"], "idle")
        st = tg.load_state()
        held = [d for d in st["delivered"].values() if d.get("held")]
        self.assertEqual(len(held), 2)
        self.assertEqual(st["owners"], [])
        self.assertNotIn("-100500", st["owner_of"])

        # The owner pairs in their PRIVATE chat (not in the group). The
        # group becomes "known" through the global owners list — and
        # its held queue must be released now, not stuck forever.
        self.pair(chat=111, uid=20, sender=42)
        st = tg.load_state()
        self.assertIn(42, st["owners"])
        held = [d for d in st["delivered"].values() if d.get("held")]
        self.assertEqual(held, [])
        # The owner's own held message is delivered (un-held,
        # from_owner); the stranger's is dropped.
        delivered = st["delivered"]
        self.assertEqual(len(delivered), 1)
        only = next(iter(delivered.values()))
        self.assertEqual(only["msg"]["message_id"], 10)
        self.assertTrue(only["msg"]["from_owner"])
        # The released message is delivered exactly once, and a new
        # group message from the owner is accepted, not held.
        _, r, _ = self.watch()
        self.assertEqual((r["event"], len(r["messages"])), ("messages", 1))
        self.assertEqual(r["messages"][0]["update_id"], 10)
        self.assertTrue(r["messages"][0]["from_owner"])
        self.fake.updates.append(msg(30, -100500, "/muse again", sender=42))
        _, r2, _ = self.watch()
        self.assertEqual((r2["event"], len(r2["messages"])), ("messages", 1))
        self.assertEqual(r2["messages"][0]["update_id"], 30)
        self.assertTrue(r2["messages"][0]["from_owner"])


class TestPhaseBFollowupsS1S2S3(W):                        # Items S1, S2, S3
    def test_s1_stop_terminates_long_polling_watch_quickly_without_sigkill_delay(self):
        stub_dir = os.path.join(self.tmp, "stub_s1")
        os.makedirs(stub_dir, exist_ok=True)
        with open(os.path.join(stub_dir, "sitecustomize.py"), "w") as fh:
            fh.write(
                "import io, json, os, time, urllib.request\n"
                "os.environ['MUSE_TELEGRAM_FAKE_TRANSPORT'] = '1'\n"
                "class _R(io.BytesIO):\n"
                "    def __enter__(self): return self\n"
                "    def __exit__(self, *a): return False\n"
                "def _fake_open(self, req, timeout=None):\n"
                "    u = req.full_url\n"
                "    if u.endswith('/getMe'):\n"
                "        return _R(json.dumps({'ok': True, 'result': {'id': 1, 'username': 'mybot'}}).encode())\n"
                "    if u.endswith('/getUpdates'):\n"
                "        time.sleep(25)\n"
                "        return _R(json.dumps({'ok': True, 'result': []}).encode())\n"
                "    return _R(json.dumps({'ok': True, 'result': True}).encode())\n"
                "urllib.request.OpenerDirector.open = _fake_open\n"
            )
        env = dict(os.environ)
        env["PYTHONPATH"] = stub_dir + os.pathsep + HERE + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        proc = subprocess.Popen(
            [sys.executable, CLI, "watch"], env=env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            pid_path = tg.spath("watchman.pid")
            for _ in range(50):
                if os.path.exists(pid_path):
                    break
                _REAL_SLEEP(0.05)
            self.assertTrue(os.path.exists(pid_path))
            _REAL_SLEEP(0.25)                                # now inside 25s long-poll
            t0 = time.monotonic()
            r = subprocess.run(
                [sys.executable, CLI, "stop"], env=env,
                capture_output=True, text=True, timeout=15)
            elapsed = time.monotonic() - t0
            self.assertEqual(r.returncode, 0, r.stderr)
            body = json.loads(r.stdout)
            self.assertEqual((body["ok"], body["killed_pid"], body["still_running"]),
                             (True, proc.pid, False))
            self.assertLess(elapsed, 3.0, f"stop took too long: {elapsed:.2f}s")
            proc.wait(timeout=3)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()

    def test_s2_corrupt_offset_or_allowed_chats_without_backup_raises_clear_error(self):
        for bad in ({"version": 4, "offset": "bad", "allowed_chats": []},
                    {"version": 4, "offset": 0, "allowed_chats": "oops"}):
            tg._write_json_file(tg.spath("state.json"), bad)
            bak = tg.spath("state.json.bak")
            if os.path.exists(bak):
                os.unlink(bak)
            with self.assertRaises(tg.CliError) as cm:
                tg.load_state()
            self.assertEqual(cm.exception.code, 5)
            self.assertIn("no backup", str(cm.exception))

    def test_s3_watch_lock_error_reports_poll_holder_accurately(self):
        self.pair()
        in_fetch = threading.Event()
        release = threading.Event()
        orig_open = self.fake.open

        def blocking_open(req, timeout):
            if req.full_url.endswith("/getUpdates"):
                in_fetch.set()
                release.wait(timeout=3)
            return orig_open(req, timeout)

        tg._open = blocking_open
        t = threading.Thread(target=lambda: self.run_cli("poll"))
        t.start()
        self.assertTrue(in_fetch.wait(timeout=2))
        try:
            with self.assertRaises(tg.CliError) as cm:
                tg._lock_watch(wait_seconds=0.05)
            self.assertIn("poll", str(cm.exception))
            self.assertNotIn("another watchman", str(cm.exception))
            self.assertEqual(cm.exception.extra.get("lock_holder"), "poll")
        finally:
            release.set()
            t.join(timeout=3)
