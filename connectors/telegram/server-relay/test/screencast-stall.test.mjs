// Freeze-recovery tests for the relay (round 3, item 3): a
// screencast that stops emitting frames while the session is alive
// is restarted (plus a fresh screenshot); a dropped viewer socket
// reconnects and resyncs (fresh frame + state); and a stuck touch
// point is freed by one empty touchCancel. Runs against a real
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
const PORT = 18729;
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

async function waitFor(predicate, timeoutMs = 8000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("condition not met in time");
}

function framesOf(messages) {
  return messages.filter((m) => m.type === "frame").length;
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  // emitFrames: the fake emits one frame 50ms after each
  // startScreencast, then goes quiet — a stream that worked and
  // then stopped, which is exactly the stall to recover from.
  fake = await startFakeChrome({ cdpReplyDelayMs: 10, emitFrames: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-stall-"));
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
      // A short stall window so the test runs fast; the idle pause
      // is off so the stream stays up while the test watches it.
      SCREENCAST_STALL_MS: "200",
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

// (c) Screencast stall: the stream emitted one frame and then went
// quiet while the user kept interacting — the relay restarts it
// (plus a fresh screenshot), and does not loop: after the restart
// a frame arrives, so the watchdog goes quiet again.
test("a stalled screencast restarts once and the viewer gets a fresh frame", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // The stream emitted its frame: the viewer has the connect
  // screenshot AND the screencast frame (two frames). Waiting for
  // both matters — the screenshot does not set lastFrameAt, only a
  // screencast frame does, and the stall is measured from it.
  await waitFor(() => framesOf(messages) >= 2);
  const startsBefore = fake.startScreencastCalls;
  assert.ok(startsBefore >= 1, "the screencast must have started");
  // The user interacts AFTER the last frame (a tap): the view
  // should have updated, but no frame follows — that is the stall.
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  send({ type: "touch", kind: "touchEnd", points: [] });
  await waitFor(() => fake.touchEvents.some((e) => e.type === "touchEnd"));
  const framesBefore = framesOf(messages);
  // The watchdog restarts the stream (its 1s tick, past the 200ms
  // stall window) and sends a fresh screenshot.
  await waitFor(() => fake.startScreencastCalls > startsBefore);
  assert.equal(fake.startScreencastCalls, startsBefore + 1,
    "exactly one restart for one stall");
  await waitFor(() => framesOf(messages) > framesBefore);
  // And it does not loop: the restarted stream emitted a frame,
  // so the watchdog goes quiet — no more restarts follow.
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(fake.startScreencastCalls, startsBefore + 1,
    "the watchdog must not restart a recovered stream");
  ws.close();
});

// (c) A page that never emitted a frame (fully static) is NOT
// restarted by the recurring watchdog — the one-shot connect watch
// already covers it, and restarting a static page would only churn.
test("a static page that never emits is not restarted in a loop", async () => {
  const created = await createSession("https://example.com");
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // The stream emitted its frame (screenshot + screencast frame).
  await waitFor(() => framesOf(messages) >= 2);
  const starts = fake.startScreencastCalls;
  // Interact, then wait well past the stall window twice over.
  const send = (o) => ws.send(JSON.stringify(o));
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  send({ type: "touch", kind: "touchEnd", points: [] });
  await new Promise((r) => setTimeout(r, 2500));
  // At most the one restart the stall already earned (the frame
  // that arrived after it keeps the watchdog quiet); it must not
  // climb every second.
  assert.ok(fake.startScreencastCalls <= starts + 1,
    `startScreencast grew to ${fake.startScreencastCalls} from ${starts}`);
  ws.close();
});

// (b) WebSocket drop: the viewer reconnects to the same session
// and resyncs — a fresh frame and a state message arrive, instead
// of the page sitting frozen on the old socket.
test("a dropped viewer reconnects and resyncs (fresh frame + state)", async () => {
  const created = await createSession("https://example.com");
  const first = connectViewer(created.session_id, created.token);
  await waitFor(() => first.messages.find((m) => m.type === "state"));
  await waitFor(() => framesOf(first.messages) > 0);
  first.ws.close();
  await new Promise((r) => setTimeout(r, 200));
  const second = connectViewer(created.session_id, created.token);
  await waitFor(() => second.messages.find((m) => m.type === "state"));
  await waitFor(() => framesOf(second.messages) > 0,
    8000, 50);
  assert.ok(second.messages.some((m) => m.type === "state"),
    "the reconnected viewer must get state");
  assert.ok(framesOf(second.messages) > 0,
    "the reconnected viewer must get a fresh frame");
  second.ws.close();
});

// (a) Stuck finger: a touchStart whose end was lost leaves a point
// down in Chrome; one empty touchCancel (the recovery the client
// sends on reconnect) frees it, and the next tap goes through as
// a single touch again.
test("an empty touchCancel frees a stuck touch point", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const send = (o) => ws.send(JSON.stringify(o));
  // A phantom finger: touchStart with no end (the end was lost).
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 99, x: 640, y: 450 }] });
  await waitFor(() => fake.activeTouchIds(tabId).includes(99));
  assert.deepEqual(fake.activeTouchIds(tabId), [99]);
  // The recovery: one empty touchCancel, as the client sends on
  // reconnect. It carries no points (CDP contract).
  send({ type: "touch", kind: "touchCancel", points: [] });
  await waitFor(() => fake.activeTouchIds(tabId).length === 0);
  assert.deepEqual(fake.activeTouchIds(tabId), []);
  const cancel = fake.touchEvents.find((e) => e.type === "touchCancel");
  assert.ok(cancel, "the cancel must reach Chrome");
  assert.deepEqual(cancel.touchPoints, []);
  // And the next tap is a clean single touch again.
  send({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] });
  await waitFor(() => fake.activeTouchIds(tabId).includes(1));
  send({ type: "touch", kind: "touchEnd", points: [] });
  await waitFor(() => fake.activeTouchIds(tabId).length === 0);
  ws.close();
});
