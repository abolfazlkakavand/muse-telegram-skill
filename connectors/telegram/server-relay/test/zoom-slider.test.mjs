// Zoom-slider tests for the relay (round 3, item 2): a
// {type:"zoom", value:0-100} message zooms with a synthesised
// pinch gesture centred on the viewport centre (row 65) — 0 -> 1,
// 50 -> ~1.73, 100 -> 3 (the cap) — and the state message carries
// pageScale back, so the slider and a pinch stay in sync both
// ways. Runs against a real relay process backed by the fake Chrome.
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
const PORT = 18727;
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

async function createSession(url) {
  const res = await fetch(`${BASE}/sessions`, {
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

function pageScaleOf(tabId) {
  const t = fake.targets.get(tabId);
  return t ? t.pageScale : null;
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-"));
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

// The slider sets the scale: 0 -> 1, 50 -> 3^0.5 (~1.73),
// 100 -> 3 (the cap). Row 71: a real pinch cannot land a scale
// exactly (dead zone + undershoot/overshoot), so the relay
// converges to within its 2% tolerance and broadcasts the true
// scale; scale 1.0 is exact (the clamp). Assert the band, not
// exact equality.
test("zoom slider 0/50/100 sets scale 1/1.73/3.0 within tolerance", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const mark = messages.length;
  send({ type: "zoom", value: 50 });
  await waitFor(() => messages.slice(mark).some((m) => m.type === "state"
    && Math.abs(m.pageScale - Math.sqrt(3)) / Math.sqrt(3) <= 0.02), 10000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 1.7320508) / 1.7320508 <= 0.02,
    `scale after 50 is ${pageScaleOf(tabId)}, want ~1.732`);
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001);
  // And the state message carries the scale back (the slider sync).
  const states = messages.slice(mark).filter((m) => m.type === "state");
  assert.ok(states.length > 0, "a state must follow the zoom");
  assert.ok(states.some((m) => Math.abs(m.pageScale - 3) / 3 <= 0.02),
    "a state must carry pageScale ~3 after zoom 100");
  assert.ok(states.some((m) => Math.abs(m.pageScale - 1) < 0.001),
    "a state must carry pageScale 1 after zoom 0");
  ws.close();
});

// Out-of-range values clamp to the ends instead of erroring, and a
// non-number is dropped (no scale change, no crash).
test("zoom clamps out-of-range values and drops non-numbers", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 250 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  send({ type: "zoom", value: -40 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001);
  const before = pageScaleOf(tabId);
  send({ type: "zoom", value: "lots" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(pageScaleOf(tabId), before,
    "a non-number zoom must not change the scale");
  ws.close();
});

// Two-way sync: after a pinch the relay broadcasts state with the
// corrected page scale, so the slider moves to match the pinch.
test("a pinch broadcasts state with the corrected pageScale", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const two = (d) => ([
    { id: 1, x: 640 - d / 2, y: 450 },
    { id: 2, x: 640 + d / 2, y: 450 },
  ]);
  // A pinch from 200 to 260 (user ratio 1.3): the relay corrects
  // the scale to exactly 1.3 and broadcasts state with it.
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchMove", points: two(260) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchMove"));
  const mark = messages.length;
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.3 });
  const state = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && Math.abs(m.pageScale - 1.3) < 0.01), 8000);
  assert.ok(state, "a state with pageScale ~1.3 must follow the pinch");
  ws.close();
});

// A navigation resets the scale to 1, and the state says so — the
// slider returns to 0 on a new page. A link tapped on the page
// navigates by itself: Chrome emits Page.frameNavigated (the relay
// resets its remembered scale on it). The fake's emitNavigation
// simulates that; a CDP Page.navigate does not emit the event in
// the fake (unlike real Chrome), so the address-bar path is not
// used here.
test("a navigation resets pageScale to 1 in state", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 100 });
  await waitFor(() => messages.some(
    (m) => m.type === "state" && Math.abs(m.pageScale - 3) / 3 <= 0.02), 10000);
  const mark = messages.length;
  fake.emitNavigation(tabId, "https://www.google.com");
  const state = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && Math.abs(m.pageScale - 1) < 0.001), 8000);
  assert.ok(state, "a state with pageScale 1 must follow the navigation");
  ws.close();
});
