// Row-71 zoom tests: the row-70 fix stalled live (zoom-out stuck
// below slider 15, still laggy/steppy) because the fake's linear
// pinchUndershoot model had no real dead zone. These tests run
// against the fake's "real" pinch model — the response curve
// measured live on Chrome 158 (2026-12-11): small finger ratios
// at a small starting distance do NOTHING (0.87 from scale 1.13
// at d0=200 moved the scale by 0), several moves accumulate, and
// a larger starting distance breaks the dead zone. With the
// row-70 code (one move, d0=200, factor = target/actual, 3
// corrections) the zoom-out below strands at ~scale 1.13 in this
// fake, exactly as it did live; the row-71 code (6 moves,
// d0 up to 400, fixed CDP midpoint, over-request compensation,
// converge with a minimum push) must land every target. The
// reconciler is disabled (60s) so it cannot mask the fix.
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
const PORT = 18791;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-secret-1234567890";
const scaleFor = (v) => Math.pow(3, v / 100);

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pageScaleOf(tabId) {
  const t = fake.targets.get(tabId);
  return t ? t.pageScale : null;
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10, pinchModel: "real" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom71-"));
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

// Wait until the scale is within tol (relative) of target AND
// stable (unchanged for 500ms): sampling mid-gesture would catch
// the scale passing through the tolerance band on its way to an
// overshoot, which is not rest.
async function waitRest(tabId, target, tol = 0.02, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let prev = pageScaleOf(tabId);
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(100);
    const cur = pageScaleOf(tabId);
    if (cur !== prev) { prev = cur; stableSince = Date.now(); }
    if (Date.now() - stableSince >= 500
        && Math.abs(cur - target) / target <= tol) {
      return cur;
    }
  }
  throw new Error(
    `scale did not rest within ${tol * 100}% of ${target}; `
    + `last ${pageScaleOf(tabId)}`);
}

// The acceptance shape: slider 60 reaches its target, slider 0
// reaches scale 1.0. Live with row-70 code this stranded at
// scale 1.147 (slider ~12) on zoom-out and 1.783 (slider 53) on
// zoom-in.
test("row 71: slider 60 lands on target and slider 0 lands at 1.0", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 60 });
  await waitRest(tabId, scaleFor(60));
  send({ type: "zoom", value: 0 });
  const rest = await waitRest(tabId, 1, 0.01);
  assert.ok(Math.abs(rest - 1) <= 0.01,
    `zoom-out to slider 0 must land at scale 1.0, got ${rest}`);
  ws.close();
});

// Stepwise zoom-out through the old stall zone (below slider 15):
// every step must land, and 0 must reach 1.0.
test("row 71: stepwise zoom-out through the stall zone reaches 1.0", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 60 });
  await waitRest(tabId, scaleFor(60));
  for (const v of [50, 40, 30, 20, 15, 13, 11, 8, 5, 2, 0]) {
    send({ type: "zoom", value: v });
    await waitRest(tabId, scaleFor(v), v === 0 ? 0.01 : 0.02);
  }
  assert.ok(Math.abs(pageScaleOf(tabId) - 1) <= 0.01,
    `final scale must be 1.0, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// A rapid drag (30 steps, like a finger swipe on the slider)
// must track and land: 60 -> 0 reaches 1.0, 0 -> 60 reaches the
// target, without a long creep after release.
test("row 71: rapid drag 60->0 and 0->60 both land", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 60 });
  await waitRest(tabId, scaleFor(60));
  for (let v = 58; v >= 0; v -= 2) {
    send({ type: "zoom", value: v });
    await sleep(20);
  }
  const t0 = Date.now();
  await waitRest(tabId, 1, 0.01);
  assert.ok(Date.now() - t0 < 4000,
    `drag-out must settle quickly, took ${Date.now() - t0}ms`);
  for (let v = 2; v <= 60; v += 2) {
    send({ type: "zoom", value: v });
    await sleep(20);
  }
  await waitRest(tabId, scaleFor(60));
  ws.close();
});

// Small zoom-in from scale 1: slider 13 (target 1.1535) is inside
// the old dead zone — live, row-70 code stranded at 1.0035. The
// multi-move large-distance pinch + compensation must land it.
test("row 71: small zoom-in (slider 13) lands instead of stranding", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 13 });
  const rest = await waitRest(tabId, scaleFor(13));
  assert.ok(rest > 1.1,
    `slider 13 must actually zoom, got rest scale ${rest}`);
  ws.close();
});

// Intermediate target: the converge minimum push must not
// oscillate around slider 40 forever; it lands within tolerance
// and stays.
test("row 71: intermediate target (slider 40) lands without oscillation", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 40 });
  await waitRest(tabId, scaleFor(40));
  send({ type: "zoom", value: 25 });
  await waitRest(tabId, scaleFor(25));
  ws.close();
});

// Bug 2 stays fixed: a slider zoom never taps (touchCancel end),
// even with the multi-move pinch.
test("row 71: slider zoom produces no tap and ends with touchCancel", async () => {
  const { tabId, ws, send } = await newViewerSession();
  const tapsBefore = fake.taps.length;
  const touchBefore = fake.touchEvents.length;
  send({ type: "zoom", value: 60 });
  await waitRest(tabId, scaleFor(60));
  send({ type: "zoom", value: 0 });
  await waitRest(tabId, 1, 0.01);
  assert.equal(fake.taps.length, tapsBefore,
    `a slider zoom must not tap anything, got ${fake.taps.length - tapsBefore} tap(s)`);
  const events = fake.touchEvents.slice(touchBefore);
  assert.ok(events.some((e) => e.type === "touchCancel"),
    "the slider pinch must end with touchCancel");
  assert.ok(!events.some((e) => e.type === "touchEnd"),
    "the slider pinch must not send any touchEnd");
  // The standalone pinch really is multi-move with a fixed
  // midpoint: consecutive touchMoves of one pinch share a midpoint.
  const moves = events.filter((e) => e.type === "touchMove"
    && e.touchPoints && e.touchPoints.length === 2);
  assert.ok(moves.length >= 6,
    `standalone pinch must send several moves, got ${moves.length}`);
  const mids = moves.slice(0, 6).map((e) => [
    (e.touchPoints[0].x + e.touchPoints[1].x) / 2,
    (e.touchPoints[0].y + e.touchPoints[1].y) / 2,
  ]);
  for (const [mx, my] of mids) {
    assert.ok(Math.abs(mx - mids[0][0]) < 0.001
      && Math.abs(my - mids[0][1]) < 0.001,
    `pinch midpoint must stay fixed, got ${JSON.stringify(mids)}`);
  }
  ws.close();
});

// Row-65 anchor stays: zooming in with the slider keeps the page
// point at the frame centre at the centre (fake: scroll 0, so
// vis + 640/scale must stay 640, vis + 450/scale stay 450), and
// zooming back out to 0 resets the visual offset.
test("row 71: slider zoom keeps the centre anchor", async () => {
  const { tabId, ws, send } = await newViewerSession();
  send({ type: "zoom", value: 60 });
  await waitRest(tabId, scaleFor(60));
  const t = fake.targets.get(tabId);
  const centreX = (t.scrollX || 0) + (t.visX || 0) + 640 / t.pageScale;
  const centreY = (t.scrollY || 0) + (t.visY || 0) + 450 / t.pageScale;
  assert.ok(Math.abs(centreX - 640) < 2,
    `centre page point x must stay 640, got ${centreX}`);
  assert.ok(Math.abs(centreY - 450) < 2,
    `centre page point y must stay 450, got ${centreY}`);
  send({ type: "zoom", value: 0 });
  await waitRest(tabId, 1, 0.01);
  assert.equal(t.visX || 0, 0, "visual offset x resets at scale 1");
  assert.equal(t.visY || 0, 0, "visual offset y resets at scale 1");
  ws.close();
});
