// Zoom centring + slider lag tests for the relay (round 4,
// stage 3, rows 59-61; row 65): the slider zoom is fire-and-forget
// (no screenshot awaited per move, like the live pinch zoom) and
// every zoom keeps its anchor fixed — the viewport centre for the
// slider, the fingers' midpoint for a pinch — with a synthesised
// pinch gesture (row 65), NOT with window.scrollBy: scrollBy only
// works where the page can scroll, and pages almost never scroll
// sideways (so the old anchor went middle-left on a scrollable
// page) nor at all on a short page (so it went top-left). The fake
// Chrome models the visual viewport (visX/visY) and a page's
// scrollable range, so the tests read back the page point under the
// anchor and prove it does not move — on a page that cannot scroll
// and on a page that scrolls only vertically. Runs against a real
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

// Row 71: a zoom converges to within 2% of its target, not
// exactly onto it, and corrections keep moving the scale after it
// first enters the band. Wait until the scale is stable (rest)
// before sampling it or sending the next zoom, so assertions use
// the settled scale the relay itself tracks.
async function waitRestScale(tabId, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let prev = pageScaleOf(tabId);
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const cur = pageScaleOf(tabId);
    if (cur !== prev) { prev = cur; stableSince = Date.now(); }
    if (Date.now() - stableSince >= 500) return cur;
  }
  throw new Error("scale did not come to rest");
}

function anchorOf(tabId, fx, fy) {
  return fake.pagePointUnder(tabId, fx, fy);
}

function screenshotCount() {
  return fake.calls.filter((c) => c.method === "Page.captureScreenshot").length;
}

// Row 69: the relay zooms with REAL two-finger touch events, so a
// "gesture" is a dispatchTouchEvent with 2 touch points in the
// fake's CDP call log — a touchStart with 2 fresh points (a
// standalone slider zoom) or a touchMove with 2 points (a live
// finger pinch, moving the fingers the client put down). Returns
// the 2-point touch events since mark (a fake.calls index), each
// as {type, midX, midY, dist}: the midpoint and finger distance
// in CSS px. The midpoint is in layout CSS coordinates, so it is
// compared against the layout point under the frame point
// (anchorOf), not against the frame coordinates themselves.
function gestureCallsSince(mark) {
  return fake.calls.slice(mark).filter((c) =>
    c.method === "Input.dispatchTouchEvent"
    && Array.isArray(c.params.touchPoints)
    && c.params.touchPoints.length === 2)
    .map((c) => {
      const tp = c.params.touchPoints;
      return {
        type: c.params.type,
        midX: (tp[0].x + tp[1].x) / 2,
        midY: (tp[0].y + tp[1].y) / 2,
        dist: Math.hypot(tp[1].x - tp[0].x, tp[1].y - tp[0].y),
      };
    });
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
// light motion frames deliver the gesture; row 78 allows exactly
// one settled full-viewport screenshot after motion stops, never
// one per zoom message.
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
  send({ type: "zoom", value: 90 });
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  // And the state carries the scale back (the slider sync). The
  // broadcast follows the gesture's settle read, so it lands just
  // after the scale — wait for it, do not assert it arrived already.
  await waitFor(() => messages.slice(mark).some((m) => m.type === "state"
    && Math.abs(m.pageScale - 3) / 3 <= 0.02), 10000);
  await new Promise((r) => setTimeout(r, 900));
  assert.ok(screenshotCount() <= before + 1,
    `at most one settled screenshot may follow a slider zoom burst (was ${before}, now ${screenshotCount()})`);
  ws.close();
});

// (b, row 65) A slider zoom keeps the viewport centre fixed on a
// page that CANNOT scroll at all (a short form page, like the AWS
// signup): the centre (640, 450) is the same page point before and
// after the zoom to 3, and the anchor is held by a synthesised
// pinch gesture centred on (640, 450) — not by scrollBy, which
// cannot move on this page.
test("row 65: slider zoom to 3 keeps the centre fixed on a page that cannot scroll", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 0);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const before = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(before.x - 640) < 0.01 && Math.abs(before.y - 450) < 0.01,
    `centre anchor before the zoom must be (640, 450), got (${before.x}, ${before.y})`);
  const mark = fake.calls.length;
  const s0 = pageScaleOf(tabId);
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  const gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the zoom");
  // CDP points are visual-viewport-relative: the midpoint for a
  // frame anchor (640, 450) at scale s0 is (640/s0, 450/s0).
  assert.ok(Math.abs(gestures[0].midX - 640 / s0) < 1,
    `the pinch CDP midpoint x must be 640/${s0}, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - 450 / s0) < 1,
    `the pinch CDP midpoint y must be 450/${s0}, got ${gestures[0].midY}`);
  assert.equal(scrollByCallsSince(mark).length, 0,
    "no scrollBy may be sent: the anchor must not rely on scrolling");
  const after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - 640) < 0.01,
    `centre anchor x after zoom to 3 must stay 640, got ${after.x}`);
  assert.ok(Math.abs(after.y - 450) < 0.01,
    `centre anchor y after zoom to 3 must stay 450, got ${after.y}`);
  ws.close();
});

// (b, row 65, vertically scrollable) The same zoom on a page that
// scrolls vertically but NOT sideways: the old scrollBy anchor
// went middle-left (the vertical anchor worked, the horizontal one
// clamped to 0). The gesture keeps the centre fixed on both axes.
test("row 65: slider zoom keeps the centre fixed on a page that scrolls only vertically", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 10000);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  const mark = fake.calls.length;
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  const after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - 640) < 0.01,
    `centre anchor x must stay 640 on a vertically-scrollable page, got ${after.x}`);
  assert.ok(Math.abs(after.y - 450) < 0.01,
    `centre anchor y must stay 450 on a vertically-scrollable page, got ${after.y}`);
  assert.equal(scrollByCallsSince(mark).length, 0,
    "no scrollBy may be sent: the anchor must not rely on scrolling");
  ws.close();
});

// (b, round trip) Zooming back out returns the anchor to the
// centre: from scale 3 to 1 the centre stays the same page point.
test("slider zoom out keeps the centre fixed", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 0);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  const mark = fake.calls.length;
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  const after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - 640) < 0.01,
    `centre anchor x after zoom out must be 640, got ${after.x}`);
  assert.ok(Math.abs(after.y - 450) < 0.01,
    `centre anchor y after zoom out must be 450, got ${after.y}`);
  const gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the zoom out");
  assert.ok(Math.min(...gestures.map((g) => g.dist)) < 200,
    `the zoom-out pinch must bring the fingers together, got dists ${gestures.map((g) => g.dist).join(", ")}`);
  ws.close();
});

// (row 65, dynamic anchor — a) The zoom button anchors at the
// centre of the CURRENTLY VISIBLE area — not the centre of the
// whole page and not a corner. Zoom in, move to a corner (panned
// right while zoomed, scrolled down), then zoom in further with
// the button: the centre of the current view (a page point in the
// corner region) stays fixed — the location does NOT jump or
// change. The page scrolls vertically but not sideways (the
// middle-left shape), so a scrollBy anchor would fail the
// horizontal axis here.
test("row 65 (a): zoom button while already zoomed into a corner keeps that corner's view centred, no jump", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 2000);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // Zoom in first (value 50 -> scale ~1.73).
  send({ type: "zoom", value: 50 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - Math.sqrt(3)) / Math.sqrt(3) <= 0.02, 10000);
  // The user moved to a corner while zoomed in: panned right
  // (visual viewport) and scrolled down (document scroll). The
  // centre of the currently visible area is a page point in the
  // corner region now — not the page's (640, 450).
  const tab = fake.targets.get(tabId);
  tab.visX = 800;
  tab.scrollY = 600;
  const before = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(before.x - 640) > 100,
    `the corner view's centre x must differ from the page centre, got ${before.x}`);
  assert.ok(Math.abs(before.y - 450) > 100,
    `the corner view's centre y must differ from the page centre, got ${before.y}`);
  const mark = fake.calls.length;
  const s0 = pageScaleOf(tabId);
  send({ type: "zoom", value: 100 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, 10000);
  const gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the zoom");
  // CDP points are visual-viewport-relative: the midpoint for a
  // frame anchor (640, 450) at scale s0 is (640/s0, 450/s0).
  assert.ok(Math.abs(gestures[0].midX - 640 / s0) < 1,
    `the pinch CDP midpoint x must be 640/${s0}, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - 450 / s0) < 1,
    `the pinch CDP midpoint y must be 450/${s0}, got ${gestures[0].midY}`);
  const after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - before.x) < 0.01,
    `the corner view's centre must not jump: x was ${before.x}, now ${after.x}`);
  assert.ok(Math.abs(after.y - before.y) < 0.01,
    `the corner view's centre must not jump: y was ${before.y}, now ${after.y}`);
  ws.close();
});

// (row 65, zoom-out — b) Zooming out with the button pulls back
// from wherever the user is (even a corner): zoom in, move to a
// corner, then zoom out — first to an intermediate scale, where the
// corner view's centre stays fixed (the content shrinks toward the
// centre, no jump), then to scale 1, where the visual offset is
// back to 0 (the page is centred, not left stuck at the corner).
test("row 65 (b): button zoom-out from a corner pulls back and ends with the page centred at scale 1", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 2000);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 100 });
  await waitRestScale(tabId);
  // The user moved to a corner while zoomed in.
  const tab = fake.targets.get(tabId);
  tab.visX = 800;
  tab.scrollY = 600;
  const before = anchorOf(tabId, 640, 450);
  // Pull back to an intermediate scale (value 63 -> scale ~2):
  // the corner view's centre stays fixed.
  let mark = fake.calls.length;
  const s0 = pageScaleOf(tabId);
  send({ type: "zoom", value: 63 });
  await waitRestScale(tabId);
  assert.ok(Math.abs(pageScaleOf(tabId) - 2) / 2 <= 0.02,
    `pull-back must rest near scale 2, got ${pageScaleOf(tabId)}`);
  let gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the pull-back");
  assert.ok(Math.abs(gestures[0].midX - 640 / s0) < 1,
    `the pull-back pinch CDP midpoint x must be 640/${s0}, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - 450 / s0) < 1,
    `the pull-back pinch CDP midpoint y must be 450/${s0}, got ${gestures[0].midY}`);
  let after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - before.x) < 0.05,
    `the corner view's centre must stay fixed while pulling back: x was ${before.x}, now ${after.x}`);
  assert.ok(Math.abs(after.y - before.y) < 0.05,
    `the corner view's centre must stay fixed while pulling back: y was ${before.y}, now ${after.y}`);
  // All the way out to scale 1: the page is centred (visual
  // offset back to 0), not left stuck at the corner.
  mark = fake.calls.length;
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the zoom out");
  assert.ok(Math.abs(tab.visX || 0) < 0.01,
    `visX at scale 1 must be ~0 (page centred), got ${tab.visX}`);
  assert.ok(Math.abs(tab.visY || 0) < 0.01,
    `visY at scale 1 must be ~0 (page centred), got ${tab.visY}`);
  ws.close();
});

// (row 65, zoom-out, no corner) Zooming out to scale 1 from the
// middle returns to the main page centre: the centre anchor stays
// fixed throughout and the visual offset is back to 0.
test("row 65: zooming out to scale 1 returns to the main page centre", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 2000);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "zoom", value: 100 });
  await waitRestScale(tabId);
  // The user scrolled down to a corner while zoomed in.
  const tab = fake.targets.get(tabId);
  tab.scrollY = 600;
  const before = anchorOf(tabId, 640, 450);
  const mark = fake.calls.length;
  const s0 = pageScaleOf(tabId);
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  const gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the zoom out");
  assert.ok(Math.abs(gestures[0].midX - 640 / s0) < 1,
    `the zoom-out pinch CDP midpoint x must be 640/${s0}, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - 450 / s0) < 1,
    `the zoom-out pinch CDP midpoint y must be 450/${s0}, got ${gestures[0].midY}`);
  const after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - before.x) < 0.01,
    `the centre anchor must stay fixed while zooming out: x was ${before.x}, now ${after.x}`);
  assert.ok(Math.abs(after.y - before.y) < 0.01,
    `the centre anchor must stay fixed while zooming out: y was ${before.y}, now ${after.y}`);
  // At scale 1 the visual offset is back to 0: the page is
  // centred on the anchor, not drifted to a corner.
  assert.ok(Math.abs(tab.visX || 0) < 0.01,
    `visX at scale 1 must be ~0, got ${tab.visX}`);
  assert.ok(Math.abs(tab.visY || 0) < 0.01,
    `visY at scale 1 must be ~0, got ${tab.visY}`);
  ws.close();
});

// (c, row 65) A pinch zoom keeps the fingers' midpoint fixed on a
// page that cannot scroll: from scale 1 a pinch with ratio 2 and
// midpoint (320, 225) targets scale 2, and the page point under
// (320, 225) does not move.
test("row 65: pinch zoom keeps the fingers' midpoint fixed on a page that cannot scroll", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 0);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // Two fingers down: claims the pinch record.
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  const before = anchorOf(tabId, 320, 225);
  const callMark = fake.calls.length;
  send({ type: "pinchZoom", ratio: 2, midX: 320, midY: 225 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 2) < 0.01, 5000);
  const gestures = gestureCallsSince(callMark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the pinch");
  assert.ok(Math.abs(gestures[0].midX - before.x) < 1,
    `the pinch must centre on the midpoint x=${before.x}, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - before.y) < 1,
    `the pinch must centre on the midpoint y=${before.y}, got ${gestures[0].midY}`);
  assert.ok(Math.abs(gestures[0].dist - 400) < 1,
    `the pinch-out move must spread the fingers to dist 400, got ${gestures[0].dist}`);
  assert.equal(scrollByCallsSince(callMark).length, 0,
    "no scrollBy may be sent: the anchor must not rely on scrolling");
  const after = anchorOf(tabId, 320, 225);
  assert.ok(Math.abs(after.x - before.x) < 0.01,
    `midpoint anchor x must stay ${before.x}, got ${after.x}`);
  assert.ok(Math.abs(after.y - before.y) < 0.01,
    `midpoint anchor y must stay ${before.y}, got ${after.y}`);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 2 });
  ws.close();
});

// (c, fallback) A pinch zoom with no midpoint falls back to the
// viewport centre (640, 450): ratio 2 from scale 1, on a page
// that cannot scroll — the centre stays fixed.
test("pinch zoom without a midpoint falls back to the centre", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 0);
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
  const gestures = gestureCallsSince(callMark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the pinch");
  assert.ok(Math.abs(gestures[0].midX - 640) < 1,
    `the fallback pinch must centre on x=640, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - 450) < 1,
    `the fallback pinch must centre on y=450, got ${gestures[0].midY}`);
  const after = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(after.x - 640) < 0.01,
    `centre anchor x must stay 640, got ${after.x}`);
  assert.ok(Math.abs(after.y - 450) < 0.01,
    `centre anchor y must stay 450, got ${after.y}`);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 2 });
  ws.close();
});

// (row 65, pinch — c) A pinch OUT follows the fingers' midpoint
// too: from scale 3, a pinch with ratio 0.5 and midpoint
// (320, 225) targets scale 1.5, and the page point under the
// midpoint does not move — the zoom follows the fingers in both
// directions, on a page that cannot scroll. (Pinching all the way
// out to scale 1 centres the page instead — the visual offset
// clamps to 0 there, as the button zoom-out test proves.)
test("row 65 (c): pinch out follows the fingers' midpoint", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  fake.setScrollLimits(tabId, 0, 0);
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // Get to scale ~3 first (button zoom; converges within 2%).
  send({ type: "zoom", value: 100 });
  const s0 = await waitRestScale(tabId);
  // Two fingers down: claims the pinch record.
  let mark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.slice(mark).find(
    (e) => e.type === "touchStart"), 5000);
  const before = anchorOf(tabId, 320, 225);
  const callMark = fake.calls.length;
  send({ type: "pinchZoom", ratio: 0.5, midX: 320, midY: 225 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - s0 * 0.5) / (s0 * 0.5) <= 0.02, 10000);
  const gestures = gestureCallsSince(callMark);
  assert.ok(gestures.length >= 1, "a pinch gesture must be sent for the pinch out");
  assert.ok(Math.abs(gestures[0].midX - 320 / s0) < 1,
    `the pinch CDP midpoint x must be 320/${s0}, got ${gestures[0].midX}`);
  assert.ok(Math.abs(gestures[0].midY - 225 / s0) < 1,
    `the pinch CDP midpoint y must be 225/${s0}, got ${gestures[0].midY}`);
  assert.ok(Math.abs(gestures[0].dist - 100 / s0) < 1,
    `the pinch-in move must bring the fingers to CDP dist ${100 / s0}, got ${gestures[0].dist}`);
  const after = anchorOf(tabId, 320, 225);
  assert.ok(Math.abs(after.x - before.x) < 0.01,
    `midpoint anchor x must stay ${before.x}, got ${after.x}`);
  assert.ok(Math.abs(after.y - before.y) < 0.01,
    `midpoint anchor y must stay ${before.y}, got ${after.y}`);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 0.5 });
  ws.close();
});

// Rapid slider zooms all apply and the latest wins: the handler
// is fire-and-forget and the gestures coalesce, so a fast drag
// must not lose the final value behind a queued gesture.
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
