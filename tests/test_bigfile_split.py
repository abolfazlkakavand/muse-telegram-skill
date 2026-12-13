import pathlib, unittest
ROOT = pathlib.Path(__file__).resolve().parents[1]
GW = (ROOT/"connectors/telegram/bin/file-gateway.py").read_text()
TG = (ROOT/"connectors/telegram/bin/telegram.py").read_text()
class BigFile(unittest.TestCase):
    def test_probe_before_download(self):
        self.assertIn("/fetch-probe", GW); self.assertIn("_fetch_probe", GW)
        self.assertIn("over_limit", GW); self.assertIn("split_feasible", GW)
        self.assertIn("_gateway_fetch_probe", TG)
        # probe gate runs before ledger/download in cmd_fetch_send
        seg = TG.split("def cmd_fetch_send")[1]
        self.assertLess(seg.index("_gateway_fetch_probe"), seg.index("_ledger_begin"))
    def test_persian_choices(self):
        for t in ["۱ به چند تکه تبدیل کن✅️","۲ خیر تبدیل نکن❌️","۳ خودم دانلود می‌کنم",
                  "بالای ۲ گیگه","تلگرام اجازهٔ ارسال یک‌تکه‌اش رو نمی‌ده"]:
            self.assertIn(t, TG)
    def test_split_parts_under_cap(self):
        self.assertIn("PART_SIZE = 1900", GW)
        self.assertIn(".part{i+1:03d}", GW)
        self.assertIn("MAX_SPLIT", GW)
        self.assertIn("cmd_bigfile_choice", TG)
        self.assertIn("bigfile-choice", TG)
    def test_no_and_self_no_download(self):
        seg = TG.split("def cmd_bigfile_choice")[1].split("\ndef ")[0]
        self.assertIn('"downloaded": False', seg)
        self.assertIn("لینک مستقیم دانلود", seg)
if __name__ == "__main__":
    unittest.main()
