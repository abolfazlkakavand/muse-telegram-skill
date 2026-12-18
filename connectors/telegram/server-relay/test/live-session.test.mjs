// Live-session tests for the relay: session creation, touch input,
// keyboard-on-text-field, and screencast robustness. Runs against a
// real relay process backed by the fake Chrome in ./fake-chrome.mjs,
// so no real browser is needed. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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
const PORT_A = 18721; // session/touch tests: stall watchdog effectively off
const PORT_B = 18722; // screencast stall tests: 500ms watchdog
const PORT_C = 18725; // initData binding tests (row 1, row 10)
const SECRET = "test-secret-1234567890";
// The initData signing key, the way Telegram computes it: the secret
// is HMAC-SHA256(key = "WebAppData", msg = bot token) — NOT
// SHA256(bot token) (row 10).
const INIT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const INIT_SECRET_HEX = crypto.createHmac("sha256", "WebAppData")
  .update(INIT_TOKEN, "utf8").digest("hex");
const INIT_OWNER_ID = "5894848952";

let fake = null;
let dns = null;
let relayA = null;
let relayB = null;
let relayC = null;
let logsB = "";

// Sign an initData the way Telegram does (official Mini App
// algorithm): data-check string of every field except `hash`,
// sorted, joined with "\n", HMAC-SHA256 with the secret key.
function buildInitData({ userId = 5894848952, authDate = Math.floor(Date.now() / 1000) } = {}) {
  const params = new Map([
    ["auth_date", String(authDate)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: userId, first_name: "Abolfazl", username: "test" })],
  ]);
  const check = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = crypto.createHmac("sha256", Buffer.from(INIT_SECRET_HEX, "hex"))
    .update(check, "utf8").digest("hex");
  return new URLSearchParams([...params.entries(), ["hash", hash]]).toString();
}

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
  // The sandbox DNS maps every public hostname to 198.18/15 (its
  // egress NAT range), which the SSRF guard now correctly blocks
  // (row 13) — so the relays resolve through the fake DNS, which
  // answers example.com / google.com with public addresses. The
  // spawned relays inherit it through process.env (see fake-dns.mjs).
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome();
  relayA = spawnRelay(PORT_A, { SCREENCAST_STALL_MS: "60000" });
  relayB = spawnRelay(PORT_B, { SCREENCAST_STALL_MS: "500" },
    (text) => { logsB += text; });
  relayC = spawnRelay(PORT_C, {
    TELEGRAM_INITDATA_SECRET_HEX: INIT_SECRET_HEX,
    TELEGRAM_OWNER_ID: INIT_OWNER_ID,
  });
  await waitForHealth(`http://127.0.0.1:${PORT_A}`);
  await waitForHealth(`http://127.0.0.1:${PORT_B}`);
  await waitForHealth(`http://127.0.0.1:${PORT_C}`);
});

after(async () => {
  if (relayA) relayA.kill("SIGTERM");
  if (relayB) relayB.kill("SIGTERM");
  if (relayC) relayC.kill("SIGTERM");
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
  if (fake) await fake.close();
});

const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;
const BASE_C = `http://127.0.0.1:${PORT_C}`;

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

// A failed navigation must never put the full URL (with its query
// string) into the relay logs: logs carry only the method, the
// session id, and the time.
test("a still-blank tab logs only the tab id, never the URL", async () => {
  const url = "https://example.com/search?token=SECRETQUERYVALUE9";
  const mark = logsB.length;
  fake.armFailNavigations(2); // both the first try and the retry land nowhere
  const created = await createSession(BASE_B, url);
  const session = await getSession(BASE_B, created.session_id);
  assert.equal(session.url, "about:blank");
  await waitFor(() => logsB.slice(mark).includes("still blank"));
  const fresh = logsB.slice(mark);
  assert.ok(fresh.includes(session.active_tab_id),
    `tab id must be logged: ${fresh}`);
  assert.ok(!fresh.includes("SECRETQUERYVALUE9"),
    `full URL leaked into logs: ${fresh}`);
  assert.ok(!fresh.includes("/search?"),
    `URL path leaked into logs: ${fresh}`);
  await fetch(`${BASE_B}/sessions/${created.session_id}/close`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET}` },
  });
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

test("row 76: AutomationControlled is headless-only in the launch", async () => {
  // Stage 11: Chrome launch moved to lib/chrome.js.
  const src = fs.readFileSync(
    path.join(RELAY_DIR, "lib", "chrome.js"), "utf8");
  // Exactly one launch site, gated on NOT headed: headed Chrome
  // reports webdriver=false by itself, so the flag there was a
  // gratuitous deviation from a stock launch.
  assert.equal(
    src.split("--disable-blink-features=AutomationControlled").length - 1, 1);
  assert.match(src,
    /headed \? \[\] : \["--disable-blink-features=AutomationControlled"\]/);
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
  assert.deepEqual((({target, ...e}) => e)(fake.touchEvents[fake.touchEvents.length - 1]),
    { type: "touchStart", touchPoints: [{ x: 640, y: 450, id: 1 }] });
  ws.send(JSON.stringify({ type: "touch", kind: "touchMove",
    points: [{ id: 1, x: 640, y: 400 }] }));
  // touchEnd carries no points (CDP contract): the relay strips
  // the point the client sent and forwards an empty touchEnd.
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 640, y: 400 }] }));
  await waitFor(() => fake.touchEvents.length >= before + 3);
  assert.deepEqual((({target, ...e}) => e)(fake.touchEvents[fake.touchEvents.length - 1]),
    { type: "touchEnd", touchPoints: [] });
  // Out-of-range coordinates are clamped to the 1280x900 viewport.
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 7, x: 5000, y: -5 }] }));
  await waitFor(() => fake.touchEvents.length >= before + 4);
  assert.deepEqual((({target, ...e}) => e)(fake.touchEvents[fake.touchEvents.length - 1]),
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
  assert.equal(messages.find((m) => m.type === "show-keyboard").field, "INPUT");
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

// A tap that focuses nothing writable must dismiss the phone
// keyboard, or it stays open and eats the next taps and keystrokes.
test("a tap elsewhere tells the phone to hide the keyboard", async () => {
  fake.setActiveElementIsTextField(false);
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 100, y: 100 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 100, y: 100 }] }));
  await waitFor(() => messages.find((m) => m.type === "hide-keyboard"));
  assert.equal(messages.find((m) => m.type === "show-keyboard"), undefined);
  ws.close();
});

// Row 75: show-keyboard carries the field's value + selection
// (password value withheld), edits replace exact ranges, and
// legacy composition messages land as plain edits (row 77:
// no page IME composition). The
// fake field is read back after each step — the live garbling
// (mid-text edit -> "Xcd", paste wiping the field) must not
// recur.
test("row 75: seeded mirror edits and composition land exactly", async () => {
  fake.setFieldState({ value: "abcd",
    selectionStart: 2, selectionEnd: 2 });
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 300 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 640, y: 300 }] }));
  const show = await waitFor(
    () => messages.find((m) => m.type === "show-keyboard"));
  assert.equal(show.value, "abcd");
  assert.equal(show.selectionStart, 2);
  // Mid-text insertion.
  ws.send(JSON.stringify({ type: "edit", start: 2, end: 2,
    text: "X", expectedLength: 4, deleteBefore: 0,
    deleteAfter: 0 }));
  await waitFor(() => fake.getFieldState().value === "abXcd");
  // Paste over a selection.
  fake.setFieldState({ value: "abcd",
    selectionStart: 1, selectionEnd: 3 });
  ws.send(JSON.stringify({ type: "edit", start: 1, end: 3,
    text: "XYZ", expectedLength: 4, deleteBefore: 0,
    deleteAfter: 0 }));
  await waitFor(() => fake.getFieldState().value === "aXYZd");
  // Stale mirror (length mismatch): cursor-relative fallback.
  fake.setFieldState({ value: "hello world",
    selectionStart: 5, selectionEnd: 5 });
  ws.send(JSON.stringify({ type: "edit", start: 0, end: 0,
    text: "!", expectedLength: 4, deleteBefore: 0,
    deleteAfter: 0 }));
  await waitFor(() => fake.getFieldState().value === "hello! world");
  // Composition: provisional text visible before commit.
  fake.setFieldState({ value: "ab",
    selectionStart: 2, selectionEnd: 2 });
  ws.send(JSON.stringify({ type: "composition", phase: "update",
    text: "سلا", start: 2, end: 2,
    selectionStart: 3, selectionEnd: 3, expectedLength: 2 }));
  await waitFor(() => fake.getFieldState().value === "abسلا");
  ws.send(JSON.stringify({ type: "composition", phase: "update",
    text: "سلام", start: 2, end: 2,
    selectionStart: 4, selectionEnd: 4, expectedLength: 2 }));
  await waitFor(() => fake.getFieldState().value === "abسلام");
  ws.send(JSON.stringify({ type: "composition", phase: "commit",
    text: "سلام", start: 2, end: 2, expectedLength: 2,
    deleteBefore: 0, deleteAfter: 0 }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fake.getFieldState().value, "abسلام",
    "commit must not duplicate the composition");
  // Row 77: legacy composition messages land as plain edits —
  // the page never holds an IME composition (its yellow
  // highlight was the owner's mid-text yellow text).
  assert.equal(fake.calls.filter(
    (c) => c.method === "Input.imeSetComposition").length, 0,
    "relay must never set a page composition");
  // Row 77 burst: suggestion sequence as diff edits, sent
  // back-to-back, applies in order exactly once.
  fake.setFieldState({ value: "", selectionStart: 0,
    selectionEnd: 0 });
  ws.send(JSON.stringify({ type: "edit", start: 0, end: 0,
    text: "sala", expectedLength: 0, deleteBefore: 0,
    deleteAfter: 0 }));
  ws.send(JSON.stringify({ type: "edit", start: 0, end: 4,
    text: "سلام ", expectedLength: 4, deleteBefore: 4,
    deleteAfter: 0 }));
  await waitFor(() => fake.getFieldState().value === "سلام ");
  // Row 77: an edit with no field focused is dropped, never
  // inserted wherever Chrome has focus.
  fake.setFieldState(null);
  const insertsBefore = fake.calls.filter(
    (c) => c.method === "Input.insertText").length;
  ws.send(JSON.stringify({ type: "edit", start: 0, end: 0,
    text: "zzz", expectedLength: 0, deleteBefore: 0,
    deleteAfter: 0 }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fake.calls.filter(
    (c) => c.method === "Input.insertText").length, insertsBefore,
    "edit with no field must be dropped");
  // Password: value never leaves the page.
  fake.setFieldState({ value: "secret", password: true,
    inputType: "password", selectionStart: 6, selectionEnd: 6 });
  messages.length = 0;
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 300 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [{ id: 1, x: 640, y: 300 }] }));
  const pwShow = await waitFor(
    () => messages.find((m) => m.type === "show-keyboard"));
  assert.equal(pwShow.value, null);
  assert.equal(pwShow.valueLength, 6);
  assert.equal(pwShow.password, true);
  fake.setFieldState(null);
  ws.close();
});

// A link tapped on the page navigates Chrome directly, not through
// the relay's navigate action: the address bar and the back button
// must still update, without waiting for a refresh.
test("a link tapped on the page updates the address bar and back button", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  fake.emitNavigation(tabId, "https://example.org");
  const moved = await waitFor(() => messages.find((m) =>
    m.type === "state" && m.url === "https://example.org"));
  assert.equal(moved.canGoBack, true);
  ws.close();
});

// A live page that keeps repainting downloads ~300 KB/s to the phone
// even while the user only reads (measured live 2026-12-08: 297 KB/s,
// 8.7 fps, no input). When the viewer has done nothing for the idle
// window, the relay stops the frame stream; any input resumes it.
test("the frame stream pauses when idle and resumes on input", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const stopsBefore = fake.stopScreencastCalls;
  // No input for longer than the 3s idle window: the stream pauses.
  await new Promise((r) => setTimeout(r, 4000));
  assert.ok(fake.stopScreencastCalls > stopsBefore,
    "idle pause must stop the screencast");
  // Any input resumes it at once.
  const startsBefore = fake.startScreencastCalls;
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 100, y: 100 }] }));
  await waitFor(() => fake.startScreencastCalls > startsBefore);
  ws.close();
});

// Item 1 (browser controls): Chrome 158 removed Page.goBack /
// Page.goForward — back/forward move through the tab's history with
// Page.getNavigationHistory + Page.navigateToHistoryEntry, and the
// state message reports canGoBack/canGoForward.
test("back and forward move through history over the socket", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // One entry so far: no way back.
  const first = messages.find((m) => m.type === "state");
  assert.equal(first.canGoBack, false);
  assert.equal(first.canGoForward, false);
  // Navigate to a second page (history now has two entries).
  let mark = messages.length;
  ws.send(JSON.stringify({ type: "navigate", url: "https://www.google.com" }));
  const onGoogle = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://www.google.com"));
  assert.equal(onGoogle.canGoBack, true);
  assert.equal(onGoogle.canGoForward, false);
  // Back: the URL goes back, canGoBack flips off, canGoForward on —
  // and a screenshot-frame follows, so the display updates even when
  // the restored page is static.
  mark = messages.length;
  const framesBefore = messages.filter((m) => m.type === "frame").length;
  ws.send(JSON.stringify({ type: "action", action: "back" }));
  const backAgain = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://example.com"));
  assert.equal(backAgain.canGoBack, false);
  assert.equal(backAgain.canGoForward, true);
  await waitFor(() => messages.filter(
    (m) => m.type === "frame").length > framesBefore);
  // Forward: back to Google, then reload (still Google).
  mark = messages.length;
  ws.send(JSON.stringify({ type: "action", action: "forward" }));
  const fwd = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://www.google.com"));
  assert.equal(fwd.canGoBack, true);
  assert.equal(fwd.canGoForward, false);
  const reloadsBefore = countCalls("Page.reload", targetId);
  ws.send(JSON.stringify({ type: "action", action: "reload" }));
  await waitFor(() => countCalls("Page.reload", targetId) > reloadsBefore);
  // Back to the first entry, then back again: the second back is a
  // no-op — the URL stays put and no screenshot is sent for it.
  mark = messages.length;
  const framesBefore2 = messages.filter((m) => m.type === "frame").length;
  ws.send(JSON.stringify({ type: "action", action: "back" }));
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://example.com"));
  // The move's screenshot is fire-and-forget: wait for its frame
  // before reading the screenshot count, or the count lags behind.
  await waitFor(() => messages.filter(
    (m) => m.type === "frame").length > framesBefore2);
  const shotsBefore = countCalls("Page.captureScreenshot", targetId);
  ws.send(JSON.stringify({ type: "action", action: "back" }));
  await new Promise((r) => setTimeout(r, 800));
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.url, "https://example.com");
  assert.equal(session.control, "user");
  assert.equal(countCalls("Page.captureScreenshot", targetId), shotsBefore);
  // The removed methods are never called, whatever the action.
  assert.equal(countCalls("Page.goBack", targetId), 0);
  assert.equal(countCalls("Page.goForward", targetId), 0);
  assert.ok(countCalls("Page.getNavigationHistory", targetId) > 0);
  assert.ok(countCalls("Page.navigateToHistoryEntry", targetId) > 0);
  ws.close();
});

// The initial about:blank entry is real in Chrome — a fresh tab's
// history is [about:blank] — but back must never land on it: from
// the first real page back is a no-op and canGoBack is false; from
// the second real page back goes to the first real page and forward
// returns.
test("back never lands on the initial about:blank entry", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  const target = fake.targets.get(targetId);
  // The fake models real Chrome: the fresh tab's history opens with
  // the about:blank entry, and the first navigation appends after it.
  assert.equal(target.history[0].url, "about:blank");
  assert.equal(target.history[1].url, "https://example.com");
  assert.equal(target.historyIndex, 1);
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const first = messages.find((m) => m.type === "state");
  assert.equal(first.canGoBack, false);
  // Back from the first real page is a no-op: the URL stays put and
  // no history move is attempted.
  const navsBefore = countCalls("Page.navigateToHistoryEntry", targetId);
  ws.send(JSON.stringify({ type: "action", action: "back" }));
  await new Promise((r) => setTimeout(r, 800));
  const session = await getSession(BASE_A, created.session_id);
  assert.equal(session.url, "https://example.com");
  assert.equal(countCalls("Page.navigateToHistoryEntry", targetId), navsBefore);
  // Navigate to a second real page: back goes to the first real page
  // (about:blank is only behind it), forward returns to the second.
  let mark = messages.length;
  ws.send(JSON.stringify({ type: "navigate", url: "https://www.google.com" }));
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://www.google.com"));
  mark = messages.length;
  ws.send(JSON.stringify({ type: "action", action: "back" }));
  const backAgain = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://example.com"));
  assert.equal(backAgain.canGoBack, false);
  assert.equal(backAgain.canGoForward, true);
  mark = messages.length;
  ws.send(JSON.stringify({ type: "action", action: "forward" }));
  const fwd = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.url === "https://www.google.com"));
  assert.equal(fwd.canGoBack, true);
  assert.equal(fwd.canGoForward, false);
  ws.close();
});

test("back and forward work over HTTP and respect the control lock", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const post = (action, body) => fetch(
    `${BASE_A}/sessions/${created.session_id}/${action}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: body || "{}",
    });
  // Back with a single entry is a no-op, still 200.
  let res = await post("back");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).url, "https://example.com");
  // Navigate to a second page, then back and forward over HTTP.
  res = await post("navigate", JSON.stringify({ url: "https://www.google.com" }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).url, "https://www.google.com");
  res = await post("back");
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.url, "https://example.com");
  assert.equal(body.can_go_back, false);
  assert.equal(body.can_go_forward, true);
  res = await post("forward");
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.url, "https://www.google.com");
  assert.equal(body.can_go_back, true);
  assert.equal(body.can_go_forward, false);
  res = await post("reload");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).url, "https://www.google.com");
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

// The fake Chrome must behave like Chrome 158: Page.goBack and
// Page.goForward do not exist and must ERROR, so a relay that still
// calls them fails loudly instead of passing tests on a fake that
// accepts everything.
test("the fake Chrome rejects the removed Page.goBack / Page.goForward", async () => {
  const res = await fetch(`http://127.0.0.1:${fake.port}/json/new`, { method: "PUT" });
  assert.equal(res.status, 200);
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const send = (method, params) => new Promise((resolve) => {
    const id = Math.floor(Math.random() * 100000) + 1;
    const onMsg = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.id === id) { ws.off("message", onMsg); resolve(m); }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  for (const method of ["Page.goBack", "Page.goForward"]) {
    const reply = await send(method);
    assert.ok(reply.error, `${method} must error`);
    assert.match(reply.error.message, /wasn't found/);
  }
  const hist = await send("Page.getNavigationHistory");
  assert.equal(hist.error, undefined);
  // A fresh tab's history opens with the about:blank entry (real
  // Chrome keeps it) — it is not empty.
  assert.equal(hist.result.currentIndex, 0);
  assert.equal(hist.result.entries.length, 1);
  assert.equal(hist.result.entries[0].url, "about:blank");
  ws.close();
});

// The fake Chrome enforces the CDP touch contract, like real Chrome
// 158: a touchEnd/touchCancel that carries points is a protocol
// violation and must ERROR (touchPoints must be []), and a
// touchStart/touchMove with no points must ERROR too. A relay that
// forwards one fails loudly in tests instead of silently corrupting
// Chrome's touch state.
test("the fake Chrome rejects touchEnd/touchCancel with points and touchStart/touchMove without", async () => {
  const res = await fetch(`http://127.0.0.1:${fake.port}/json/new`, { method: "PUT" });
  assert.equal(res.status, 200);
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const send = (method, params) => new Promise((resolve) => {
    const id = Math.floor(Math.random() * 100000) + 1;
    const onMsg = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.id === id) { ws.off("message", onMsg); resolve(m); }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const touch = (type, touchPoints) => send("Input.dispatchTouchEvent",
    { type, touchPoints });
  const before = fake.touchProtocolViolations.length;
  // Valid: a start with points, an end with none.
  assert.equal((await touch("touchStart",
    [{ x: 640, y: 450, id: 1 }])).error, undefined);
  assert.equal((await touch("touchEnd", [])).error, undefined);
  assert.equal((await touch("touchCancel", [])).error, undefined);
  // Invalid: an end/cancel that carries points.
  for (const type of ["touchEnd", "touchCancel"]) {
    const reply = await touch(type, [{ x: 640, y: 450, id: 1 }]);
    assert.ok(reply.error, `${type} with points must error`);
    assert.match(reply.error.message, /must not contain touch points/);
  }
  // Invalid: a start/move with no points.
  for (const type of ["touchStart", "touchMove"]) {
    const reply = await touch(type, []);
    assert.ok(reply.error, `${type} without points must error`);
    assert.match(reply.error.message, /must contain at least one touch point/);
  }
  assert.equal(fake.touchProtocolViolations.length, before + 4);
  ws.close();
});

// Item 3: the bottom button is a toggle — the WebApp can hand control
// to Muse AND take it back, both over the socket.
test("control messages set the session control both ways", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // Take control for the user from the WebApp.
  let mark = messages.length;
  ws.send(JSON.stringify({ type: "control", control: "user" }));
  const userState = await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.control === "user"));
  assert.ok(userState);
  let session = await getSession(BASE_A, created.session_id);
  assert.equal(session.control, "user");
  // Hand it back to Muse.
  mark = messages.length;
  ws.send(JSON.stringify({ type: "control", control: "muse" }));
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.control === "muse"));
  session = await getSession(BASE_A, created.session_id);
  assert.equal(session.control, "muse");
  // Anything else is ignored.
  ws.send(JSON.stringify({ type: "control", control: "sideways" }));
  await new Promise((r) => setTimeout(r, 400));
  session = await getSession(BASE_A, created.session_id);
  assert.equal(session.control, "muse");
  ws.close();
});

// Item 4: closing from the WebApp menu shuts the session down and
// tells every viewer, so the page shows "closed" instead of
// reconnecting forever.
test("close-browser from the socket closes the session and notifies viewers", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  let closed = false;
  ws.on("close", () => { closed = true; });
  ws.send(JSON.stringify({ type: "close-browser" }));
  await waitFor(() => messages.find((m) => m.type === "browser-closed"));
  await waitFor(() => closed);
  const res = await fetch(`${BASE_A}/sessions/${created.session_id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 404);
});

test("HTTP close also notifies open viewers that the browser closed", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  let closed = false;
  ws.on("close", () => { closed = true; });
  const res = await fetch(`${BASE_A}/sessions/${created.session_id}/close`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(res.status, 200);
  await waitFor(() => messages.find((m) => m.type === "browser-closed"));
  await waitFor(() => closed);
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
  // A mangled link still opens the site, not a search: a stray "/"
  // from the keyboard, an invisible mark from a copied RTL message,
  // or one slash in "https:/".
  ws.send(JSON.stringify({ type: "navigate", url: "/https://www.example.com" }));
  await waitFor(() => fake.navigations.includes("https://www.example.com"));
  ws.send(JSON.stringify({ type: "navigate", url: "\u200Fhttps://www.example.org" }));
  await waitFor(() => fake.navigations.includes("https://www.example.org"));
  ws.send(JSON.stringify({ type: "navigate", url: "https:/www.example.net" }));
  await waitFor(() => fake.navigations.includes("https://www.example.net"));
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

test("row 78: screencast is 896x630 q60, ack-paced (maxFramesInFlight 1)", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const start = await waitFor(() => fake.calls.find((c) =>
    c.method === "Page.startScreencast" && c.target === tabId));
  assert.equal(start.params.everyNthFrame, 1);
  assert.equal(start.params.quality, 60);
  assert.equal(start.params.maxWidth, 896);
  assert.equal(start.params.maxHeight, 630);
  assert.equal(start.params.maxFramesInFlight, 1);
  // Row 78 adaptive: scrolling steps frames down to 640x450 q50
  // (encode pressure), settling steps back to the base size.
  const startsBefore = fake.calls.filter((c) =>
    c.method === "Page.startScreencast" && c.target === tabId).length;
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 600 }] }));
  ws.send(JSON.stringify({ type: "touch", kind: "touchMove",
    points: [{ id: 1, x: 640, y: 500 }] }));
  const motion = await waitFor(() => fake.calls.filter((c) =>
    c.method === "Page.startScreencast" && c.target === tabId)
    .slice(startsBefore)
    .find((c) => c.params.maxWidth === 640));
  assert.equal(motion.params.maxHeight, 450);
  assert.equal(motion.params.quality, 50);
  ws.send(JSON.stringify({ type: "touch", kind: "touchEnd",
    points: [] }));
  await waitFor(() => fake.calls.filter((c) =>
    c.method === "Page.startScreencast" && c.target === tabId)
    .slice(startsBefore)
    .some((c) => c.params.maxWidth === 896), 4000);
  // Row 78: slider zoom is motion too — light frames while zooming,
  // not the full base size that lagged live.
  const zoomStartsBefore = fake.calls.filter((c) =>
    c.method === "Page.startScreencast" && c.target === tabId).length;
  ws.send(JSON.stringify({ type: "zoom", value: 60 }));
  const zoomMotion = await waitFor(() => fake.calls.filter((c) =>
    c.method === "Page.startScreencast" && c.target === tabId)
    .slice(zoomStartsBefore)
    .find((c) => c.params.maxWidth === 640));
  assert.equal(zoomMotion.params.maxHeight, 450);
  assert.equal(zoomMotion.params.quality, 50);
  ws.send(JSON.stringify({ type: "zoom", value: 0 }));
  ws.close();
});

// A slow viewer must get the newest frame, not a queue of stale
// ones: while one viewer cannot drain the stream, the relay drops
// frames for it once its socket holds more than a few frames, while
// a fast viewer still gets every frame.
test("a slow viewer is not force-fed stale frames", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const slow = connectViewer(BASE_A, created.session_id, created.token);
  const fast = connectViewer(BASE_A, created.session_id, created.token);
  await waitFor(() => slow.messages.find((m) => m.type === "frame"));
  await waitFor(() => fast.messages.find((m) => m.type === "frame"));
  // The slow viewer stops reading, like a phone on a slow connection
  // that cannot drain the stream. Its kernel buffers fill, the
  // relay's socket backs up, and frames are dropped for it.
  slow.ws._socket.pause();
  const slowBefore = slow.messages.filter((m) => m.type === "frame").length;
  const fastBefore = fast.messages.filter((m) => m.type === "frame").length;
  // Row 74: real frames arrive ack-paced (~50ms apart), never as
  // a 120-frame burst; emit spaced so the fast viewer's socket
  // drains between frames exactly as it does live, while the
  // paused viewer's buffers still fill and force drops.
  for (let i = 0; i < 120; i++) {
    fake.emitFrame(tabId, 65536);
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 2500));
  const slowGot = slow.messages.filter((m) => m.type === "frame").length - slowBefore;
  const fastGot = fast.messages.filter((m) => m.type === "frame").length - fastBefore;
  assert.equal(fastGot, 120);
  assert.ok(slowGot < 120, `slow viewer got ${slowGot} of 120 frames`);
  slow.ws.terminate();
  fast.ws.close();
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
    "reconnectNow", "show-keyboard", "hide-keyboard", "touchStart",
    "TOUCH_LIFT_SCREEN_PX", "touchPoint", "lostpointercapture",
    "cancelAllPointers",
    "btn-back", "btn-reload", "btn-menu",
    "addr", "addr-form", "submit", "addr.select", "menu-open", "menu-close", "close-browser", "browser-closed"]) {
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
    "btn-back": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-reconnect": makeEl(), "menu-close": makeEl(),
    addr: makeEl(),
    "addr-form": makeEl(),
    tabs: makeEl(),
    view: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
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
  // scale = max(1280/1080, 900/760) = 1.185..., lift = min(round(2 * scale), 8) = 2.
  assert.equal(touch.points[0].y, mouse.y - 2);
  assert.equal(touch.points[0].x, mouse.x);
  // Near the top edge the lift clamps at 0 instead of going negative;
  // the mouse point at the same spot is unlifted.
  fire("pointerup", { ...base, pointerType: "touch" });
  sent.length = 0;
  fire("pointerdown", { ...base, pointerType: "touch", pointerId: 2, clientY: 105 });
  assert.equal(sent.pop().points[0].y, 4);
  fire("pointerdown", { ...base, pointerType: "mouse", pointerId: 3, clientY: 105 });
  assert.equal(sent.pop().y, 6);
  // Closer to the top the lift would go negative, so it clamps at 0.
  // (Finger 2 is still down, so the start carries both points.)
  fire("pointerdown", { ...base, pointerType: "touch", pointerId: 4, clientY: 101 });
  const both = sent.pop().points;
  assert.equal(both.find((p) => p.id === 4).y, 0);
  assert.equal(both.find((p) => p.id === 2).y, 4);
  fire("pointerdown", { ...base, pointerType: "mouse", pointerId: 5, clientY: 101 });
  assert.equal(sent.pop().y, 1);
});

// A scroll must never turn into a pinch: a pointer whose up was lost
// (capture lost, socket dropped) must not linger as a second touch
// point on the next touch. The real client script runs in a stub DOM
// here so the pointer lifecycle is executed, not re-implemented.
test("a lost pointer does not turn the next scroll into a pinch", async () => {
  const { default: vm } = await import("node:vm");
  const js = fs.readFileSync(
    path.join(RELAY_DIR, "public/app.js"), "utf8");
  const sent = [];
  let now = 1000000;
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
    "btn-back": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-reconnect": makeEl(), "menu-close": makeEl(),
    addr: makeEl(),
    "addr-form": makeEl(),
    tabs: makeEl(),
    view: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
  };
  class FakeWS {
    static OPEN = 1; static CONNECTING = 0;
    constructor() { this.readyState = 1; }
    send(s) { sent.push(JSON.parse(s)); }
    close() {}
  }
  const sandbox = {
    console, setTimeout, clearTimeout, Date: { now: () => now },
    URLSearchParams,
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
  // Finger 1 down, then capture lost: a touchCancel ends it.
  fire("pointerdown", { ...base, pointerType: "touch" });
  assert.equal(sent.pop().points.length, 1);
  fire("lostpointercapture", { ...base, pointerType: "touch" });
  const cancel = sent.pop();
  assert.equal(cancel.kind, "touchCancel");
  // Finger 2 down: exactly one point, no phantom second finger.
  fire("pointerdown", { ...base, pointerId: 2, pointerType: "touch" });
  assert.equal(sent.pop().points.length, 1);
  // Finger 2's up is lost too; 11s later a new touch purges it first
  // (touchCancel) and then starts clean with one point.
  now += 11000;
  fire("pointerdown", { ...base, pointerId: 3, pointerType: "touch" });
  const start = sent.pop();
  assert.equal(start.kind, "touchStart");
  assert.equal(start.points.length, 1);
  assert.equal(start.points[0].id, 3);
  const purged = sent.pop();
  assert.equal(purged.kind, "touchCancel");
  assert.deepEqual(purged.points, [],
    "a touchCancel carries no points (CDP contract)");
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
    "btn-back": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-reconnect": makeEl(), "menu-close": makeEl(),
    addr: makeEl(), "addr-form": makeEl(), tabs: makeEl(), view: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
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

// The address bar works like a real browser's: tapping it selects the
// whole URL (so typing a link replaces it), and Go (form submit)
// navigates to the typed link and dismisses the keyboard. The real
// client script runs in a stub DOM here so the handlers are executed,
// not re-implemented.
test("the address bar selects all on focus and submits on Go", async () => {
  const { default: vm } = await import("node:vm");
  const js = fs.readFileSync(
    path.join(RELAY_DIR, "public/app.js"), "utf8");
  const sent = [];
  let selected = 0;
  let blurred = 0;
  function makeEl(extra = {}) {
    const el = {
      handlers: {}, style: {}, textContent: "", value: "",
      className: "", children: [], disabled: false,
      addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
      appendChild(child) { this.children.push(child); },
      setPointerCapture() {}, focus() {}, blur() { blurred++; }, ...extra,
    };
    Object.defineProperty(el, "innerHTML", {
      get() { return ""; },
      set() { el.children = []; },
    });
    return el;
  }
  const els = {
    frame: makeEl(), hint: makeEl(), state: makeEl(), who: makeEl(),
    kbd: makeEl(), "btn-kbd": makeEl(), "btn-muse": makeEl(),
    "btn-reconnect": makeEl(), "btn-back": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-reconnect": makeEl(), "menu-close": makeEl(),
    addr: makeEl({ select() { selected++; } }),
    "addr-form": makeEl(), tabs: makeEl(), view: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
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
  // Tapping the bar selects the whole URL.
  els.addr.handlers.focus[0]();
  assert.equal(selected, 1);
  // Typing a bare link and pressing Go sends a navigate message and
  // dismisses the keyboard (blur).
  els.addr.value = "example.org";
  els["addr-form"].handlers.submit[0]({ preventDefault() {} });
  assert.deepEqual(sent.pop(), { type: "navigate", url: "example.org" });
  assert.equal(blurred, 1);
  // An empty submit sends nothing.
  els.addr.value = "   ";
  els["addr-form"].handlers.submit[0]({ preventDefault() {} });
  assert.equal(sent.length, 0);
});

// Item 3 + 4: the bottom button is a toggle driven by the state
// message, the back button greys out with no history, the menu
// closes the browser, and a browser-closed notice shows "closed".
// The real client script runs in a stub DOM here so the toggle
// logic is executed, not re-implemented.
test("the control button toggles, back greys out, menu closes", async () => {
  const { default: vm } = await import("node:vm");
  const js = fs.readFileSync(
    path.join(RELAY_DIR, "public/app.js"), "utf8");
  const sent = [];
  function makeEl(extra = {}) {
    const el = {
      handlers: {}, style: {}, textContent: "", value: "",
      className: "", children: [], disabled: false,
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
    "btn-back": makeEl(), "btn-reload": makeEl(),
    "btn-menu": makeEl(), menu: makeEl(),
    "menu-open": makeEl(), "menu-reconnect": makeEl(), "menu-close": makeEl(),
    addr: makeEl(), "addr-form": makeEl(), tabs: makeEl(), view: makeEl({ getBoundingClientRect: () => (
      { left: 0, top: 100, width: 1080, height: 760 }) }),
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
  const stateMsg = (control, url, canGoBack) => ({
    type: "state", control, url, title: "", tabs: [],
    canGoBack, canGoForward: false,
  });
  // Muse holds control at first: the button offers manual control
  // and back is greyed out with no history.
  FakeWS.last.onmessage({ data: JSON.stringify(
    stateMsg("muse", "https://example.com", false)) });
  assert.equal(els["btn-muse"].textContent, "✋ برگردان به کنترل دستی");
  assert.equal(els.who.textContent, "کنترل دست میوز است");
  assert.equal(els["btn-back"].disabled, true);
  // Tapping it takes control for the user and flips the label at once.
  els["btn-muse"].handlers.click[0]();
  assert.deepEqual(sent.pop(), { type: "control", control: "user" });
  assert.equal(els["btn-muse"].textContent, "↩️ برگردان به میوز");
  assert.equal(els.who.textContent, "کنترل دست توست");
  // With history, back is enabled; the label follows the state.
  FakeWS.last.onmessage({ data: JSON.stringify(
    stateMsg("user", "https://www.google.com", true)) });
  assert.equal(els["btn-muse"].textContent, "↩️ برگردان به میوز");
  assert.equal(els["btn-back"].disabled, false);
  // Tapping it again hands control back to Muse.
  els["btn-muse"].handlers.click[0]();
  assert.deepEqual(sent.pop(), { type: "control", control: "muse" });
  assert.equal(els["btn-muse"].textContent, "✋ برگردان به کنترل دستی");
  // The menu close item sends close-browser, and the relay's
  // browser-closed notice shows the closed hint.
  els["menu-close"].handlers.click[0]();
  assert.deepEqual(sent.pop(), { type: "close-browser" });
  FakeWS.last.onmessage({ data: JSON.stringify({ type: "browser-closed" }) });
  assert.equal(els.hint.textContent, "مرورگر بسته شد ✅");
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

// Row 1: with initData binding on, a socket that never verifies gets
// neither state nor frames — even while a verified viewer watches the
// same session and the page paints. Before the fix the unverified
// socket joined `viewers` at once and received both for up to 10s.
test("an unverified socket gets no state and no frames (row 1)", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_C, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  // Socket 1 verifies with a genuine Telegram-signed initData.
  const v1 = connectViewer(BASE_C, created.session_id, created.token);
  await waitFor(() => v1.messages.find((m) => m.type === "need-init"));
  v1.ws.send(JSON.stringify({ type: "init", initData: buildInitData() }));
  await waitFor(() => v1.messages.find((m) => m.type === "state"));
  // Socket 2 has the right session token but never sends `init`.
  const v2 = connectViewer(BASE_C, created.session_id, created.token);
  await waitFor(() => v2.messages.find((m) => m.type === "need-init"));
  // Something that broadcasts state, and a frame, while socket 2 is pending.
  v1.ws.send(JSON.stringify({ type: "control", control: "user" }));
  fake.emitFrame(targetId);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(v2.messages.filter((m) => m.type === "state").length, 0,
    "unverified socket must get no state");
  assert.equal(v2.messages.filter((m) => m.type === "frame").length, 0,
    "unverified socket must get no frames");
  // The verified socket got both, so the test actually exercised the flow.
  assert.ok(v1.messages.some((m) => m.type === "state"));
  assert.ok(v1.messages.some((m) => m.type === "frame"));
  v1.ws.close();
  v2.ws.close();
});

// Row 10 (live): the relay accepts a genuinely-signed initData, and
// refuses to start with the old TELEGRAM_BOT_TOKEN_SHA256 variable
// (SHA256(bot token) never verified a Mini App initData).
test("the relay refuses the old initData variable (row 10)", async () => {
  const child = spawnRelay(18726, {
    TELEGRAM_BOT_TOKEN_SHA256: "a".repeat(64),
  });
  const code = await Promise.race([
    new Promise((r) => child.on("exit", r)),
    new Promise((r) => setTimeout(() => r("no-exit"), 10000)),
  ]);
  child.kill("SIGTERM");
  assert.equal(code, 1, "old initData variable must refuse to start");
});

// Row 11: the 3s idle pause used to freeze the view while Muse drove
// over HTTP — only viewer input and navigation resumed the stream.
// An HTTP driving action must resume it at once.
test("an HTTP driving action resumes the stream after the idle pause (row 11)", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const stopsBefore = fake.stopScreencastCalls;
  // No input for longer than the 3s idle window: the stream pauses.
  await new Promise((r) => setTimeout(r, 4000));
  assert.ok(fake.stopScreencastCalls > stopsBefore,
    "idle pause must stop the screencast");
  // A Muse HTTP action (scroll) resumes the stream at once.
  const startsBefore = fake.startScreencastCalls;
  const res = await fetch(`${BASE_A}/sessions/${created.session_id}/scroll`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ deltaY: -100 }),
  });
  assert.equal(res.status, 200);
  await waitFor(() => fake.startScreencastCalls > startsBefore);
  ws.close();
});

// Row 26: a viewer that disconnects at once — before the screencast
// start finishes — must still run the close handler (no leaked
// viewer). The handler is registered before any await now, so the
// disconnect is logged even for an immediate close.
test("a viewer that disconnects at once is removed, not leaked (row 26)", async () => {
  const created = await createSession(BASE_B, "https://example.com");
  const { ws } = connectViewer(BASE_B, created.session_id, created.token);
  await new Promise((r) => ws.on("open", r));
  ws.close();
  await waitFor(() => logsB.includes(`viewer disconnected ${created.session_id}`));
  // And the session still works for the next viewer.
  const v2 = connectViewer(BASE_B, created.session_id, created.token);
  await waitFor(() => v2.messages.find((m) => m.type === "state"));
  v2.ws.close();
});

// Row 12: forwarded headers are ignored unless a trusted proxy is
// configured — a forged X-Forwarded-For must not pick the lockout
// key. Five failed auths claiming to come from 9.9.9.9 lock the
// direct socket IP instead: a correct request from this socket is
// then locked out too.
test("a forged X-Forwarded-For cannot pick the lockout key (row 12)", async () => {
  const relay = spawnRelay(18723, {});
  try {
    await waitForHealth("http://127.0.0.1:18723");
    const base = "http://127.0.0.1:18723";
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/sessions`, {
        method: "POST",
        headers: {
          Authorization: "Bearer wrong-secret",
          "X-Forwarded-For": "9.9.9.9",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(r.status, 401);
    }
    const locked = await fetch(`${base}/sessions/nope`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.equal(locked.status, 429);
    const locked2 = await fetch(`${base}/sessions/nope`, {
      headers: { Authorization: `Bearer ${SECRET}`, "X-Forwarded-For": "9.9.9.9" },
    });
    assert.equal(locked2.status, 429);
  } finally {
    relay.kill("SIGTERM");
  }
});

// Row 12 (complement): with TRUST_PROXY=1 the forwarded header IS
// believed — the same five failures lock 9.9.9.9, and a correct
// request without the header still works.
test("with TRUST_PROXY=1 a forwarded header is believed (row 12)", async () => {
  const relay = spawnRelay(18724, { TRUST_PROXY: "1" });
  try {
    await waitForHealth("http://127.0.0.1:18724");
    const base = "http://127.0.0.1:18724";
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/sessions`, {
        method: "POST",
        headers: {
          Authorization: "Bearer wrong-secret",
          "X-Forwarded-For": "9.9.9.9",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(r.status, 401);
    }
    const clean = await fetch(`${base}/sessions/nope`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.equal(clean.status, 404);
    const locked = await fetch(`${base}/sessions/nope`, {
      headers: { Authorization: `Bearer ${SECRET}`, "X-Forwarded-For": "9.9.9.9" },
    });
    assert.equal(locked.status, 429);
  } finally {
    relay.kill("SIGTERM");
  }
});

// Row 74 ack pacing: frames are forwarded immediately, but acks
// (which let Chrome generate the next frame) are paced to the
// interacting cap, so a repainting page cannot drive encode at
// display rate. 20 frames emitted at once must not produce 20
// acks at once.
test("row 74: screencast acks are paced, frames are not delayed", async () => {
  const known = new Set(fake.targets.keys());
  const created = await createSession(BASE_A, "https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const { ws, messages } = connectViewer(
    BASE_A, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  await waitFor(() => fake.calls.find((c) =>
    c.method === "Page.startScreencast" && c.target === tabId));
  const acks = () => fake.calls.filter((c) =>
    c.method === "Page.screencastFrameAck" && c.target === tabId).length;
  const acksBefore = acks();
  const framesBefore = messages.filter((m) => m.type === "frame").length;
  for (let i = 0; i < 20; i++) fake.emitFrame(tabId);
  await new Promise((r) => setTimeout(r, 120));
  const framesGot = messages.filter((m) => m.type === "frame").length
    - framesBefore;
  assert.equal(framesGot, 20, "frames must forward without pacing delay");
  const acksGot = acks() - acksBefore;
  assert.ok(acksGot <= 4,
    `20 frames produced ${acksGot} acks in 120ms — ack pacing is not capping generation`);
  ws.close();
});
