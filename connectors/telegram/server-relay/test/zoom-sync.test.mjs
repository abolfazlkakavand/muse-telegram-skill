// Zoom slider <-> page-scale sync tests (row 67): the 66-second
// video (2026-12-11) showed the slider value and the page's actual
// scale drifting apart in both directions —
// (a) the slider moves but the page does not follow (f4: slider 5,
//     page still at the 97 zoom);
// (b) the page scale changes/resets but the slider does not follow
//     (f11: fresh navigation reset the page to scale 1 but the
//     slider still showed 23; f13: back-navigation restored Google
//     from bfcache still zoomed, but the slider showed 0).
// The fix: the relay re-reads the page's ACTUAL scale after every
// navigation (a fresh page loads at 1, a bfcache restore keeps the
// old zoom — assuming 1 was the f13 bug), the navigation state
// broadcast can no longer be skipped by a throwing refresh (the
// f11 bug), and a periodic reconciler re-reads + broadcasts the
// true scale so a dropped zoom snaps the slider back instead of
// leaving it on a value the page never reached. The fake Chrome
// models bfcache: each history entry remembers the scale it had
// when left, and a history navigation restores it (real Chrome
// behaviour) instead of reloading at scale 1. Runs against a real
// relay process backed by the fake Chrome, like zoom-freeze.test.mjs.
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
const PORT = 18786;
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


// The slider value the client shows is the last broadcast pageScale
// (the client mirrors the relay's state message when not dragging).
function lastBroadcastScale(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === "state" && typeof m.pageScale === "number") {
      return m.pageScale;
    }
  }
  return null;
}

const zoomScale = (v) => Math.pow(3, v / 100);

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-sync-"));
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
      GESTURE_TIMEOUT_MS: "300",
      GESTURE_READ_TIMEOUT_MS: "200",
      // Row 67: reconcile fast in tests so the snap-back is
      // observable without a long wait (production default 3000ms).
      SCALE_RECONCILE_MS: "300",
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

// (1) A slider drag to a value and back to 0 lands the page at
// scale 1: the drag's final value is honoured, not lost in the
// coalescing, and the broadcast agrees with the page.
test("row 67: slider drag to a value then back to 0 lands the page at scale 1", async () => {
  const { tabId, ws, messages, send } = await newSession();
  send({ type: "zoom", value: 50 });
  await waitRestBand(tabId, zoomScale(50));
  send({ type: "zoom", value: 0 });
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  assert.equal(pageScaleOf(tabId), 1, "dragging back to 0 must land at scale 1");
  await waitFor(() => {
    const b = lastBroadcastScale(messages);
    return b !== null && Math.abs(b - 1) < 0.001;
  }, 5000);
  assert.ok(Math.abs(lastBroadcastScale(messages) - 1) < 0.001,
    `broadcast must agree the page is at scale 1, got ${lastBroadcastScale(messages)}`);
  ws.close();
});

// (2) A fresh navigation resets BOTH the page scale and the slider
// to 0/1 (the video's f11: the page reset to scale 1 but the slider
// still showed 23). The relay re-reads the real scale (1) and the
// navigation broadcast cannot be skipped.
test("row 67: fresh navigation resets both the page scale and the slider to 0/1", async () => {
  const { tabId, ws, messages, send } = await newSession();
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  const stateMark = messages.length;
  send({ type: "navigate", url: "https://www.google.com" });
  // Page.navigate resets the fake page to scale 1; the frameNavigated
  // event (what real Chrome fires, simulated here) resets the relay's
  // tracking and the re-read + broadcast carry scale 1 to the slider.
  await waitFor(() => pageScaleOf(tabId) === 1, 5000);
  fake.emitNavigation(tabId, "https://www.google.com");
  await waitFor(() => messages.slice(stateMark).some((m) => m.type === "state"
    && Math.abs(m.pageScale - 1) < 0.001), 5000);
  assert.equal(pageScaleOf(tabId), 1, "fresh navigation must reset the page to scale 1");
  assert.ok(Math.abs(lastBroadcastScale(messages) - 1) < 0.001,
    `the slider must reset to 0 (scale 1), got broadcast ${lastBroadcastScale(messages)}`);
  ws.close();
});

// (3) A back-navigation restores the slider to the page's ACTUAL
// restored scale (the video's f13: Google came back from bfcache
// still zoomed, but the slider showed 0). The relay must not
// assume scale 1 for a restore — it re-reads the real scale.
test("row 67: back-navigation restores the slider to the page's actual restored scale", async () => {
  const { tabId, ws, messages, send } = await newSession();
  // Zoom the first page (Google, the session's start page) to 3.
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  // Navigate to a second page (fresh, scale 1).
  let mark = messages.length;
  send({ type: "navigate", url: "https://www.google.com" });
  await waitFor(() => pageScaleOf(tabId) === 1, 5000);
  fake.emitNavigation(tabId, "https://www.google.com");
  await waitFor(() => messages.slice(mark).some((m) => m.type === "state"
    && Math.abs(m.pageScale - 1) < 0.001), 5000);
  // Back: the first page comes back from bfcache still zoomed at 3.
  mark = messages.length;
  send({ type: "action", action: "back" });
  await waitRestBand(tabId, 3);
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02,
    "back-navigation must restore the page at its old scale 3 (bfcache)");
  await waitFor(() => {
    const b = lastBroadcastScale(messages.slice(mark));
    return b !== null && Math.abs(b - 3) / 3 <= 0.02;
  }, 8000);
  assert.ok(Math.abs(lastBroadcastScale(messages) - 3) / 3 <= 0.02,
    `the slider must show the restored scale 3, got broadcast ${lastBroadcastScale(messages)}`);
  ws.close();
});

// (4a) A FAILED zoom leaves the slider showing the ACTUAL scale,
// not the unreached target (the video's f4 snap-back): hang the
// zoom-out gesture, so the page stays at 3 while the slider was
// dragged to 0 — the relay's failure broadcast must carry 3.
test("row 67: a failed zoom leaves the slider showing the actual scale, not the unreached target", async () => {
  const { tabId, ws, messages, send } = await newSession();
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  fake.hangNextPinchGesture(1);
  const mark = messages.length;
  send({ type: "zoom", value: 0 });
  // The hung gesture recovers (timeout + touchCancel) and the page
  // stays at 3; the failure broadcast must carry the actual 3.
  await waitFor(() => {
    const b = lastBroadcastScale(messages.slice(mark));
    return b !== null && Math.abs(b - 3) / 3 <= 0.02;
  }, 8000);
  assert.ok(Math.abs(pageScaleOf(tabId) - 3) / 3 <= 0.02, "a failed zoom-out must leave the page at 3");
  assert.ok(Math.abs(lastBroadcastScale(messages) - 3) / 3 <= 0.02,
    `the slider must snap back to the actual scale 3, got broadcast ${lastBroadcastScale(messages)}`);
  // And a later zoom still applies.
  send({ type: "zoom", value: 50 });
  await waitRestBand(tabId, zoomScale(50));
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(50)) / zoomScale(50) <= 0.02,
    `a later zoom must still land, got ${pageScaleOf(tabId)}`);
  ws.close();
});

// (4b) The periodic reconciler corrects stale relay tracking: the
// page's scale changes outside the relay's knowledge (a page
// reset), the relay still believes the old scale, and the
// reconciler re-reads the true scale and broadcasts it — the
// slider snaps to the truth instead of staying stale.
test("row 67: the reconciler corrects stale tracking and broadcasts the true scale", async () => {
  const { tabId, ws, messages, send } = await newSession();
  send({ type: "zoom", value: 100 });
  await waitRestBand(tabId, 3);
  await waitFor(() => {
    const b = lastBroadcastScale(messages);
    return b !== null && Math.abs(b - 3) / 3 <= 0.02;
  }, 5000);
  // The page's scale changes without the relay knowing (external
  // reset): the relay's tracking is now stale at 3.
  fake.targets.get(tabId).pageScale = 1;
  const mark = messages.length;
  // The reconciler (300ms in this test) re-reads the true scale
  // and broadcasts it.
  await waitFor(() => {
    const b = lastBroadcastScale(messages.slice(mark));
    return b !== null && Math.abs(b - 1) < 0.001;
  }, 8000);
  assert.ok(Math.abs(lastBroadcastScale(messages) - 1) < 0.001,
    `the reconciler must broadcast the true scale 1, got ${lastBroadcastScale(messages)}`);
  // A later zoom still applies from the corrected scale.
  send({ type: "zoom", value: 50 });
  await waitRestBand(tabId, zoomScale(50));
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(50)) / zoomScale(50) <= 0.02,
    `a later zoom must land from the corrected scale, got ${pageScaleOf(tabId)}`);
  ws.close();
});
