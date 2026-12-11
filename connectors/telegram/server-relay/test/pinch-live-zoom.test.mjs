// Live pinch zoom tests for the relay (round 4, stage 2, rows
// 57-58; row 65): during a pinch the client sends the current
// finger-distance ratio (a pinchZoom message) and the relay zooms
// with a synthesised pinch gesture, so the page follows the fingers
// — no touchMove is sent during a pinch and no CSS preview is
// applied. On release the correction still lands the exact final
// scale (also a gesture, so the midpoint anchor survives). Runs
// against a real relay process backed by the fake Chrome.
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
const PORT = 18783;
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

const two = (d) => ([
  { id: 1, x: 640 - d / 2, y: 450 },
  { id: 2, x: 640 + d / 2, y: 450 },
]);

// Set the page scale with a pinch the old way (the relay still
// supports the replay-gesture release an older cached client
// sends): touchStart, one move, touchEnd with the ratio. Waits
// for the state broadcast carrying the new scale.
async function zoomToScale(send, messages, ratio) {
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchMove", points: two(200 * ratio) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchMove"));
  const mark = messages.length;
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: ratio });
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state"
      && Math.abs(m.pageScale - ratio) / ratio <= 0.02), 12000);
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-pinch-live-"));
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

// (a) The scale is applied LIVE during the pinch, before any
// release: a pinchZoom zooms with a REAL two-finger touchMove (row
// 69 — the synthesised pinch gesture cannot zoom out on real
// Chrome). Before the fix the scale stayed at 1 until the release.
test("during a pinch the scale is applied live, before release", async () => {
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
  assert.equal(pageScaleOf(tabId), 1, "scale is 1 at the pinch start");
  // The live zoom: ratio 1.5, no release yet.
  const moveMark = fake.touchEvents.length;
  send({ type: "pinchZoom", ratio: 1.5 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1.5) < 0.01, 5000);
  assert.equal(pageScaleOf(tabId), 1.5,
    "the live zoom must set the scale before release");
  // The live zoom IS a real two-finger touchMove (row 69) — the
  // fingers the client put down, moved to the new distance.
  const moves = fake.touchEvents.slice(moveMark).filter(
    (e) => e.type === "touchMove" && e.touchPoints.length === 2);
  assert.ok(moves.length >= 1,
    "a real two-finger touchMove must carry the live pinch zoom");
  // And no synthesised pinch gesture is used for zoom any more.
  assert.ok(!fake.calls.some((c) =>
    c.method === "Input.synthesizePinchGesture" && c.target === tabId),
    "no synthesised pinch gesture may be used for zoom (row 69)");
  // And the slider follows live: a state carrying the new scale.
  assert.ok(messages.find((m) => m.type === "state"
    && Math.abs(m.pageScale - 1.5) < 0.01),
    "a state with pageScale 1.5 must be broadcast live");
  // Clean up: end the pinch.
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  ws.close();
});

// (c) On release the final scale is still exact: the live zoom
// already set it, and the correction confirms it (the round-2
// behaviour). A fast flick between the last live update and the
// lift must not leave the scale off.
test("on release the final scale is still exact", async () => {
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
  send({ type: "pinchZoom", ratio: 1.5 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1.5) < 0.01, 5000);
  // The fingers move further before the lift, past the last live
  // update: the release ratio is 1.6, not 1.5.
  const stateMark = messages.length;
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.6 });
  await waitFor(() => messages.slice(stateMark).find(
    (m) => m.type === "state"
      && Math.abs(m.pageScale - 1.6) / 1.6 <= 0.02), 12000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 1.6) / 1.6 <= 0.02,
    `the correction must land the final scale ~1.6, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// (d) A pinch at scale 2 still corrects exactly: the live zoom
// is the start scale (2) times the ratio, and the release
// correction lands on exactly 3.
test("a pinch at scale 2 zooms live to 3 and stays exact", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  await zoomToScale(send, messages, 2);
  assert.ok(Math.abs(pageScaleOf(tabId) - 2) / 2 <= 0.02,
    `scale is ~2 before the pinch, got ${pageScaleOf(tabId)}`);
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  send({ type: "pinchZoom", ratio: 1.5 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02,
    `the live zoom at scale ~2 must reach ~3 before release, got ${pageScaleOf(tabId)}`);
  const stateMark = messages.length;
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  await waitFor(() => messages.slice(stateMark).find(
    (m) => m.type === "state"
      && Math.abs(m.pageScale - 3) / 3 <= 0.02), 12000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02,
    `the final scale must stay ~3 after the release, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// A pinchZoom with no pinch in progress is ignored: without the
// two-finger touchStart there is no record (and no start scale),
// so nothing may change.
test("pinchZoom without a pinch record is ignored", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const callsBefore = fake.calls.filter(
    (c) => c.method === "Input.synthesizePinchGesture").length;
  send({ type: "pinchZoom", ratio: 1.5 });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(pageScaleOf(tabId), 1, "the scale must stay 1");
  assert.equal(fake.calls.filter(
    (c) => c.method === "Input.synthesizePinchGesture").length,
    callsBefore, "no gesture may happen without a pinch");
  ws.close();
});

// The live zoom updates the scale the stage-1 division uses: after
// a live pinch to 1.5, a tap at the frame centre reaches Chrome
// divided by 1.5 (640/1.5, 450/1.5), not at the old scale.
test("after a live pinch zoom a tap is divided by the new scale", async () => {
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
  send({ type: "pinchZoom", ratio: 1.5 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1.5) < 0.01, 5000);
  const stateMark = messages.length;
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  await waitFor(() => messages.slice(stateMark).find(
    (m) => m.type === "state" && Math.abs(m.pageScale - 1.5) < 0.01), 8000);
  // A tap at the frame centre (640, 450) at scale 1.5.
  mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  const start = await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  assert.deepEqual(start.touchPoints, [{ id: 1, x: 427, y: 300 }],
    `tap at (640, 450) at scale 1.5 must reach Chrome as (427, 300), got ${JSON.stringify(start.touchPoints)}`);
  send({ type: "touch", kind: "touchEnd", points: [] });
  ws.close();
});
