// Tabs the PAGE opens itself (Target discovery) — the 2026-12-09
// video bug: tapping an ad (target=_blank / window.open) opened a
// tab Chrome created, but the relay never attached it, so input kept
// going to the old tab Chrome backgrounded and the touch looked dead.
// Runs against a real relay process backed by the fake Chrome, in
// both local and remote (Notte) modes.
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
const PORT = 18731;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-secret-1234567890";

let fake = null;
let dns = null;
let relay = null;

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("relay did not come up");
}

async function createSession(body) {
  const res = await fetch(`${BASE}/sessions`, {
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

async function getSession(id) {
  const res = await fetch(`${BASE}/sessions/${id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

function connectViewer(sessionId, token) {
  const ws = new WebSocket(
    `${BASE.replace("http://", "ws://")}/ws?s=${sessionId}&t=${token}`);
  const messages = [];
  ws.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
  });
  return { ws, messages };
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("condition not met in time");
}

function latestState(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "state") return messages[i];
  }
  return null;
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-targets-"));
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
      SCREENCAST_IDLE_MS: "600000",
      ALLOW_LOCAL_CDP_URL: "1",
      NOTTE_KEEPALIVE_MS: "600000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relay.stdout.resume();
  relay.stderr.resume();
  await waitForHealth();
});

after(async () => {
  if (relay) relay.kill("SIGTERM");
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
  if (fake) await fake.close();
});

async function waitForDiscovery() {
  await waitFor(() => fake.calls.some((c) =>
    c.method === "Target.setDiscoverTargets"), 5000);
}

// A tap on an ad opens a tab Chrome creates: the relay attaches it,
// starts its screencast, makes it active, and the next touch goes to
// the NEW tab — not to the old backgrounded one.
test("local: a page-opened tab is attached, activated, and takes input", async () => {
  const created = await createSession({ url: "https://example.com" });
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => latestState(messages));
  await waitForDiscovery();
  const openerId = latestState(messages).tabs[0].id;
  const newId = fake.createPageTarget({
    openerId, url: "https://example.com",
  });
  const attached = await waitFor(() => {
    const s = latestState(messages);
    return s && s.tabs && s.tabs.length === 2
      && s.tabs.find((t) => t.id === newId && t.active) ? s : null;
  }, 8000);
  assert.equal(attached.tabs.find((t) => t.id === newId).url,
    "https://example.com", "the new tab shows its own URL");
  // The new tab's screencast started and the old tab's stopped.
  assert.ok(fake.calls.some((c) =>
    c.method === "Page.startScreencast" && c.target === newId),
    "no screencast started on the new tab");
  assert.ok(fake.calls.some((c) =>
    c.method === "Page.stopScreencast" && c.target === openerId),
    "the old tab's screencast never stopped");
  // A touch from the viewer reaches the NEW tab.
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  await waitFor(() => fake.calls.some((c) =>
    c.method === "Input.dispatchTouchEvent" && c.target === newId
    && c.params && c.params.type === "touchStart"), 5000);
  ws.close();
});

// A target with no opener — or another session's opener — is not
// ours: the relay leaves it alone instead of stealing a tab.
test("local: a target with an unknown or missing opener is ignored", async () => {
  const created = await createSession({ url: "https://example.com" });
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => latestState(messages));
  await waitForDiscovery();
  fake.createPageTarget({ openerId: "not-one-of-our-tabs" });
  fake.createPageTarget({ url: "https://example.com" });
  await new Promise((r) => setTimeout(r, 800));
  const { status, body } = await getSession(created.session_id);
  assert.equal(status, 200, "the session must stay alive");
  assert.equal(body.tabs.length, 1, "no foreign tab may be claimed");
  assert.equal(messages.find((m) => m.type === "browser-closed"), undefined);
  ws.close();
});

// The page closes a tab it opened (window.close): the relay drops
// it from the list, falls back to the opener tab, and the session
// stays alive — the row-3 teardown is for a dead Chrome, not a dead tab.
test("local: a destroyed page tab is dropped and the session falls back", async () => {
  const created = await createSession({ url: "https://example.com" });
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => latestState(messages));
  await waitForDiscovery();
  const openerId = latestState(messages).tabs[0].id;
  const newId = fake.createPageTarget({
    openerId, url: "https://example.com",
  });
  await waitFor(() => {
    const s = latestState(messages);
    return s && s.tabs && s.tabs.length === 2 ? s : null;
  }, 8000);
  fake.destroyPageTarget(newId);
  const fellBack = await waitFor(() => {
    const s = latestState(messages);
    return s && s.tabs && s.tabs.length === 1
      && s.tabs[0].id === openerId && s.tabs[0].active ? s : null;
  }, 8000);
  assert.ok(fellBack, "the session must fall back to the opener tab");
  const { status } = await getSession(created.session_id);
  assert.equal(status, 200, "the session must stay alive");
  assert.equal(messages.find((m) => m.type === "browser-closed"), undefined);
  ws.close();
});

// Remote (Notte) mode: the same page-opened tab is attached through
// the browser socket (flattened session) and takes input.
test("remote: a page-opened tab is attached and takes input", async () => {
  const created = await createSession({
    url: "https://example.com", cdp_url: fake.browserUrl,
  });
  assert.equal(created.remote, true);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => latestState(messages));
  await waitForDiscovery();
  const openerId = latestState(messages).tabs[0].id;
  const newId = fake.createPageTarget({
    openerId, url: "https://example.com",
  });
  await waitFor(() => {
    const s = latestState(messages);
    return s && s.tabs && s.tabs.length === 2
      && s.tabs.find((t) => t.id === newId && t.active) ? s : null;
  }, 8000);
  assert.ok(fake.calls.some((c) =>
    c.method === "Target.attachToTarget"
    && c.params && c.params.targetId === newId),
    "the new tab was never attached on the browser socket");
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  await waitFor(() => fake.calls.some((c) =>
    c.method === "Input.dispatchTouchEvent" && c.target === newId
    && c.params && c.params.type === "touchStart"), 5000);
  ws.close();
});
