// Zoom centring + slider lag tests for the relay (round 4,
// stage 3, rows 59-61): the slider zoom is fire-and-forget (no
// screenshot awaited per move, like the live pinch zoom) and every
// zoom keeps its anchor fixed — the viewport centre for the
// slider, the fingers' midpoint for a pinch — by scrolling by the
// amount the anchor moves (window.scrollBy, relative, so the relay
// never needs the current scroll offset). The fake Chrome applies
// scrollBy to the tab's scroll offset, so the tests read back
// where the anchor scroll landed. Runs against a real relay
// process backed by the fake Chrome.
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
const PORT = 18784;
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

function scrollOf(tabId) {
  const t = fake.targets.get(tabId);
  return t ? { x: t.scrollX || 0, y: t.scrollY || 0 } : null;
}

function screenshotCount() {
  return fake.calls.filter((c) => c.method === "Page.captureScreenshot").length;
}

function scrollByCallsSince(mark) {
  return fake.calls.slice(mark).filter((c) =>
    c.method === "Runtime.evaluate"
    && typeof c.params.expression === "string"
    && c.params.expression.includes("scrollBy"));
}

const two = (d) => ([
  { id: 1, x: 640 - d / 2, y: 450 },
  { id: 2, x: 640 + d / 2, y: 450 },
]);

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-centre-"));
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

// (a) A slider zoom sets the scale WITHOUT a screenshot per move:
// the old handler awaited a scale set AND a screenshot, so the
// page lagged in ~0.2s jumps behind the smooth local slider. Now
// the scale is set fire-and-forget and the screencast delivers
// the frame — no new screenshot may be captured for the zoom.
test("slider zoom sets the scale without a screenshot per move", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // Let the first frame on connect settle, then count screenshots.
  await new Promise((r) => setTimeout(r, 300));
  const before = screenshotCount();
  const mark = messages.length;
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) < 0.001, 5000);
  // And the state carries the scale back (the slider sync).
  assert.ok(messages.slice(mark).some((m) => m.type === "state"
    && Math.abs(m.pageScale - 3) < 0.001),
    "a state with pageScale 3 must follow the zoom");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(screenshotCount(), before,
    `no screenshot may be captured for a slider zoom (was ${before}, now ${screenshotCount()})`);
  ws.close();
});

// (b) A slider zoom keeps the viewport centre fixed: from scale 1
// to 3 the centre (640, 450) moves by 640*(1-1/3)=426.67 and
// 450*(1-1/3)=300, so the relay must scroll by exactly that.
test("slider zoom to scale 3 keeps the viewport centre fixed", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const mark = fake.calls.length;
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) < 0.001, 5000);
  await waitFor(() => scrollByCallsSince(mark).length > 0, 5000);
  const s = scrollOf(tabId);
  assert.ok(Math.abs(s.x - 426.67) < 0.01,
    `scrollX after zoom to 3 must be ~426.67, got ${s.x}`);
  assert.ok(Math.abs(s.y - 300) < 0.01,
    `scrollY after zoom to 3 must be 300, got ${s.y}`);
  ws.close();
});

// (b, round trip) Zooming back out returns the scroll: from scale
// 3 to 1 the centre moves by 640*(1/3-1)=-426.67 and
// 450*(1/3-1)=-300, so the scroll comes back to ~0.
test("slider zoom out returns the scroll to zero", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) < 0.001, 5000);
  await waitFor(() => scrollOf(tabId).x > 400, 5000);
  const mark = fake.calls.length;
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  await waitFor(() => scrollByCallsSince(mark).length > 0, 5000);
  const s = scrollOf(tabId);
  assert.ok(Math.abs(s.x) < 0.01,
    `scrollX after zoom out must be ~0, got ${s.x}`);
  assert.ok(Math.abs(s.y) < 0.01,
    `scrollY after zoom out must be ~0, got ${s.y}`);
  ws.close();
});

// (c) A pinch zoom keeps the fingers' midpoint fixed: from scale 1
// a pinch with ratio 2 and midpoint (320, 225) targets scale 2,
// and the midpoint moves by 320*(1-1/2)=160 and 225*(1-1/2)=112.5.
test("pinch zoom keeps the fingers' midpoint fixed", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // Two fingers down: claims the pinch record.
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  const callMark = fake.calls.length;
  send({ type: "pinchZoom", ratio: 2, midX: 320, midY: 225 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 2) < 0.01, 5000);
  await waitFor(() => scrollByCallsSince(callMark).length > 0, 5000);
  const s = scrollOf(tabId);
  assert.ok(Math.abs(s.x - 160) < 0.01,
    `scrollX after a pinch to 2 at midpoint (320,225) must be 160, got ${s.x}`);
  assert.ok(Math.abs(s.y - 112.5) < 0.01,
    `scrollY after a pinch to 2 at midpoint (320,225) must be 112.5, got ${s.y}`);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 2 });
  ws.close();
});

// (c, fallback) A pinch zoom with no midpoint falls back to the
// viewport centre (640, 450): ratio 2 from scale 1 scrolls by
// 320 and 225 — the old client's behaviour.
test("pinch zoom without a midpoint falls back to the centre", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  const callMark = fake.calls.length;
  send({ type: "pinchZoom", ratio: 2 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 2) < 0.01, 5000);
  await waitFor(() => scrollByCallsSince(callMark).length > 0, 5000);
  const s = scrollOf(tabId);
  assert.ok(Math.abs(s.x - 320) < 0.01,
    `scrollX after a pinch to 2 with no midpoint must be 320, got ${s.x}`);
  assert.ok(Math.abs(s.y - 225) < 0.01,
    `scrollY after a pinch to 2 with no midpoint must be 225, got ${s.y}`);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 2 });
  ws.close();
});

// Rapid slider zooms all apply and the latest wins: the handler
// is fire-and-forget, so a fast drag must not lose the final
// value behind an awaited round trip.
test("rapid slider zooms apply and the latest wins", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 50 });
  send({ type: "zoom", value: 100 });
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  assert.equal(pageScaleOf(tabId), 1,
    "the last zoom (0) must win after rapid zooms");
  ws.close();
});
