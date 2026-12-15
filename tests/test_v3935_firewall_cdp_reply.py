import os, unittest
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def read(r):
    with open(os.path.join(ROOT,r),encoding='utf-8') as f: return f.read()
class FirewallCdpReply(unittest.TestCase):
    def test_established_replies_accepted_before_loopback_drop(self):
        s=read('connectors/telegram/hooks/browser-egress-firewall.sh')
        self.assertIn('ct state established,related accept',s)
        self.assertLess(s.index('ct state established,related accept'),s.index('127.0.0.0/8'))
    def test_hardening_progress_and_timeout(self):
        s=read('connectors/telegram/hooks/browser-relay-hardening.sh')
        self.assertIn('timeout 120 systemctl restart muse-browser-relay.service',s)
        self.assertIn('waiting for relay /health',s)
    def test_version(self):
        self.assertIn('VERSION = "3.9.50"',read('connectors/telegram/bin/telegram.py'))
if __name__=='__main__': unittest.main()
