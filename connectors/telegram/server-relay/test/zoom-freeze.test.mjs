// Zoom freeze + deviation tests (row 66): the row-65 gestureZoom
// could strand the zoom — the slider stuck on 73, then a pinch
// stuck on 100 (max), and at 100 even touch died; a new navigation
// reset it (the page goes back to scale 1). The client kept sending
// (the slider value moved to 0) but the page never moved, for both
// the slider and the pinch — the shared relay-side path.
// The fix: the gesture factor is relative to confirmedScale (a scale
// a read actually confirmed), a failed read reverts lastPageScale to
// it, there is no "already there" early return on a possibly stale
// scale, the in-flight section is in try/finally so inFlight is
// ALWAYS cleared, the gesture and the landing read are bounded by
// timeouts, a landing that misses by >2% gets one correction
// gesture, and a timed-out/failed gesture clears stuck Chrome touch
// state with an empty touchCancel. The fake Chrome can hang a pinch
// gesture (no reply, no scale change) and fail a scale read, so
// these tests prove the recovery. Runs against a real relay process
// backed by the fake Chrome, like zoom-centre.test.mjs.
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
const PORT = 18785;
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
// exactly onto it (real Chrome pinch dead zone/overshoot), and
// corrections keep moving the scale after it first enters the
// band. Wait for rest (stable scale) inside the band.
async function waitRestBand(tabId, target, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let prev = pageScaleOf(tabId);
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const cur = pageScaleOf(tabId);
    if (cur !== prev) { prev = cur; stableSince = Date.now(); }
    if (Date.now() - stableSince >= 500
        && Math.abs(cur - target) / target <= 0.02) return cur;
  }
  throw new Error(`scale did not rest within 2% of ${target}; last ${pageScaleOf(tabId)}`);
}


function anchorOf(tabId, fx, fy) {
  return fake.pagePointUnder(tabId, fx, fy);
}

// Row 69: the relay zooms with REAL two-finger touch events, so a
// "gesture" is a dispatchTouchEvent with 2 touch points in the
// fake's CDP call log. Returns the 2-point touch events since mark
// (a fake.calls index), each as {type, midX, midY, dist}: the
// midpoint and finger distance in CSS px.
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

function touchCancelSince(mark) {
  return fake.touchEvents.slice(mark).filter((e) =>
    e.type === "touchCancel");
}

const two = (d) => ([
  { id: 1, x: 640 - d / 2, y: 450 },
  { id: 2, x: 640 + d / 2, y: 450 },
]);

const zoomScale = (v) => Math.pow(3, v / 100);

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-freeze-"));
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
      // Row 66: short gesture/read bounds so a hung gesture
      // recovers fast in the test (production defaults are 5000/3000).
      GESTURE_TIMEOUT_MS: "300",
      GESTURE_READ_TIMEOUT_MS: "200",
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

async function newSession() {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  return { tabId, ws, messages, send: (o) => ws.send(JSON.stringify(o)) };
}

// (a) A hung gesture must not freeze a later SLIDER zoom: the
// gesture never answers, the relay's gesture timeout fires, inFlight
// clears (with a touchCancel to clear any stuck Chrome touch state),
// and the next slider zoom still applies.
test("row 66: a hung gesture does not freeze a later slider zoom", async () => {
  const { tabId, ws, send } = await newSession();
  fake.hangNextPinchGesture(1);
  const touchMark = fake.touchEvents.length;
  send({ type: "zoom", value: 100 });
  // The hung gesture recovers: a touchCancel is sent and the scale
  // stays 1 (the gesture never landed).
  await waitFor(() => touchCancelSince(touchMark).length >= 1, 5000);
  assert.equal(pageScaleOf(tabId), 1,
    "a hung gesture must not change the scale");
  // And the next slider zoom still applies.
  send({ type: "zoom", value: 50 });
  await waitRestBand(tabId, zoomScale(50));
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(50)) / zoomScale(50) <= 0.02,
    `later slider zoom must land at ${zoomScale(50)}, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// (a2) The same hung gesture must not freeze a later PINCH zoom:
// both entry points go through gestureZoom, so both must recover.
test("row 66: a hung gesture does not freeze a later pinch zoom", async () => {
  const { tabId, ws, send } = await newSession();
  fake.hangNextPinchGesture(1);
  const touchMark = fake.touchEvents.length;
  send({ type: "zoom", value: 100 });
  await waitFor(() => touchCancelSince(touchMark).length >= 1, 5000);
  // Now pinch: claim the record, then zoom live.
  send({ type: "touch", kind: "touchStart", points: two(200) });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"), 5000);
  send({ type: "pinchZoom", ratio: 1.5 });
  await waitRestBand(tabId, 1.5);
  assert.ok(Math.abs(pageScaleOf(tabId) - 1.5) / 1.5 <= 0.02,
    `later pinch zoom must land at 1.5, got ${pageScaleOf(tabId)}`);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  ws.close();
});

// (b) A pinch frozen at max scale (slider 100, scale 3) recovers:
// hang the pinch's gesture, then a later slider zoom (back to 1)
// still applies.
test("row 66: a pinch frozen at max scale recovers and a later zoom applies", async () => {
  const { tabId, ws, send } = await newSession();
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  const touchMark = fake.touchEvents.length;
  send({ type: "touch", kind: "touchStart", points: two(200) });
  // Wait for THIS touchStart (a new one after the mark), not just
  // any touchStart — the zoom above already sent one. Only then arm
  // the hang, so it hangs the pinchZoom's move (the gesture), not
  // the finger-down touchStart (row 69: a 2-point touchStart is
  // the finger-down; the gesture is the move that follows it).
  await waitFor(() => fake.touchEvents.slice(touchMark).find(
    (e) => e.type === "touchStart"), 5000);
  fake.hangNextPinchGesture(1);
  send({ type: "pinchZoom", ratio: 1.5 });
  // The pinch gesture hangs; the timeout recovers it. The relay's
  // gesture timeout is 5000ms, so the touchCancel lands just after
  // that — the wait must be longer than the timeout it waits for.
  await waitFor(() => touchCancelSince(touchMark).length >= 1, 8000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02,
    "a hung pinch must not change the scale");
  // A later zoom (back to 1) still applies.
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  assert.equal(pageScaleOf(tabId), 1,
    "after a pinch freeze at max scale, zooming back to 1 must work");
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.5 });
  ws.close();
});

// (d) Touch still works after a hung gesture: the tap lands where
// the (confirmed) scale says it should, not where a stale optimistic
// scale would put it. At scale 3 a tap at frame (640, 450) must
// dispatch at CSS (213, 150).
test("row 66: touch still works after a hung gesture", async () => {
  const { tabId, ws, send } = await newSession();
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  fake.hangNextPinchGesture(1);
  const touchMark = fake.touchEvents.length;
  send({ type: "zoom", value: 50 });
  await waitFor(() => touchCancelSince(touchMark).length >= 1, 5000);
  // The page is still at scale 3 (the hung gesture never landed).
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02,
    "the hung zoom must leave the page at scale 3");
  const tapMark = fake.touchEvents.length;
  const restScale = pageScaleOf(tabId);
  send({ type: "touch", kind: "touchStart", points: [{ id: 1, x: 640, y: 450 }] });
  const tap = await waitFor(() => fake.touchEvents.slice(tapMark)
    .find((e) => e.type === "touchStart"), 5000);
  assert.equal(tap.touchPoints.length, 1, "the tap must dispatch one point");
  // Row 71: the zoom rests within 2% of 3, not exactly on it, so
  // the expected CSS point follows the actual rest scale.
  assert.equal(tap.touchPoints[0].x, Math.round(640 / restScale),
    `tap x must be 640/${restScale}, got ${tap.touchPoints[0].x}`);
  assert.equal(tap.touchPoints[0].y, Math.round(450 / restScale),
    `tap y must be 450/${restScale}, got ${tap.touchPoints[0].y}`);
  send({ type: "touch", kind: "touchEnd", points: [] });
  ws.close();
});

// (c) A new navigation resets the zoom state to scale 1: the page
// goes back to no-zoom (the user's observed recovery), and a zoom
// after it still works.
test("row 66: a new navigation resets the zoom state to scale 1", async () => {
  const { tabId, ws, messages, send } = await newSession();
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  const stateMark = messages.length;
  send({ type: "navigate", url: "https://www.google.com" });
  // Page.navigate resets the fake page to scale 1; the frameNavigated
  // event (what real Chrome fires) resets the relay's tracking.
  await waitFor(() => pageScaleOf(tabId) === 1, 5000);
  fake.emitNavigation(tabId, "https://www.google.com");
  await waitFor(() => messages.slice(stateMark).some((m) => m.type === "state"
    && Math.abs(m.pageScale - 1) < 0.001), 5000);
  assert.equal(pageScaleOf(tabId), 1,
    "navigation must reset the page to scale 1");
  // And zooming after the navigation still works.
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02,
    "zooming after a navigation must still reach scale 3");
  ws.close();
});

// (e) Repeated zoom-ins/outs keep the centre anchor (no drift),
// even when a scale read fails in the middle: the failed read
// reverts to the confirmed scale, and the landing correction closes
// any gap, so the anchor stays on (640, 450) and the scale lands
// where the slider says.
test("row 66: repeated zoom-ins/outs keep the centre anchor (no drift)", async () => {
  const { tabId, ws, send } = await newSession();
  fake.setScrollLimits(tabId, 0, 0);
  const centre = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(centre.x - 640) < 0.01 && Math.abs(centre.y - 450) < 0.01,
    `centre anchor before must be (640, 450), got (${centre.x}, ${centre.y})`);
  const steps = [100, 50, 0, 100, 63, 0, 100];
  for (let i = 0; i < steps.length; i++) {
    const v = steps[i];
    // Fail the scale read of the third zoom: the gesture lands but
    // the read returns nothing, so the relay must revert to the
    // confirmed scale and the NEXT zoom must still land exactly.
    if (i === 2) fake.failNextScaleRead(1);
    send({ type: "zoom", value: v });
    const want = zoomScale(v);
    await waitRestBand(tabId, want);
    const at = anchorOf(tabId, 640, 450);
    assert.ok(Math.abs(at.x - 640) < 0.01,
      `step ${i} (value ${v}): centre anchor x must stay 640, got ${at.x}`);
    assert.ok(Math.abs(at.y - 450) < 0.01,
      `step ${i} (value ${v}): centre anchor y must stay 450, got ${at.y}`);
    assert.ok(Math.abs(pageScaleOf(tabId) - want) / want <= 0.02,
      `step ${i} (value ${v}): scale must land at ${want}, got ${pageScaleOf(tabId)}`);
  }
  ws.close();
});

// (f) The row-65 corner case still holds after the row-66 change:
// a zoom button press while already zoomed into a corner keeps that
// corner's view centred (no jump), and zooming out from a corner
// ends with the page centred at scale 1.
test("row 66: zoom button in a corner keeps the corner centred; zoom-out ends centred", async () => {
  const { tabId, ws, send } = await newSession();
  fake.setScrollLimits(tabId, 0, 10000);
  // Zoom to 3, then pan the view to a corner (scroll right + down
  // in the fake's visual offset by zooming at an off-centre point
  // is not possible via the slider, so drive the corner by a pinch
  // at the corner midpoint first).
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  // Pinch at the corner midpoint (1000, 700) to move the view there.
  send({ type: "touch", kind: "touchStart", points: [
    { id: 1, x: 950, y: 700 }, { id: 2, x: 1050, y: 700 },
  ] });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"), 5000);
  send({ type: "pinchZoom", ratio: 1.2, midX: 1000, midY: 700 });
  await waitRestBand(tabId, 3.6);
  send({ type: "touch", kind: "touchEnd", points: [], pinchRatio: 1.2 });
  const corner = anchorOf(tabId, 640, 450);
  // Now the zoom button (slider) from this corner: the centre of the
  // CURRENT view must stay fixed (no jump to the page centre).
  const mark = fake.calls.length;
  send({ type: "zoom", value: 90 });
  const want = zoomScale(90);
  await waitRestBand(tabId, want);
  const kept = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(kept.x - corner.x) < 0.01,
    `corner view x must stay ${corner.x}, got ${kept.x}`);
  assert.ok(Math.abs(kept.y - corner.y) < 0.01,
    `corner view y must stay ${corner.y}, got ${kept.y}`);
  const gestures = gestureCallsSince(mark);
  assert.ok(gestures.length >= 1, "a gesture must be sent for the button zoom");
  // Zoom out from the corner: back to scale 1 the page is centred
  // (visual offset 0), not stuck at the corner.
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 8000);
  const centred = anchorOf(tabId, 640, 450);
  assert.ok(Math.abs(centred.x - 640) < 0.01,
    `after zoom-out the centre must be 640, got ${centred.x}`);
  assert.ok(Math.abs(centred.y - 450) < 0.01,
    `after zoom-out the centre must be 450, got ${centred.y}`);
  ws.close();
});
