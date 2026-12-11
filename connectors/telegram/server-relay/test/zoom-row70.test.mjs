// Row-70 zoom tests: the three remaining zoom bugs, against a
// real relay process backed by the fake Chrome with a pinch that
// UNDERSHOOTS (pinchUndershoot 0.8 — each move applies only 80%
// of the distance ratio, the live-measured behaviour of real
// Chrome 158 on a short pinch). The reconciler is disabled (60s)
// so it cannot mask the fix: the slider must be corrected by the
// gesture's own converge loop, not by a later reconciler pass.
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
const PORT = 18790;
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
      "Authorization": `Bearer ${SECRET}`,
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

async function waitFor(predicate, timeoutMs = 8000, stepMs = 50) {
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

const isScaleRead = (c) => c.method === "Runtime.evaluate"
  && c.params && String(c.params.expression).includes("visualViewport");

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10, pinchUndershoot: 0.8 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom70-"));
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
      SCALE_RECONCILE_MS: "60000",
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

async function newViewerSession() {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  return { tabId, ws, messages, send: (o) => ws.send(JSON.stringify(o)) };
}

// Bug 2: a slider pinch must NEVER produce a tap. The standalone
// pinch ends with touchCancel (not touchEnd), so Chrome cannot read
// the barely-moved points as a tap on the element under the anchor
// (the Gemini "Create" chip in the 71s video). The fake records a
// tap for a touchStart+touchEnd whose points barely moved, and
// none for a touchCancel.
test("row 70 bug 2: a slider zoom produces no tap", async () => {
  const { tabId, ws, send } = await newViewerSession();
  const tapsBefore = fake.taps.length;
  const touchBefore = fake.touchEvents.length;
  send({ type: "zoom", value: 50 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1.732) < 0.05, 8000);
  assert.equal(fake.taps.length, tapsBefore,
    `a slider zoom must not tap anything, got ${fake.taps.length - tapsBefore} tap(s)`);
  // And the pinch really did end with touchCancel, not touchEnd.
  const events = fake.touchEvents.slice(touchBefore);
  assert.ok(events.some((e) => e.type === "touchCancel"),
    "the slider pinch must end with touchCancel");
  assert.ok(!events.some((e) => e.type === "touchEnd"),
    "the slider pinch must not send any touchEnd");
  ws.close();
});

// Control for the test above: the fake's tap model does fire for a
// real tap, so the no-tap assertion would catch a pinch that tapped.
test("row 70 bug 2 control: a real tap is recorded as a tap", async () => {
  const { ws, send } = await newViewerSession();
  const tapsBefore = fake.taps.length;
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 100, y: 100 }] });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchStart"));
  send({ type: "touch", kind: "touchEnd", points: [] });
  await waitFor(() => fake.taps.length > tapsBefore, 5000);
  assert.equal(fake.taps.length, tapsBefore + 1,
    "one tap must be recorded for a touchStart+touchEnd");
  ws.close();
});

// Bug 1: the button zoom-out must reach 0 even when every pinch
// undershoots. From slider 50 (~1.70 with undershoot 0.8) back to
// 0, the converge loop iterates from fresh reads until the scale
// lands at 1.0 — the old stall left it at ~1.15-1.28 (slider
// 11-13) because the per-step ratio fell in the dead zone and the
// no-progress bail-out gave up.
test("row 70 bug 1: zoom-out reaches 1.0 despite an undershooting pinch", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 50 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1.732) < 0.05, 8000);
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 10000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 1) < 0.001,
    `zoom-out must land at scale 1, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// Bug 1, dead-zone push: the last stretch to 1.0 has a factor
// inside the dead zone (0.95-1.05), where a pinch moves nothing.
// The converge loop pushes such a factor just outside the dead
// zone (0.94), so the zoom lands at 1.0 instead of stalling just
// above it. Setup: zoom to 17 (~1.22) and wait for the state
// broadcast carrying that scale — the broadcast only goes out
// once the gesture (including its converge loop) is done, so the
// zoom-out below starts from a settled scale instead of racing
// the setup gesture (which would leave the scale mid-converge
// and the zoom-out landing within tolerance but not at 1.0).
test("row 70 bug 1: the dead-zone push lands the last stretch to 1.0", async () => {
  const { tabId, ws, messages, send } = await newViewerSession();
  send({ type: "zoom", value: 17 });
  await waitFor(() => messages.some((m) => m.type === "state"
    && Math.abs(m.pageScale - 1.205) < 0.05), 10000);
  const mid = pageScaleOf(tabId);
  assert.ok(mid > 1.1 && mid < 1.3,
    `setup: scale after zoom 17 must be ~1.2, got ${mid}`);
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 10000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 1) < 0.001,
    `zoom-out from ${mid} must land at scale 1, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// Bug 3: the drag path is lightweight. Two zoom messages sent
// back-to-back (a drag) must not do a scale read between the first
// gesture's touchStart and the second's: the mid-drag gesture
// skips the read/settle/correction entirely and goes straight to
// the next target, so a drag costs only the pinch dispatches.
test("row 70 bug 3: a mid-drag gesture does no scale read", async () => {
  const { tabId, ws, send } = await newViewerSession();
  const markCalls = fake.calls.length;
  send({ type: "zoom", value: 10 });
  send({ type: "zoom", value: 50 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1.732) < 0.05, 8000);
  const slice = fake.calls.slice(markCalls);
  // The two initial gestures are the first two 2-point touchStarts
  // in the slice (later touchStarts are the end-of-drag corrections).
  const starts = [];
  slice.forEach((c, i) => {
    if (c.method === "Input.dispatchTouchEvent"
      && c.params && c.params.type === "touchStart"
      && c.params.touchPoints && c.params.touchPoints.length === 2) {
      starts.push(i);
    }
  });
  assert.ok(starts.length >= 2,
    `two drag gestures must have run, got ${starts.length} touchStart(s)`);
  const readsBetween = slice
    .slice(starts[0], starts[1]).filter(isScaleRead);
  assert.equal(readsBetween.length, 0,
    `no scale read may happen between the two drag gestures, got ${readsBetween.length}`);
  ws.close();
});
