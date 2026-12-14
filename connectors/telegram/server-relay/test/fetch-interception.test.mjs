// In-page request interception tests for the relay: Fetch.enable must
// be on for every tab, and a page's own fetch()/XHR to a private
// address must be failed while normal requests flow through. Runs
// against a real relay process backed by the fake Chrome in
// ./fake-chrome.mjs, so no real browser is needed. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startFakeChrome } from "./fake-chrome.mjs";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18741;
const SECRET = "test-secret-1234567890";

let fake = null;
let dns = null;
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

function spawnRelay(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-fetch-"));
  const child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PORT: String(fake.port),
      CHROME_PROFILE: path.join(dir, "profile"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function createSession(base, url) {
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(url ? { url } : {}),
  });
  assert.equal(res.status, 200, `create session: ${res.status}`);
  return res.json();
}

async function getSession(base, id) {
  const res = await fetch(`${base}/sessions/${id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

before(async () => {
  // The sandbox DNS maps every public hostname to 198.18/15 (its
  // egress NAT range), which the SSRF guard now correctly blocks
  // (row 13) — so the relays resolve through the fake DNS, which
  // answers example.com / google.com with public addresses. The
  // spawned relays inherit it through process.env (see fake-dns.mjs).
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome();
  relay = spawnRelay(PORT);
  await waitForHealth(`http://127.0.0.1:${PORT}`);
});

after(async () => {
  if (relay) relay.kill("SIGTERM");
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
  if (fake) await fake.close();
});

const BASE = `http://127.0.0.1:${PORT}`;

// Fetch interception is enabled per tab, at tab creation — so a tab
// can never browse unguarded.
test("Fetch.enable is sent for every new tab", async () => {
  const before = fake.calls.filter((c) => c.method === "Fetch.enable").length;
  await createSession(BASE, "https://example.com");
  await createSession(BASE, "https://www.google.com");
  const after = fake.calls.filter((c) => c.method === "Fetch.enable").length;
  assert.equal(after - before, 2);
  // Row 74: only http(s) is paused — data:/blob: cannot reach the
  // network and pausing them was pure latency. Every http(s)
  // request still pauses for the guard.
  const enable = fake.calls.filter((c) => c.method === "Fetch.enable").at(-1);
  assert.deepEqual(
    enable.params.patterns.map((p) => p.urlPattern).sort(),
    ["http://*", "https://*", "ws://*", "wss://*"]);
  // WebSocket guard layers are armed per tab too.
  assert.ok(fake.calls.some((c) => c.method === "Network.setBlockedURLs"
    && c.params.urls.some((u) => u.startsWith("ws://localhost"))));
});

// The happy path must not break: a normal in-page request to a public
// host is continued, unmodified.
test("a normal in-page request is continued", async () => {
  const created = await createSession(BASE, "https://example.com");
  const session = await getSession(BASE, created.session_id);
  const tabId = session.active_tab_id;
  assert.equal(
    await fake.emitInPageRequest(tabId, "https://example.com/api/data"),
    "continued");
  assert.equal(
    await fake.emitInPageRequest(tabId, "https://www.google.com/x.js", "Script"),
    "continued");
});

// The point of the fix: a page's own fetch()/XHR to the server's own
// network is stopped, not just top-level navigation.
test("an in-page request to a private address is failed", async () => {
  const created = await createSession(BASE, "https://example.com");
  const session = await getSession(BASE, created.session_id);
  const tabId = session.active_tab_id;
  for (const url of [
    "http://127.0.0.1:9/x",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.1/admin",
    "http://10.0.0.5/internal",
  ]) {
    assert.equal(await fake.emitInPageRequest(tabId, url), "failed", url);
  }
});

// Row 64 follow-up: a transient DNS failure must not block a
// legitimate page. The AWS signup Continue step (navigating to
// us-east-1.signin.aws) was still failing here even though the
// navigate endpoint allowed the same hostname — the relay's DNS
// lookup is intermittent/slow, and a single glitch failed the
// document with BlockedByClient. Now only a DEFINITIVE blocked
// verdict fails the request; a hostname DNS cannot resolve at all
// ("cannot resolve host") is let through — Chrome uses the same
// system DNS, so if we cannot resolve it, Chrome cannot connect
// to a private address via it either. A hostname that DOES
// resolve to a private address is still failed (see above).
test("an in-page request to an unresolvable hostname is let through", async () => {
  const created = await createSession(BASE, "https://example.com");
  const session = await getSession(BASE, created.session_id);
  const tabId = session.active_tab_id;
  // The fake DNS answers NXDOMAIN for unknown names: no address in
  // either family, so the guard cannot determine anything. The
  // request is continued (Chrome itself will show a DNS error if
  // it cannot resolve it either), not failed with BlockedByClient.
  assert.equal(
    await fake.emitInPageRequest(tabId, "https://does-not-exist-12345.example/x"),
    "continued");
});

// The 5 s Fetch race timing out is the same "we don't know" case:
// the request is let through instead of failing with
// BlockedByClient. (Exercised implicitly: the unresolvable test
// above already covers the fail-open path; a hung DNS server would
// take 4 s per family and is not simulated here.)

test("a page websocket to a private/local host is failed, public flows", async () => {
  const created = await createSession(BASE, "https://example.com");
  const session = await getSession(BASE, created.session_id);
  const tabId = session.active_tab_id;
  for (const url of ["ws://127.0.0.1:9222/devtools", "ws://localhost./x",
                     "wss://printer.local/x", "ws://intranet/x"]) {
    assert.equal(await fake.emitInPageRequest(tabId, url), "failed", url);
  }
  assert.equal(
    await fake.emitInPageRequest(tabId, "wss://example.com/socket"),
    "continued");
});

// Non-http(s) requests cannot reach the network: they flow through
// without a check (and without a pointless DNS lookup).
test("a non-http(s) in-page request flows through", async () => {
  const created = await createSession(BASE, "https://example.com");
  const session = await getSession(BASE, created.session_id);
  const tabId = session.active_tab_id;
  assert.equal(
    await fake.emitInPageRequest(tabId, "data:image/png;base64,AAAA"),
    "continued");
  assert.equal(
    await fake.emitInPageRequest(tabId, "blob:https://example.com/abc"),
    "continued");
});

// With interception on, the normal flows still work: a session is
// created, a viewer connects, and the first frame arrives (the
// static-page fallback is a CDP screenshot, not a network request).
test("normal browsing still works with interception on", async () => {
  const created = await createSession(BASE, "https://example.com");
  const ws = new WebSocket(
    `${BASE.replace("http://", "ws://")}/ws?s=${created.session_id}&t=${created.token}`);
  const messages = [];
  ws.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (messages.some((m) => m.type === "frame")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(messages.some((m) => m.type === "frame"),
    "viewer never received the first frame");
  const session = await getSession(BASE, created.session_id);
  assert.equal(session.url, "https://example.com");
  ws.close();
});
