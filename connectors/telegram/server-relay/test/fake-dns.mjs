// Minimal UDP DNS server for tests. Answers A queries from a
// per-hostname map; AAAA queries get no-data; unknown names get
// NXDOMAIN. An answer may be a string or an array: arrays are
// consumed in order (first A query -> first entry, second -> second,
// then the last entry repeats) so a test can make DNS change its
// answer between resolutions (TOCTOU).
//
// Why the relay tests need this: the sandbox's DNS maps every public
// hostname to 198.18/15 (its egress NAT range), which the SSRF guard
// now correctly blocks (row 13). Tests must not depend on external
// DNS at all, so the spawned relays are pointed at this server via
// SSRF_DNS_SERVERS and it answers example.com / google.com with
// public addresses.
//
// Sandbox quirk (measured 2026-12-08): this VM blocks unconnected
// UDP sends (dgram send / sendto -> EPERM) but allows send() on a
// connected socket. The reply must also come FROM the server's own
// port, or the resolver ignores it. So each reply is sent from a
// throwaway socket bound to the same port (SO_REUSEPORT — both
// sockets need reusePort) and connected to the client; the main
// socket stays unconnected and keeps receiving from every peer.
import dgram from "node:dgram";

function buildResponse(msg) {
  const id = msg.readUInt16BE(0);
  const qdcount = msg.readUInt16BE(4);
  let off = 12;
  const labels = [];
  while (off < msg.length) {
    const len = msg[off];
    if (len === 0) { off += 1; break; }
    labels.push(msg.subarray(off + 1, off + 1 + len).toString("ascii"));
    off += 1 + len;
  }
  const name = labels.join(".").toLowerCase();
  const qtype = msg.readUInt16BE(off);
  const questionEnd = off + 4;
  return { id, qdcount, name, qtype, question: msg.subarray(12, questionEnd) };
}

export function startFakeDns(answers = {}) {
  const aCounts = new Map(); // name -> A queries seen
  const counts = new Map(); // name -> all queries seen
  // reusePort on the main socket too, or the reply sockets below
  // cannot bind the same port (Linux requires it on every socket).
  const server = dgram.createSocket({ type: "udp4", reusePort: true });
  server.on("message", (msg, rinfo) => {
    try {
      const { id, qdcount, name, qtype, question } = buildResponse(msg);
      counts.set(name, (counts.get(name) || 0) + 1);
      const entry = answers[name];
      // An entry may be a string/array (A answer) or an object
      // { a, aaaaRcode }: aaaaRcode makes AAAA queries fail with that
      // RCODE (2 = SERVFAIL) while A still answers — the row-64 shape
      // (a host with A records but a flaky/absent AAAA answer).
      let addrs = [];
      let rcode = entry === undefined ? 3 : 0; // 3 = NXDOMAIN
      if (entry !== undefined) {
        if (qtype === 1) {
          const aEntry = (typeof entry === "object" && !Array.isArray(entry))
            ? entry.a : entry;
          if (aEntry !== undefined) {
            const n = (aCounts.get(name) || 0) + 1;
            aCounts.set(name, n);
            const list = Array.isArray(aEntry) ? aEntry : [aEntry];
            // A null/undefined element means "no A answer on this
            // query" (row 64 follow-up: a transient DNS failure the
            // guard retries). It is skipped, not sent as an address.
            const picked = list[Math.min(n - 1, list.length - 1)];
            if (picked !== null && picked !== undefined) addrs = [picked];
          }
        } else if (qtype === 28 && typeof entry === "object"
            && !Array.isArray(entry) && Number.isFinite(entry.aaaaRcode)) {
          rcode = entry.aaaaRcode;
        }
      }
      const header = Buffer.alloc(12);
      header.writeUInt16BE(id, 0);
      // 0x8180: response, no error; 0x8183: NXDOMAIN; 0x8182: SERVFAIL.
      header.writeUInt16BE(0x8180 | rcode, 2);
      header.writeUInt16BE(qdcount, 4);
      header.writeUInt16BE(addrs.length, 6);
      header.writeUInt16BE(0, 8);
      header.writeUInt16BE(0, 10);
      const answerParts = [];
      for (const ip of addrs) {
        const octets = ip.split(".").map(Number);
        const rec = Buffer.alloc(16);
        rec.writeUInt16BE(0xc00c, 0); // pointer to the question name
        rec.writeUInt16BE(1, 2); // A
        rec.writeUInt16BE(1, 4); // IN
        rec.writeUInt32BE(60, 6); // TTL
        rec.writeUInt16BE(4, 10); // RDLENGTH
        for (let i = 0; i < 4; i++) rec[12 + i] = octets[i];
        answerParts.push(rec);
      }
      const response = Buffer.concat([header, question, ...answerParts]);
      // Reply from the server's own port via a throwaway socket
      // (see the header comment for why). It lives only for one send.
      const out = dgram.createSocket({ type: "udp4", reusePort: true });
      out.on("error", () => {});
      out.bind(server.address().port, "127.0.0.1", () => {
        out.connect(rinfo.port, rinfo.address, () => {
          out.send(response, () => out.close());
        });
      });
    } catch { /* ignore malformed queries */ }
  });
  return new Promise((resolve) => {
    server.bind(0, "127.0.0.1", () => {
      resolve({
        address: `127.0.0.1:${server.address().port}`,
        queries: (name) => counts.get(String(name).toLowerCase()) || 0,
        aQueries: (name) => aCounts.get(String(name).toLowerCase()) || 0,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// Answers the relay tests use for the hostnames they navigate to.
// The addresses are the names' real public IPs; the guard only
// cares that they are public.
export const PUBLIC_TEST_DNS = {
  "example.com": "93.184.216.34",
  "www.example.com": "93.184.216.34",
  "example.org": "93.184.216.34",
  "www.example.org": "93.184.216.34",
  "example.net": "93.184.216.34",
  "www.example.net": "93.184.216.34",
  "google.com": "142.250.80.4",
  "www.google.com": "142.250.80.4",
};
