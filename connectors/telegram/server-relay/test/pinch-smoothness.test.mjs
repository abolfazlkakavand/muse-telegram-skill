// Pinch 1:1 passthrough + adaptive frame rate tests for the relay.
// Runs against a real relay process backed by the fake Chrome, with
// slow (30ms) CDP replies to model a remote Chrome: move events must
// pipeline behind slow replies instead of serialising behind them.
//
// Row 48: the row-39 damping is GONE — a fast pinch reaches Chrome
// exactly as the phone sent it (no 12% per-event cap, no ramp), so
// the zoom follows the finger-distance ratio at the user's own
// speed. These tests prove the passthrough: a distance jump lands
// whole, and alternating moves arrive verbatim. (The file keeps its
// old name so the snapshot push does not orphan a stale copy; the
// "smoothness" it now proves is the absence of damping.)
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
const PORT = 18723;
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

function touchMoves() {
  return fake.touchEvents.filter((e) => e.type === "touchMove");
}

function pinchDist(points) {
  let d = 0;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      d = Math.max(d, Math.hypot(points[i].x - points[j].x,
        points[i].y - points[j].y));
    }
  }
  return d;
}

before(async () => {
  // Slow CDP replies (30ms) model a remote Chrome: the relay must
  // not serialise a fast move stream behind them.
  // The sandbox DNS maps every public hostname to 198.18/15 (its
  // egress NAT range), which the SSRF guard now correctly blocks
  // (row 13) — so the relays resolve through the fake DNS, which
  // answers example.com / google.com with public addresses. The
  // spawned relays inherit it through process.env (see fake-dns.mjs).
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 30 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-pinch-"));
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
      // The idle pause would stop the screencast mid-test; the
      // adaptive test drives its own activity, so keep it off here.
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

// A fast pinch reaches Chrome exactly as sent: a one-event distance
// jump from 100 to 260 lands whole (not a 12% ramp), and the next
// move to 300 lands whole too. The zoom follows the fingers 1:1.
test("pinch: a fast pinch passes through 1:1, no damping", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const two = (d) => ([
    { id: 1, x: 640 - d / 2, y: 450 },
    { id: 2, x: 640 + d / 2, y: 450 },
  ]);
  send({ type: "touch", kind: "touchStart", points: two(100) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  const before = touchMoves().length;
  send({ type: "touch", kind: "touchMove", points: two(260) });
  await waitFor(() => touchMoves().length > before);
  const first = pinchDist(touchMoves()[touchMoves().length - 1].touchPoints);
  assert.ok(Math.abs(first - 260) <= 2, `first distance ${first}, want ~260`);
  send({ type: "touch", kind: "touchMove", points: two(300) });
  await waitFor(() => touchMoves().length > before + 1);
  const second = pinchDist(touchMoves()[touchMoves().length - 1].touchPoints);
  assert.ok(Math.abs(second - 300) <= 2, `second distance ${second}, want ~300`);
  ws.close();
});

// Alternating moves arrive verbatim: the forwarded distance equals
// the sent distance on every move — no cap, no ramp, no smoothing.
test("pinch: alternating moves pass through verbatim", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const two = (d) => ([
    { id: 1, x: 640 - d / 2, y: 450 },
    { id: 2, x: 640 + d / 2, y: 450 },
  ]);
  send({ type: "touch", kind: "touchStart", points: two(100) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  const before = touchMoves().length;
  for (let i = 0; i < 10; i++) {
    send({ type: "touch", kind: "touchMove", points: two(i % 2 ? 120 : 100) });
    await new Promise((r) => setTimeout(r, 60));
  }
  await waitFor(() => touchMoves().length >= before + 10);
  const dists = touchMoves().slice(before).map((e) => pinchDist(e.touchPoints));
  for (let i = 0; i < dists.length; i++) {
    const want = i % 2 ? 120 : 100;
    assert.ok(Math.abs(dists[i] - want) <= 2,
      `move ${i}: distance ${dists[i]}, want ${want}`);
  }
  ws.close();
});

// A single finger is not a pinch: its moves reach Chrome verbatim,
// however far they jump — damping must never slow a scroll.
test("single-finger touchMove passes through undamped", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 100 }] });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  const before = touchMoves().length;
  send({ type: "touch", kind: "touchMove",
    points: [{ id: 1, x: 640, y: 500 }] });
  await waitFor(() => touchMoves().length > before);
  const got = touchMoves()[touchMoves().length - 1].touchPoints;
  assert.deepEqual(got, [{ id: 1, x: 640, y: 500 }]);
  ws.close();
});

// 30 moves behind 30ms CDP replies: serialising them would take
// ~900ms; pipelined they all land in well under half a second, in
// order — the gesture cannot lag the finger on a remote Chrome.
test("touchMove bursts pipeline behind slow CDP replies", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 100 }] });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  const before = touchMoves().length;
  const t0 = Date.now();
  for (let i = 0; i < 30; i++) {
    send({ type: "touch", kind: "touchMove",
      points: [{ id: 1, x: 640, y: 100 + i * 10 }] });
  }
  await waitFor(() => touchMoves().length >= before + 30, 5000);
  const tookMs = Date.now() - t0;
  assert.ok(tookMs < 500, `30 pipelined moves took ${tookMs}ms`);
  const ys = touchMoves().slice(before).map((e) => e.touchPoints[0].y);
  assert.deepEqual(ys, Array.from({ length: 30 }, (_, i) => 100 + i * 10));
  ws.close();
});

// Backlog halves the rate Chrome generates, and a clean drain
// restores full rate: the viewer gets fewer, evenly spaced frames
// instead of bursts of stale ones.
test("adaptive frame rate halves under backlog and recovers", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const starts = () => fake.calls.filter((c) =>
    c.method === "Page.startScreencast" && c.target === tabId);
  await waitFor(() => starts().length >= 1);
  assert.equal(starts()[0].params.everyNthFrame, 1);
  // The viewer stops draining, like a phone on a slow connection:
  // frames pile up, the relay drops them, and after enough drops
  // the rate halves.
  ws._socket.pause();
  for (let i = 0; i < 60; i++) fake.emitFrame(tabId, 65536);
  await waitFor(() => starts().some((c) => c.params.everyNthFrame === 2),
    5000);
  const halved = starts().filter((c) => c.params.everyNthFrame === 2);
  assert.ok(halved.length >= 1, "rate never halved under backlog");
  // The viewer drains again: after a clean stretch the rate steps
  // back to full.
  ws._socket.resume();
  const clean = setInterval(() => fake.emitFrame(tabId, 32768), 200);
  try {
    await waitFor(() => starts().some((c) =>
      c.params.everyNthFrame === 1
      && starts().indexOf(c) > starts().indexOf(halved[0])), 8000);
  } finally {
    clearInterval(clean);
  }
  ws.close();
});

// The HTTP screenshot uses the same quality 60 as the screencast —
// it used to be 70, a bigger download for the same frame.
test("screenshot action uses quality 60 like the screencast", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const res = await fetch(`${BASE}/sessions/${created.session_id}/screenshot`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data, "AAAA");
  const shots = fake.calls.filter((c) =>
    c.method === "Page.captureScreenshot" && c.target === tabId);
  assert.ok(shots.length >= 1, "no captureScreenshot call recorded");
  for (const s of shots) assert.equal(s.params.quality, 60);
  ws.close();
});
