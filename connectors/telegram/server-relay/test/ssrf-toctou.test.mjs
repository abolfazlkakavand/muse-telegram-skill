// Row 9 (SSRF DNS-rebinding TOCTOU): DNS is checked, but the
// connection re-resolves the hostname — so a name that answers
// "public" at check time can answer "private" at connect time.
// This file first PROVES the hole with a fake DNS that flips its
// answer, then proves the fix: the CDP connection is pinned to the
// addresses the check accepted, so it cannot be re-routed.
// The navigation path (Chrome resolves on its own) cannot be pinned;
// see the row-9 note in the report — only the CDP path is closed
// here. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeNavigationUrl, pinnedLookupFor } from "../lib/ssrf.js";
import { startFakeChrome } from "./fake-chrome.mjs";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18762;
const SECRET = "test-secret-1234567890";

let flipDns = null; // answers flipper.test: public, then loopback
let relayDns = null; // answers flipper.test: loopback (for the relay)
let fake = null;
let relay = null;

async function waitForHealth(base, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`relay at ${base} did not come up`);
}

before(async () => {
  flipDns = await startFakeDns({
    "flipper.test": ["93.184.216.34", "127.0.0.1"],
  });
  relayDns = await startFakeDns({
    ...PUBLIC_TEST_DNS,
    "flipper.test": "127.0.0.1",
  });
  fake = await startFakeChrome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-toctou-"));
  relay = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(PORT),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PORT: String(fake.port),
      CHROME_PROFILE: path.join(dir, "profile"),
      SCREENCAST_STALL_MS: "60000",
      SCREENCAST_IDLE_MS: "60000",
      ALLOW_LOCAL_CDP_URL: "1",
      SSRF_DNS_SERVERS: relayDns.address,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relay.stdout.resume();
  relay.stderr.resume();
  await waitForHealth(`http://127.0.0.1:${PORT}`);
});

after(async () => {
  if (relay) relay.kill("SIGTERM");
  if (fake) await fake.close();
  if (flipDns) await flipDns.close();
  if (relayDns) await relayDns.close();
});

const BASE = `http://127.0.0.1:${PORT}`;

// The hole, proven: the same URL is allowed and then blocked,
// depending only on when DNS is asked. A guard whose verdict flips
// between two identical calls cannot be trusted to cover the
// connection that follows the first call.
test("row 9 PROOF: the guard's verdict flips when DNS flips its answer", async () => {
  const servers = [flipDns.address];
  const first = await assertSafeNavigationUrl("https://flipper.test/", { dnsServers: servers });
  assert.equal(first.hostname, "flipper.test");
  await assert.rejects(
    assertSafeNavigationUrl("https://flipper.test/", { dnsServers: servers }),
    /blocked address/);
  assert.equal(flipDns.aQueries("flipper.test"), 2);
});

// The pin: a lookup built from the checked addresses keeps answering
// them after DNS flips, and never asks DNS again for that hostname.
test("row 9: pinnedLookupFor keeps the checked address after DNS flips", async () => {
  const lookup = pinnedLookupFor("flipper.test", ["93.184.216.34"]);
  const one = await new Promise((resolve, reject) => {
    lookup("flipper.test", { family: 0 }, (err, address, family) => {
      if (err) reject(err); else resolve([address, family]);
    });
  });
  assert.deepEqual(one, ["93.184.216.34", 4]);
  const all = await new Promise((resolve, reject) => {
    lookup("flipper.test", { all: true }, (err, addresses) => {
      if (err) reject(err); else resolve(addresses);
    });
  });
  assert.deepEqual(all, [{ address: "93.184.216.34", family: 4 }]);
  // No pinned v6 address: a v6-only lookup fails, it does not fall
  // back to DNS for this hostname.
  await assert.rejects(new Promise((resolve, reject) => {
    lookup("flipper.test", { family: 6 }, (err, address) => {
      if (err) reject(err); else resolve(address);
    });
  }), /no address for family 6/);
  // (A lookup for another hostname falls through to the system
  // resolver — not asserted here: in this sandbox the system DNS
  // blackholes unknown names instead of answering NXDOMAIN, so that
  // call would hang on retries rather than fail fast.)
});

// End to end: the relay connects to a remote browser by hostname,
// and the connection goes to the address the check accepted —
// even though the hostname resolves to loopback, and DNS is asked
// exactly once (the check); the connect itself never re-resolves.
test("row 9: a remote session by hostname connects to the checked address only", async () => {
  const before = relayDns.aQueries("flipper.test");
  const res = await fetch(`${BASE}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url: "https://example.com",
      cdp_url: `ws://flipper.test:${fake.port}/devtools/browser`,
    }),
  });
  assert.equal(res.status, 200, `create remote session: ${res.status}`);
  const created = await res.json();
  assert.equal(created.remote, true);
  // Exactly one A resolution for the hostname: the guard's. The
  // WebSocket connect reused that answer (pinned lookup) and asked
  // DNS for nothing.
  assert.equal(relayDns.aQueries("flipper.test"), before + 1);
  // The session works: its tab is really driven through the fake
  // browser (a navigation reached it), and GET shows the URL.
  const session = await (await fetch(`${BASE}/sessions/${created.session_id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  })).json();
  assert.equal(session.url, "https://example.com");
  assert.ok(fake.navigations.includes("https://example.com"));
  // Clean up: close the session through the API.
  const closed = await fetch(`${BASE}/sessions/${created.session_id}/close`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(closed.status, 200);
});
