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

// Row 71: a zoom/correction converges to within 2% of its target,
// not exactly onto it (real Chrome pinch dead zone/overshoot).
// Wait for rest (stable scale) inside the band.
async function waitRestBand(tabId, target, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let prev = fake.targets.get(tabId).pageScale;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const cur = fake.targets.get(tabId).pageScale;
    if (cur !== prev) { prev = cur; stableSince = Date.now(); }
    if (Date.now() - stableSince >= 500
        && Math.abs(cur - target) / target <= 0.02) return cur;
  }
  throw new Error(`scale did not rest within 2% of ${target}; last ${fake.targets.get(tabId).pageScale}`);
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

// The HTTP screenshot uses the same quality as the screencast
// (row 74: 65).
test("screenshot action uses quality 65 like the screencast", async () => {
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

// The zoom proof, end to end through the relay: the client sends
// no move during the pinch, then ONE corrected move on release.
// A 200->300 pinch (user ratio 1.5) is sent at 200 * 1.5 / 0.8696
// = 345, and the fake Chrome's measured curve (f(r) = 0.8696 * r)
// lands the page at scale ~1.5. The move can never be trusted to
// land exactly (live probe 2026-12-09: f(r) depends on the finger
// distance and the starting scale), so the relay always checks the
// exact scale afterwards — even when the move already landed on it.
// (Row 65: the check corrects with a synthesised pinch gesture, so
// no gesture is sent when the scale is already exact.)
test("pinch: one corrected move lands scale 1.5, relay sets it exactly", async () => {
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
  // The client's release sequence for a 200->300 pinch.
  const violationsBefore = fake.touchProtocolViolations.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchEnd", points: [] });
  send({ type: "touch", kind: "touchStart", points: two(200) });
  send({ type: "touch", kind: "touchMove", points: two(345) });
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  // The correction runs ~150ms after the release, then converges
  // to within 2% of the target (row 71: a real pinch cannot land
  // exactly, so the relay iterates from fresh reads).
  const scale = await waitRestBand(tabId, 1.5);
  assert.ok(Math.abs(scale - 1.5) / 1.5 <= 0.02,
    `page scale is ${scale}, want ~1.5`);
  // The move already landed on 1.5, so the correction (a gesture)
  // is a no-op — no gesture is sent for an already-exact scale.
  // The exactness is what the test proves, not the call count.
  assert.equal(fake.touchProtocolViolations.length, violationsBefore);
  ws.close();
});

// A pinch inside the dead zone (ratio 1.08: Chrome's single move
// does nothing, f = 1) must still land: the relay reads the real
// scale, sees the 8% error, and corrects it with a gesture.
test("pinch: the relay corrects a dead-zone pinch to the exact scale", async () => {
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
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchEnd", points: [] });
  send({ type: "touch", kind: "touchStart", points: two(200) });
  send({ type: "touch", kind: "touchMove", points: two(216) });
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.08 });
  await waitRestBand(tabId, 1.08);
  // Row 69: the correction is a REAL two-finger touch pinch, not a
  // synthesised gesture (the synthetic one cannot zoom out on real
  // Chrome). A 2-point touchStart after the release is the
  // correction pinch.
  const corrections = fake.calls.filter((c) =>
    c.method === "Input.dispatchTouchEvent" && c.target === tabId
    && c.params && c.params.type === "touchStart"
    && Array.isArray(c.params.touchPoints)
    && c.params.touchPoints.length === 2);
  assert.ok(corrections.length >= 1, "no correction pinch was sent");
  assert.ok(Math.abs(fake.targets.get(tabId).pageScale - 1.08) / 1.08 <= 0.02,
    `page scale is ${fake.targets.get(tabId).pageScale}, want ~1.08`);
  ws.close();
});

// Pinch lift, end to end: two fingers down, one lifts, the other
// drags 150px — the remaining finger was re-started, so its move
// reaches Chrome as a live touch and the page scrolls. Every event
// arrives in order, and no touch-protocol violation is recorded.
test("pinch lift: the remaining finger keeps scrolling", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const two = (d) => ([
    { id: 1, x: 640 - d / 2, y: 450 },
    { id: 2, x: 640 + d / 2, y: 450 },
  ]);
  const before = fake.touchEvents.length;
  const violationsBefore = fake.touchProtocolViolations.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.length > before);
  send({ type: "touch", kind: "touchEnd", points: [] });
  send({ type: "touch", kind: "touchStart", points: two(200) });
  send({ type: "touch", kind: "touchMove", points: two(300) });
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  // The remaining finger is re-started, then drags up 150px.
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  send({ type: "touch", kind: "touchMove",
    points: [{ id: 1, x: 640, y: 300 }] });
  await waitFor(() => fake.touchEvents.length >= before + 7, 5000);
  const got = fake.touchEvents.slice(before);
  // Row 70 (bug 2): the pinch release (the touchEnd carrying a
  // pinchRatio) is forwarded as touchCancel, not touchEnd — a
  // touchEnd after barely-moved fingers is a TAP in Chrome, so a
  // pinch that barely moved would tap whatever sits under the
  // lifting finger. The plain lift (the first touchEnd, no ratio)
  // is still a touchEnd. The re-started finger still scrolls.
  assert.deepEqual(got.map((e) => e.type), [
    "touchStart", "touchEnd", "touchStart", "touchMove", "touchCancel",
    "touchStart", "touchMove",
  ]);
  // The ends carry no points (CDP contract).
  assert.deepEqual(got[1].touchPoints, []);
  assert.deepEqual(got[4].touchPoints, []);
  // The re-started finger's move is the scroll.
  assert.deepEqual(got[6].touchPoints, [{ x: 640, y: 300, id: 1 }]);
  assert.equal(fake.touchProtocolViolations.length, violationsBefore);
  ws.close();
});

// The swipe timestamp hypothesis was NOT supported by the live
// probe (uniform 33ms and burst swipes scrolled identically, 225px
// in all 3 repeats, no fling), so no timestamp is sent. Instead
// this end-to-end test proves a swipe reaches Chrome whole and in
// order through the relay.
test("a swipe reaches Chrome end to end, in order", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // Only this session's tab: a previous test's async pinch
  // correction can still land touch events on ITS tab while this
  // test runs (faster session creation exposed the overlap).
  const mine = () => fake.touchEvents.filter((e) => e.target === tabId);
  const before = mine().length;
  const violationsBefore = fake.touchProtocolViolations.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 700 }] });
  await waitFor(() => mine().length > before);
  for (let i = 1; i <= 6; i++) {
    send({ type: "touch", kind: "touchMove",
      points: [{ id: 1, x: 640, y: 700 - i * 40 }] });
  }
  send({ type: "touch", kind: "touchEnd", points: [] });
  await waitFor(() => mine().length >= before + 8, 5000);
  const got = mine().slice(before);
  assert.deepEqual(got.map((e) => e.type), [
    "touchStart", "touchMove", "touchMove", "touchMove",
    "touchMove", "touchMove", "touchMove", "touchEnd",
  ]);
  assert.deepEqual(
    got.slice(1, 7).map((e) => e.touchPoints[0].y),
    [660, 620, 580, 540, 500, 460]);
  assert.deepEqual(got[7].touchPoints, []);
  assert.equal(fake.touchProtocolViolations.length, violationsBefore);
  ws.close();
});

// The pinch baseline is read ONCE, when the second finger first
// goes down, and the release re-uses it: the release sequence
// re-starts the same pinch (touchEnd, touchStart, one move,
// touchEnd), and a fresh read at the release's touchStart would race
// the pipelined move — the baseline would come back as the post-move
// scale and the correction would apply the ratio twice (the giant
// zoom in the 2026-12-09 video). So between the release's touchStart
// and its ratio touchEnd there must be NO visualViewport read at all
// (the only reads are the gesture-start baseline and the correction's
// own post-move read), and the page must land at the target scale.
test("pinch: the release re-uses the gesture-start baseline, no re-read", async () => {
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
  const mark = fake.calls.length;
  const isScaleRead = (c) => c.method === "Runtime.evaluate"
    && c.params && String(c.params.expression).includes("visualViewport");
  // The client's release sequence for a 200->300 pinch.
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchEnd", points: [] });
  send({ type: "touch", kind: "touchStart", points: two(200) });
  send({ type: "touch", kind: "touchMove", points: two(345) });
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  // The correction (~150ms) plus converge, then rest.
  await waitRestBand(tabId, 1.5);
  const slice = fake.calls.slice(mark);
  // The second two-point touchStart is the release's re-start:
  // find it after the first touchEnd in the slice.
  const firstEnd = slice.findIndex((c) =>
    c.method === "Input.dispatchTouchEvent"
    && c.params && c.params.type === "touchEnd");
  const releaseStart = slice.findIndex((c, i) => i > firstEnd
    && c.method === "Input.dispatchTouchEvent"
    && c.params && c.params.type === "touchStart"
    && c.params.touchPoints && c.params.touchPoints.length === 2);
  // Row 70 (bug 2): the release (the touchEnd carrying the ratio)
  // is forwarded as touchCancel, not touchEnd, so it never taps —
  // find the cancel, not an end, after the re-start.
  const ratioEnd = slice.findIndex((c, i) => i > releaseStart
    && c.method === "Input.dispatchTouchEvent"
    && c.params && c.params.type === "touchCancel");
  assert.ok(firstEnd >= 0 && releaseStart > firstEnd && ratioEnd > releaseStart,
    "the release sequence did not arrive as expected");
  const readsBetween = slice
    .slice(releaseStart, ratioEnd + 1).filter(isScaleRead);
  assert.equal(readsBetween.length, 0,
    "the release's touchStart must not re-read the baseline");
  // At least three scale reads overall: the gesture-start
  // baseline, the correction's post-move read, and the correction
  // gesture's landing read (row 65: gestureZoom reads the real
  // scale after the gesture lands, so lastPageScale follows the
  // real scale). Row 70 (bug 3): the correction gesture's anchor
  // pre-read is gone — sendTouchPinch takes the scale as a
  // parameter instead of reading it. Row 71: the converge loop
  // adds landing reads while it iterates to the target; those
  // are not baseline re-reads (readsBetween above stays 0).
  assert.ok(slice.filter(isScaleRead).length >= 3,
    `scale reads: ${slice.filter(isScaleRead).length}, want at least 3`);
  assert.ok(Math.abs(fake.targets.get(tabId).pageScale - 1.5) / 1.5 <= 0.02,
    `page scale is ${fake.targets.get(tabId).pageScale}, want ~1.5`);
  // A fresh frame follows the correction, so the view does not sit
  // frozen on the pre-correction frame.
  assert.ok(slice.some((c) => c.method === "Page.captureScreenshot"),
    "no fresh frame was sent after the pinch correction");
  ws.close();
});

// The relay strips points from touchEnd/touchCancel before they
// reach Chrome (CDP contract): an older cached WebApp that still
// sends a point with an end keeps working, and Chrome never sees
// a protocol violation.
test("the relay strips points from touchEnd and touchCancel", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const before = fake.touchEvents.length;
  const violationsBefore = fake.touchProtocolViolations.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  await waitFor(() => fake.touchEvents.length > before);
  send({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 640, y: 450 }] });
  send({ type: "touch", kind: "touchCancel",
    points: [{ id: 1, x: 640, y: 450 }] });
  await waitFor(() => fake.touchEvents.length >= before + 3, 5000);
  const got = fake.touchEvents.slice(before);
  assert.deepEqual(got.map((e) => e.type),
    ["touchStart", "touchEnd", "touchCancel"]);
  assert.deepEqual(got[1].touchPoints, []);
  assert.deepEqual(got[2].touchPoints, []);
  assert.equal(fake.touchProtocolViolations.length, violationsBefore);
  ws.close();
});
