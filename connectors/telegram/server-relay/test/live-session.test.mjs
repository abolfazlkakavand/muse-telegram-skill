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

// Item 7: Google captchas datacenter IPs and headless Chrome. The
// stealth below only lowers the odds — it never promises no captcha —
// but the signals must actually be sent, before the first navigation.
test("session creation hides headless automation signals", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const calls = fake.calls.filter((c) => c.target === targetId);
  const ua = calls.find((c) => c.method === "Emulation.setUserAgentOverride");
  assert.ok(ua, "UA override must be sent");
  assert.equal(ua.params.userAgent,
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36");
  assert.ok(!ua.params.userAgent.includes("HeadlessChrome"));
  const script = calls.find((c) =>
    c.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.ok(script, "webdriver script must be registered");
  assert.ok(script.params.source.includes("webdriver"));
  assert.ok(script.params.source.includes("false"));
  // Both stealth calls happen before the tab navigates anywhere.
  const firstNav = calls.findIndex((c) => c.method === "Page.navigate");
  assert.ok(calls.findIndex((c) =>
    c.method === "Emulation.setUserAgentOverride") < firstNav);
  assert.ok(calls.findIndex((c) =>
    c.method === "Page.addScriptToEvaluateOnNewDocument") < firstNav);
});

test("the Chrome launch disables the AutomationControlled blink feature", async () => {
  const src = fs.readFileSync(
    path.join(RELAY_DIR, "server.js"), "utf8");
  assert.equal(
    src.split("--disable-blink-features=AutomationControlled").length - 1, 1);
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

// Item 1 (browser controls): back / forward / reload over the socket
// and over HTTP, taking control for the user like any other input.
test("back, forward and reload reach Chrome over the socket", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  for (const [action, method] of [
    ["back", "Page.goBack"], ["forward", "Page.goForward"],
    ["reload", "Page.reload"]]) {
    const before = countCalls(method, targetId);
    ws.send(JSON.stringify({ type: "action", action }));
    await waitFor(() => countCalls(method, targetId) > before);
  }
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.control, "user");
  ws.close();
});

test("back, forward and reload work over HTTP and respect the control lock", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  for (const action of ["back", "forward", "reload"]) {
    const res = await fetch(`${BASE_A}/sessions/${created.session_id}/${action}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(res.status, 200, `POST ${action}: ${res.status}`);
    const body = await res.json();
    assert.equal(body.url, "https://example.com");
  }
  // While the user holds control, Muse's HTTP actions are refused.
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] }));
  await waitFor(async () => {
    const s = await getSession(BASE_A, created.session_id);
    return s.control === "user";
  });
  const locked = await fetch(`${BASE_A}/sessions/${created.session_id}/back`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(locked.status, 409);
  ws.close();
});

test("an unknown nav action is dropped", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const before = fake.calls.filter((c) => c.target === targetId).length;
  ws.send(JSON.stringify({ type: "action", action: "sideways" }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(fake.calls.filter((c) => c.target === targetId).length, before);
  ws.close();
});

// Item 2 (address bar): the relay resolves the typed text — a URL
// opens, search words become a Google search, a blocked address is
// refused by the SSRF guard and never navigates.
test("address-bar navigate opens URLs and searches from words", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "navigate", url: "https://www.google.com" }));
  await waitFor(() => fake.navigations.includes("https://www.google.com"));
  ws.send(JSON.stringify({ type: "navigate", url: "example.com" }));
  await waitFor(() => fake.navigations.filter(
    (u) => u === "https://example.com").length >= 2);
  ws.send(JSON.stringify({ type: "navigate", url: "hello world" }));
  await waitFor(() => fake.navigations.includes(
    "https://www.google.com/search?q=hello%20world"));
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.control, "user");
  ws.close();
});

test("address-bar navigate refuses a blocked address", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const before = fake.navigations.length;
  ws.send(JSON.stringify({ type: "navigate", url: "http://127.0.0.1:9999/x" }));
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(fake.navigations.length, before);
  ws.send(JSON.stringify({ type: "navigate", url: "   " }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(fake.navigations.length, before);
  ws.close();
});

// Item 3 (tabs): the relay keeps a tab list per session, the client
// sees it in every state message, and the session status reports it.
test("tabs: a new tab is added and listed in state and session status", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const first = messages.find((m) => m.type === "state");
  assert.equal(first.tabs.length, 1);
  assert.equal(first.tabs[0].url, "https://example.com");
  assert.equal(first.tabs[0].active, true);
  ws.send(JSON.stringify({ type: "tab-new" }));
  const two = await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  assert.equal(two.tabs[1].url, "https://www.google.com");
  assert.equal(two.tabs[1].active, true);
  assert.equal(two.tabs[0].active, false);
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.tabs.length, 2);
  assert.equal(session.active_tab_id, two.tabs[1].id);
  ws.close();
});

test("tabs: screencast frames come only from the active tab", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const firstId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "tab-new" }));
  const two = await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  const secondId = two.tabs[1].id;
  // The old tab is inactive now: its frames must never reach the viewer.
  const framesBefore = messages.filter((m) => m.type === "frame").length;
  fake.emitFrame(firstId);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(messages.filter((m) => m.type === "frame").length, framesBefore);
  // The active tab's frames do arrive.
  fake.emitFrame(secondId);
  await waitFor(() => messages.filter(
    (m) => m.type === "frame").length > framesBefore);
  ws.close();
});

test("tabs: activating a tab restarts the screencast on it", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const firstId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "tab-new" }));
  await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  const startsBefore = countCalls("Page.startScreencast", firstId);
  const mark = messages.length;
  ws.send(JSON.stringify({ type: "tab-activate", tabId: firstId }));
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.tabs
      && m.tabs.find((t) => t.id === firstId && t.active)));
  assert.ok(countCalls("Page.startScreencast", firstId) > startsBefore);
  // And the newly active tab's frames flow again.
  const framesBefore = messages.filter((m) => m.type === "frame").length;
  fake.emitFrame(firstId);
  await waitFor(() => messages.filter(
    (m) => m.type === "frame").length > framesBefore);
  ws.close();
});

test("tabs: closing a tab activates another; the last tab is replaced, never removed", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "tab-new" }));
  const two = await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  const activeId = two.tabs[1].id;
  const otherId = two.tabs[0].id;
  let mark = messages.length;
  ws.send(JSON.stringify({ type: "tab-close", tabId: activeId }));
  const one = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 1
      && m.tabs[0].id === otherId));
  assert.equal(one.tabs[0].active, true);
  // Closing the last tab opens a fresh Google tab instead.
  mark = messages.length;
  ws.send(JSON.stringify({ type: "tab-close", tabId: otherId }));
  const fresh = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 1
      && m.tabs[0].id !== otherId));
  assert.equal(fresh.tabs[0].url, "https://www.google.com");
  assert.equal(fresh.tabs[0].active, true);
  ws.close();
});

test("tabs: HTTP endpoints create, activate and close tabs; unknown tabs are 404s", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const post = async (path) => fetch(
    `${BASE_A}/sessions/${created.session_id}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  const opened = await post("/tabs");
  assert.equal(opened.status, 200);
  const openedBody = await opened.json();
  assert.equal(openedBody.tabs.length, 2);
  const firstId = openedBody.tabs[0].id;
  const secondId = openedBody.tabs[1].id;
  const activated = await post(`/tabs/${firstId}/activate`);
  assert.equal(activated.status, 200);
  assert.equal((await activated.json()).active_tab_id, firstId);
  const missing = await post("/tabs/no-such-tab/activate");
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "tab_not_found");
  const missingClose = await post("/tabs/no-such-tab/close");
  assert.equal(missingClose.status, 404);
  const closed = await post(`/tabs/${secondId}/close`);
  assert.equal(closed.status, 200);
  assert.equal((await closed.json()).tabs.length, 1);
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.tabs.length, 1);
  assert.equal(session.tabs[0].id, firstId);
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
    "reconnectNow", "show-keyboard", "touchStart",
    "TOUCH_LIFT_SCREEN_PX", "touchPoint",
    "btn-back", "btn-forward", "btn-reload", "btn-menu", "menu-muse",
    "addr", "menu-open"]) {
    assert.ok(js.includes(needle), `app.js must contain ${needle}`);
  }
  // kbd.focus() may only be called from the keyboard button and from
  // the show-keyboard handler — never from a tap handler.
  assert.equal(js.split("kbd.focus()").length - 1, 2);
});

// Item 6: a finger tap lands a little below where the eye aims, so
// touch points are lifted up in screen space before mapping; mouse
// points are precise and must stay exactly where they are. The real
// client script runs in a stub DOM here so the mapping math is
// executed, not re-implemented.
test("touch points are lifted up, mouse points are not", async () => {
  const { default: vm } = await import("node:vm");
  const js = fs.readFileSync(
    path.join(RELAY_DIR, "public/app.js"), "utf8");
  const sent = [];
  function makeEl(extra = {}) {
    const handlers = {};
    return {
      handlers, style: {}, textContent: "", innerHTML: "", value: "",
      addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
      setPointerCapture() {}, focus() {}, ...extra,
    };
  }
  const els = {
    frame: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
    hint: makeEl(), state: makeEl(), who: makeEl(), kbd: makeEl(),
    "btn-kbd": makeEl(), "btn-muse": makeEl(), "btn-reconnect": makeEl(),
    "btn-back": makeEl(), "btn-forward": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-muse": makeEl(), "menu-reconnect": makeEl(),
    addr: makeEl(),
    tabs: makeEl(),
    view: makeEl(),
  };
  class FakeWS {
    static OPEN = 1; static CONNECTING = 0;
    constructor() { this.readyState = 1; }
    send(s) { sent.push(JSON.parse(s)); }
    close() {}
  }
  const sandbox = {
    console, setTimeout, clearTimeout, Date, URLSearchParams,
    WebSocket: FakeWS,
    location: { search: "?s=x&t=y", protocol: "https:", host: "example.test" },
    document: {
      getElementById: (id) => els[id],
      addEventListener() {},
    },
    window: { addEventListener() {}, Telegram: undefined },
  };
  sandbox.window.location = sandbox.location;
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox);
  const view = els.view;
  const fire = (type, ev) => {
    for (const fn of view.handlers[type] || []) fn(ev);
  };
  const base = { preventDefault() {}, pointerId: 1, clientX: 540, clientY: 400 };
  fire("pointerdown", { ...base, pointerType: "mouse" });
  const mouse = sent.pop();
  assert.equal(mouse.type, "mouse");
  fire("pointerdown", { ...base, pointerType: "touch" });
  const touch = sent.pop();
  assert.equal(touch.type, "touch");
  // scale = max(1280/1080, 900/760) = 1.185..., lift = round(10 * scale) = 12.
  assert.equal(touch.points[0].y, mouse.y - 12);
  assert.equal(touch.points[0].x, mouse.x);
  // Near the top edge the lift clamps at 0 instead of going negative;
  // the mouse point at the same spot is unlifted.
  fire("pointerup", { ...base, pointerType: "touch" });
  sent.length = 0;
  fire("pointerdown", { ...base, pointerType: "touch", pointerId: 2, clientY: 105 });
  assert.equal(sent.pop().points[0].y, 0);
  fire("pointerdown", { ...base, pointerType: "mouse", pointerId: 3, clientY: 105 });
  assert.equal(sent.pop().y, 6);
});

// Item 3 (tabs): the client renders the tab strip from state
// messages and sends tab-new / tab-activate / tab-close on taps.
// The real client script runs in a stub DOM here so the strip logic
// is executed, not re-implemented.
test("the tab strip renders tabs and sends tab messages", async () => {
  const { default: vm } = await import("node:vm");
  const js = fs.readFileSync(
    path.join(RELAY_DIR, "public/app.js"), "utf8");
  const sent = [];
  function makeEl(extra = {}) {
    const el = {
      handlers: {}, style: {}, textContent: "", value: "",
      className: "", children: [],
      addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
      appendChild(child) { this.children.push(child); },
      setPointerCapture() {}, focus() {}, ...extra,
    };
    Object.defineProperty(el, "innerHTML", {
      get() { return ""; },
      set() { el.children = []; },
    });
    return el;
  }
  const els = {
    frame: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
    hint: makeEl(), state: makeEl(), who: makeEl(), kbd: makeEl(),
    "btn-kbd": makeEl(), "btn-muse": makeEl(), "btn-reconnect": makeEl(),
    "btn-back": makeEl(), "btn-forward": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-muse": makeEl(), "menu-reconnect": makeEl(),
    addr: makeEl(), tabs: makeEl(), view: makeEl(),
  };
  class FakeWS {
    static OPEN = 1; static CONNECTING = 0;
    constructor() { this.readyState = 1; FakeWS.last = this; }
    send(s) { sent.push(JSON.parse(s)); }
    close() {}
  }
  const sandbox = {
    console, setTimeout, clearTimeout, Date, URLSearchParams,
    WebSocket: FakeWS,
    location: { search: "?s=x&t=y", protocol: "https:", host: "example.test" },
    document: {
      getElementById: (id) => els[id],
      createElement: () => makeEl(),
      addEventListener() {},
    },
    window: { addEventListener() {}, Telegram: undefined },
  };
  sandbox.window.location = sandbox.location;
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox);
  // A state message with two tabs renders two tabs + the ＋ button.
  FakeWS.last.onmessage({ data: JSON.stringify({
    type: "state", control: "user", url: "https://example.com",
    title: "Example Domain",
    tabs: [
      { id: "t1", url: "https://example.com", title: "Example Domain", active: true },
      { id: "t2", url: "https://www.google.com", title: "Google", active: false },
    ],
  }) });
  const strip = els.tabs.children;
  assert.equal(strip.length, 3); // two tabs + the new-tab button
  assert.ok(strip[0].className.includes("active"));
  assert.equal(strip[0].children[0].textContent, "Example Domain");
  assert.equal(strip[1].children[0].textContent, "Google");
  // A tab with no title falls back to its URL, and a blank tab to
  // "تب جدید" — checked by re-rendering with a fresh state.
  FakeWS.last.onmessage({ data: JSON.stringify({
    type: "state", control: "user", url: "about:blank", title: "",
    tabs: [
      { id: "t3", url: "https://example.com", title: "", active: true },
      { id: "t4", url: "about:blank", title: "", active: false },
    ],
  }) });
  assert.equal(els.tabs.children[0].children[0].textContent, "https://example.com");
  assert.equal(els.tabs.children[1].children[0].textContent, "تب جدید");
  // Back on the two-tab state: tapping the inactive tab activates it.
  FakeWS.last.onmessage({ data: JSON.stringify({
    type: "state", control: "user", url: "https://example.com",
    title: "Example Domain",
    tabs: [
      { id: "t1", url: "https://example.com", title: "Example Domain", active: true },
      { id: "t2", url: "https://www.google.com", title: "Google", active: false },
    ],
  }) });
  const tabs2 = els.tabs.children;
  tabs2[1].handlers.click[0]();
  assert.deepEqual(sent.pop(), { type: "tab-activate", tabId: "t2" });
  // Tapping × on a tab closes it (and does not also activate it).
  tabs2[1].children[1].handlers.click[0]({ stopPropagation() {} });
  assert.deepEqual(sent.pop(), { type: "tab-close", tabId: "t2" });
  // Tapping ＋ opens a new tab.
  tabs2[2].handlers.click[0]();
  assert.deepEqual(sent.pop(), { type: "tab-new" });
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

// First-frame fallback: Page.startScreencast on a fully static page
// emits zero frames, so a viewer that connects (or switches) to it
// sees black until something repaints. One screenshot sent as a
// frame fixes that. The fake Chrome emits no screencast frames unless
// told to, which is exactly the static-page case.
test("a viewer connecting to a static page gets one first-frame screenshot", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // The screenshot arrives shortly after connect, with no screencast
  // frames at all from the static page.
  await waitFor(() => messages.find((m) => m.type === "frame"));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(messages.filter((m) => m.type === "frame").length, 1);
  assert.equal(countCalls("Page.captureScreenshot", targetId), 1);
  ws.close();
});

test("tab activation sends one first-frame screenshot to viewers", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const firstId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "frame"));
  assert.equal(messages.filter((m) => m.type === "frame").length, 1);
  ws.send(JSON.stringify({ type: "tab-new" }));
  const two = await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  const secondId = two.tabs[1].id;
  // Exactly one more frame: the activation screenshot for the new tab.
  await waitFor(() => messages.filter((m) => m.type === "frame").length === 2);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(messages.filter((m) => m.type === "frame").length, 2);
  assert.equal(countCalls("Page.captureScreenshot", firstId), 1);
  assert.equal(countCalls("Page.captureScreenshot", secondId), 1);
  ws.close();
});

test("a viewer connecting while screencast frames flow gets at most one screenshot", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // A real screencast frame arrives while the page paints.
  fake.emitFrame(targetId);
  await waitFor(() => messages.filter((m) => m.type === "frame").length === 2);
  await new Promise((r) => setTimeout(r, 500));
  // One screenshot + one screencast frame: no screenshot spam.
  assert.equal(messages.filter((m) => m.type === "frame").length, 2);
  assert.equal(countCalls("Page.captureScreenshot", targetId), 1);
  ws.close();
});
