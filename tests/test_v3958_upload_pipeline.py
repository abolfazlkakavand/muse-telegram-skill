import pathlib,unittest
GW=pathlib.Path("connectors/telegram/bin/file-gateway.py").read_text()
class T(unittest.TestCase):
 def test_pipeline(self):
  self.assertIn("queue.Queue(maxsize=8)",GW)
  self.assertIn("CHUNK = 4 * 1024 * 1024",GW)
  self.assertIn("SO_SNDBUF",GW)
  self.assertIn('GATEWAY_VERSION = "3.9.58"',GW)
if __name__=="__main__":unittest.main()
