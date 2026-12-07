// Live-session tests for the relay: session creation, touch input,
// keyboard-on-text-field, and screencast robustness. Runs against a
// real relay process backed by the fake Chrome in ./fake-chrome.mjs,
// so no real browser is needed. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startFakeChrome } from "./fake-chrome.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT_A = 18721; // session/touch tests: stall watchdog effectively off
const PORT_B = 18722; // screencast stall tests: 500ms watchdog
const SECRET = "test-secret-1234567890";

let fake = null;
let relayA = null;
let relayB = null;
let logsB = "";

async function waitForHealth(base, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`relay at ${base} did not come up`);
}

function spawnRelay(port, extraEnv, onLog) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-live-"));
  const child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PORT: String(fake.port),
      CHROME_PROFILE: path.join(dir, "profile"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (onLog) {
    child.stdout.on("data", (d) => onLog(d.toString()));
    child.stderr.on("data", (d) => onLog(d.toString()));
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }
  return child;
}

async function createSession(base, url) {
  const res = await fetch(`${base}/sessions`, {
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

async function getSession(base, id) {
  const res = await fetch(`${base}/sessions/${id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

function connectViewer(base, sessionId, token) {
  const ws = new WebSocket(
    `${base.replace("http://", "ws://")}/ws?s=${sessionId}&t=${token}`);
  const messages = [];
  ws.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
  });
  return { ws, messages };
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("condition not met in time");
}

function countCalls(method, targetId) {
  return fake.calls.filter((c) => c.method === method
    && (!targetId || c.target === targetId)).length;
}

before(async () => {
  fake = await startFakeChrome();
  relayA = spawnRelay(PORT_A, { SCREENCAST_STALL_MS: "60000" });
  relayB = spawnRelay(PORT_B, { SCREENCAST_STALL_MS: "500" },
    (text) => { logsB += text; });
  await waitForHealth(`http://127.0.0.1:${PORT_A}`);
  await waitForHealth(`http://127.0.0.1:${PORT_B}`);
});

after(async () => {
  if (relayA) relayA.kill("SIGTERM");
  if (relayB) relayB.kill("SIGTERM");
  if (fake) await fake.close();
});

const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;

// Item 1: Chrome 158 ignores the URL in the /json/new PUT body, so a
// session created with a URL used to open a blank tab (the WebApp
// showed black: a blank page paints nothing, so no frames flow).
test("session creation navigates the tab to the requested URL", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  assert.ok(created.session_id);
  assert.ok(created.token);
  assert.ok(fake.navigations.includes("https://example.com"));
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.url, "https://example.com");
  assert.equal(session.title, "Example Domain");
});

test("a failed first navigation is retried once", async () => {
  fake.armFailNextNavigate();
  const before = fake.navigations.filter(
    (u) => u === "https://www.google.com").length;
  const created = await createSession(BASE_A, "https://www.google.com");
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.url, "https://www.google.com");
  assert.equal(session.title, "Google");
  const after = fake.navigations.filter(
    (u) => u === "https://www.google.com").length;
  assert.equal(after - before, 2);
});

// Item 2: a mouse drag does not scroll a page on a phone — touch
// pointers must reach Chrome as Input.dispatchTouchEvent.
test("touch input reaches Chrome as dispatchTouchEvent and takes control", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const before = fake.touchEvents.length;
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] }));
  await waitFor(() => fake.touchEvents.length > before);
  assert.deepEqual(fake.touchEvents[fake.touchEvents.length - 1],
    { type: "touchStart", touchPoints: [{ x: 640, y: 450, id: 1 }] });
  ws.send(JSON.stringify({ type: "touch", kind: "touchMove",
    points: [{ id: 1, x: 640, y: 400 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 640, y: 400 }] }));
  await waitFor(() => fake.touchEvents.length >= before + 3);
  assert.deepEqual(fake.touchEvents[fake.touchEvents.length - 1],
    { type: "touchEnd", touchPoints: [{ x: 640, y: 400, id: 1 }] });
  // Out-of-range coordinates are clamped to the 1280x900 viewport.
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 7, x: 5000, y: -5 }] }));
  await waitFor(() => fake.touchEvents.length >= before + 4);
  assert.deepEqual(fake.touchEvents[fake.touchEvents.length - 1],
    { type: "touchStart", touchPoints: [{ x: 1280, y: 0, id: 7 }] });
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.control, "user");
  ws.close();
});

test("invalid touch input is dropped before CDP", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const before = fake.touchEvents.length;
  const bad = [
    { type: "touch", kind: "tap", points: [{ id: 1, x: 10, y: 10 }] },
    { type: "touch", kind: "touchStart", points: [] },
    { type: "touch", kind: "touchStart", points: [
      { id: 1, x: 10, y: 10 }, { id: 2, x: 20, y: 10 },
      { id: 3, x: 30, y: 10 }, { id: 4, x: 40, y: 10 },
      { id: 5, x: 50, y: 10 }, { id: 6, x: 60, y: 10 }] },
    { type: "touch", kind: "touchStart", points: [{ id: 1.5, x: 10, y: 10 }] },
    { type: "touch", kind: "touchStart", points: [{ id: 1, x: null, y: 10 }] },
    { type: "touch", kind: "touchStart" },
  ];
  for (const msg of bad) ws.send(JSON.stringify(msg));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(fake.touchEvents.length, before);
  ws.close();
});

// Item 3: the keyboard must open only when a tap focuses a writable
// field — never on every tap.
test("a tap on a text field asks the phone to open the keyboard", async () => {
  fake.setActiveElementIsTextField(true);
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 300 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 640, y: 300 }] }));
  await waitFor(() => messages.find((m) => m.type === "show-keyboard"));
  ws.close();
});

test("a tap elsewhere never opens the keyboard", async () => {
  fake.setActiveElementIsTextField(false);
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 100, y: 100 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 100, y: 100 }] }));
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(messages.find((m) => m.type === "show-keyboard"), undefined);
  ws.close();
});

// Item 4: the client must reconnect by itself when the page comes
// back (minimized WebApp, Telegram in the background) instead of
// waiting for a manual tap. There is no DOM harness here, so the
// served script is checked for the listeners and the focus rules.
test("the WebApp client reconnects on return and focuses the keyboard only on demand", async () => {
  const res = await fetch(`${BASE_A}/app/app.js`);
  assert.equal(res.status, 200);
  const js = await res.text();
  for (const needle of ["visibilitychange", "pageshow", "online",
    "reconnectNow", "show-keyboard", "touchStart"]) {
    assert.ok(js.includes(needle), `app.js must contain ${needle}`);
  }
  // kbd.focus() may only be called from the keyboard button and from
  // the show-keyboard handler — never from a tap handler.
  assert.equal(js.split("kbd.focus()").length - 1, 2);
});

// Item 5: a screencast that produces no frames must not leave the
// viewer on a black screen forever. Relay B runs with a 500ms stall
// window and the fake Chrome never emits frames unless told to.
test("a stalled screencast is restarted once and logged", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_B, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_B, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  await waitFor(() => countCalls("Page.startScreencast", targetId) >= 2);
  assert.equal(countCalls("Page.startScreencast", targetId), 2);
  assert.equal(countCalls("Page.stopScreencast", targetId), 1);
  assert.ok(logsB.includes(`screencast stalled ${created.session_id}`));
  // No second restart: exactly one restart per session.
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(countCalls("Page.startScreencast", targetId), 2);
  ws.close();
});

test("a flowing screencast is not restarted", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_B, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_B, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // A frame arrives well inside the 500ms stall window.
  await new Promise((r) => setTimeout(r, 150));
  fake.emitFrame(targetId);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(countCalls("Page.startScreencast", targetId), 1);
  assert.equal(countCalls("Page.stopScreencast", targetId), 0);
  ws.close();
});
