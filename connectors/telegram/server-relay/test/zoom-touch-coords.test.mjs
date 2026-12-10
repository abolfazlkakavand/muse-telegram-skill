// Touch/mouse coordinates under zoom (round 4, stage 1, row 56): input
// coordinates arrive in the 1280x900 frame space, but CDP input
// coordinates are CSS (layout-viewport) pixels, so at page scale S
// every coordinate must be divided by S before it reaches Chrome.
// At scale 2 a tap at the frame centre (640, 450) must reach Chrome
// as (320, 225); at scale 1 nothing changes. Runs against a real
// relay process backed by the fake Chrome.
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
const PORT = 18781;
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

const two = (d) => ([
  { id: 1, x: 640 - d / 2, y: 450 },
  { id: 2, x: 640 + d / 2, y: 450 },
]);

// Set the page scale with a pinch (the relay corrects it to the
// exact scale: from 1, a ratio of 2 lands on exactly 2). Waits for
// the state broadcast carrying the new scale.
async function zoomToScale(send, messages, ratio) {
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchMove", points: two(200 * ratio) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchMove"));
  const mark = messages.length;
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: ratio });
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && Math.abs(m.pageScale - ratio) < 0.01), 8000);
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-coords-"));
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

// At scale 2 the frame centre (640, 450) is the CSS point (320,
// 225): the layout viewport is 1280/2 x 900/2, so a tap at the
// frame centre must reach Chrome divided by 2 — before the fix it
// arrived as (640, 450), the viewport's bottom-right corner.
test("at scale 2 a tap at the frame centre maps to (320, 225)", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  await zoomToScale(send, messages, 2);
  const mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  const start = await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  assert.deepEqual(start.touchPoints, [{ id: 1, x: 320, y: 225 }],
    `tap at (640, 450) at scale 2 must reach Chrome as (320, 225), got ${JSON.stringify(start.touchPoints)}`);
  send({ type: "touch", kind: "touchEnd", points: [] });
  ws.close();
});

// A touch scroll and the mouse are divided the same way: the scroll
// move and the mouse press at the frame centre land on the CSS
// centre, and the wheel's position is divided too.
test("at scale 2 a touch scroll, a mouse press and the wheel are divided too", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  await zoomToScale(send, messages, 2);
  // Touch scroll: (640, 450) -> (640, 350) becomes (320, 225) -> (320, 175).
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchMove",
    points: [{ id: 1, x: 640, y: 350 }] });
  const move = await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchMove"), 5000);
  assert.deepEqual(move.touchPoints, [{ id: 1, x: 320, y: 175 }],
    `scroll move to (640, 350) at scale 2 must reach Chrome as (320, 175), got ${JSON.stringify(move.touchPoints)}`);
  send({ type: "touch", kind: "touchEnd", points: [] });
  // Mouse press at the frame centre.
  let callsMark = fake.calls.length;
  send({ type: "mouse", kind: "mousePressed",
    x: 640, y: 450, button: "left" });
  const press = await waitFor(() => fake.calls.slice(callsMark).find(
    (c) => c.method === "Input.dispatchMouseEvent"
      && c.params.type === "mousePressed"), 5000);
  assert.equal(press.params.x, 320,
    `mouse press x at scale 2 must be 320, got ${press.params.x}`);
  assert.equal(press.params.y, 225,
    `mouse press y at scale 2 must be 225, got ${press.params.y}`);
  send({ type: "mouse", kind: "mouseReleased",
    x: 640, y: 450, button: "left" });
  // Wheel at the frame centre.
  callsMark = fake.calls.length;
  send({ type: "wheel", x: 640, y: 450, deltaX: 0, deltaY: -120 });
  const wheel = await waitFor(() => fake.calls.slice(callsMark).find(
    (c) => c.method === "Input.dispatchMouseEvent"
      && c.params.type === "mouseWheel"), 5000);
  assert.equal(wheel.params.x, 320,
    `wheel x at scale 2 must be 320, got ${wheel.params.x}`);
  assert.equal(wheel.params.y, 225,
    `wheel y at scale 2 must be 225, got ${wheel.params.y}`);
  ws.close();
});

// At scale 1 the division is a no-op: the tap, the mouse press and
// the wheel all reach Chrome exactly as sent.
test("at scale 1 nothing changes", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  const start = await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  assert.deepEqual(start.touchPoints, [{ id: 1, x: 640, y: 450 }],
    `tap at scale 1 must be unchanged, got ${JSON.stringify(start.touchPoints)}`);
  send({ type: "touch", kind: "touchEnd", points: [] });
  let callsMark = fake.calls.length;
  send({ type: "mouse", kind: "mousePressed",
    x: 640, y: 450, button: "left" });
  const press = await waitFor(() => fake.calls.slice(callsMark).find(
    (c) => c.method === "Input.dispatchMouseEvent"
      && c.params.type === "mousePressed"), 5000);
  assert.equal(press.params.x, 640);
  assert.equal(press.params.y, 450);
  send({ type: "mouse", kind: "mouseReleased",
    x: 640, y: 450, button: "left" });
  callsMark = fake.calls.length;
  send({ type: "wheel", x: 640, y: 450, deltaX: 0, deltaY: -120 });
  const wheel = await waitFor(() => fake.calls.slice(callsMark).find(
    (c) => c.method === "Input.dispatchMouseEvent"
      && c.params.type === "mouseWheel"), 5000);
  assert.equal(wheel.params.x, 640);
  assert.equal(wheel.params.y, 450);
  ws.close();
});

// The pinch correction still works when zoomed: at scale 2 a pinch
// with ratio 1.5 must correct the scale to exactly 3 (2 x 1.5).
// The release move's points are divided by the start scale (2), but
// both by the same scale, so the finger-distance ratio Chrome uses
// is unchanged.
test("a pinch at scale 2 still corrects to the exact scale (2 x 1.5 = 3)", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  await zoomToScale(send, messages, 2);
  const mark = messages.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchMove", points: two(300) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchMove"));
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  const state = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && Math.abs(m.pageScale - 3) < 0.01), 8000);
  assert.ok(state, "a state with pageScale ~3 must follow the pinch at scale 2");
  ws.close();
});
