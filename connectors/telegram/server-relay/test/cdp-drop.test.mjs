// Row 3: a CDP disconnect must tear the session down cleanly — the
// viewer is told (browser-closed), the keepalive stops, and the
// session is gone — instead of leaving a dead-but-alive session the
// keepalive spins on. Runs against a real relay process backed by the
// fake Chrome in ./fake-chrome.mjs, whose sockets can be dropped on
// demand. Run with `npm test`.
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
const PORT = 18761;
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

function spawnRelay(port, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-drop-"));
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
      SCREENCAST_STALL_MS: "60000",
      SCREENCAST_IDLE_MS: "60000",
      ALLOW_LOCAL_CDP_URL: "1",
      NOTTE_KEEPALIVE_MS: "200",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function createSession(base, body) {
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body || {}),
  });
  assert.equal(res.status, 200, `create session: ${res.status}`);
  return res.json();
}

async function getSessionRaw(base, id) {
  return fetch(`${base}/sessions/${id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
}

function connectViewer(base, sessionId, token) {
  const ws = new WebSocket(
    `${base.replace("http://", "ws://")}/ws?s=${sessionId}&t=${token}`);
  const messages = [];
  ws.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
  });
  return { ws, messages };
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("condition not met in time");
}

before(async () => {
  // The sandbox DNS maps every public hostname to 198.18/15 (its
  // egress NAT range), which the SSRF guard now correctly blocks
  // (row 13) — so the relay resolves through the fake DNS, which
  // answers example.com / google.com with public addresses. The
  // spawned relay inherits it through process.env (see fake-dns.mjs).
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome();
  relay = spawnRelay(PORT, {});
  await waitForHealth(`http://127.0.0.1:${PORT}`);
});

after(async () => {
  if (relay) relay.kill("SIGTERM");
  if (fake) await fake.close();
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
});

const BASE = `http://127.0.0.1:${PORT}`;

test("row 3: dropping the remote browser socket ends the session and tells the viewer", async () => {
  const created = await createSession(BASE,
    { url: "https://example.com", cdp_url: fake.browserUrl });
  assert.equal(created.remote, true);
  const { ws, messages } = connectViewer(
    BASE, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const keepaliveBefore = fake.calls.filter((c) =>
    c.method === "Runtime.evaluate"
    && c.params && c.params.expression === "1").length;
  // The cloud browser dies: its socket drops.
  fake.dropBrowserSockets();
  // The viewer is told, promptly, and the session is gone.
  await waitFor(() => messages.find((m) => m.type === "browser-closed"));
  await waitFor(async () => (await getSessionRaw(BASE, created.session_id)).status === 404);
  // And the keepalive stopped with the session: no new keepalive
  // evaluates arrive after the drop.
  await new Promise((r) => setTimeout(r, 600));
  const keepaliveAfter = fake.calls.filter((c) =>
    c.method === "Runtime.evaluate"
    && c.params && c.params.expression === "1").length;
  assert.equal(keepaliveAfter, keepaliveBefore,
    "keepalive must stop when the session dies");
  ws.close();
});

test("row 3: dropping a local tab's CDP socket ends the session and tells the viewer", async () => {
  const created = await createSession(BASE, { url: "https://example.com" });
  assert.equal(created.remote, false);
  const { ws, messages } = connectViewer(
    BASE, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // The tab of THIS session (the fake Chrome is shared with the
  // earlier tests, so the first target in the map is not ours).
  const session = await (await getSessionRaw(BASE, created.session_id)).json();
  const tabId = session.tabs && session.tabs[0] && session.tabs[0].id;
  assert.ok(tabId, "the session has a tab");
  // Local Chrome dies: the target's CDP socket drops AND the
  // browser socket drops with it. (A dead Chrome drops every
  // socket — one socket alone is a dead tab, not a dead Chrome,
  // and must not kill the session; see the next test.)
  fake.dropTargetSocket(tabId);
  fake.dropBrowserSockets();
  await waitFor(() => messages.find((m) => m.type === "browser-closed"));
  await waitFor(async () => (await getSessionRaw(BASE, created.session_id)).status === 404);
  ws.close();
});

test("row 3: a single dead tab does NOT kill the session (the page closed its own tab)", async () => {
  const created = await createSession(BASE, { url: "https://example.com" });
  assert.equal(created.remote, false);
  const { ws, messages } = connectViewer(
    BASE, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const session = await (await getSessionRaw(BASE, created.session_id)).json();
  const tabId = session.tabs && session.tabs[0] && session.tabs[0].id;
  assert.ok(tabId, "the session has a tab");
  // Only the tab's socket drops — Chrome itself is alive (the
  // browser socket stays up), e.g. the page closed its own tab
  // with window.close().
  fake.dropTargetSocket(tabId);
  // The session survives: the dead tab is dropped and a fresh
  // Google tab takes its place; the viewer is never told the
  // browser closed.
  await waitFor(async () => {
    const res = await getSessionRaw(BASE, created.session_id);
    if (res.status !== 200) return false;
    const s = await res.json();
    return s.tabs && s.tabs.length === 1 && s.tabs[0].id !== tabId;
  }, 8000);
  assert.equal(messages.find((m) => m.type === "browser-closed"), undefined);
  ws.close();
});

test("row 3 regression: closing one tab on purpose does NOT kill the session", async () => {
  const created = await createSession(BASE, { url: "https://example.com" });
  const { ws, messages } = connectViewer(
    BASE, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "tab-new" }));
  const two = await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  const activeId = two.tabs[1].id;
  const otherId = two.tabs[0].id;
  let mark = messages.length;
  ws.send(JSON.stringify({ type: "tab-close", tabId: activeId }));
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 1
      && m.tabs[0].id === otherId));
  // The session is still alive after an intentional tab close.
  await new Promise((r) => setTimeout(r, 500));
  const res = await getSessionRaw(BASE, created.session_id);
  assert.equal(res.status, 200, "session must survive closing one tab");
  assert.equal(messages.find((m) => m.type === "browser-closed"), undefined);
  ws.close();
});
