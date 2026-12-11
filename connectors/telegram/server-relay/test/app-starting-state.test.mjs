// Client-side "starting" state tests for public/app.js (row 54):
// the socket opening only means the relay answered — the browser
// itself may still be booting (Notte hands the session back before
// its Chrome is ready), so until the first screencast frame arrives
// the page is black and the status must say the browser is starting,
// not "connected". The first frame flips it to connected. After a
// reconnect the last frame is still on screen, so it goes straight
// to connected. app.js runs in a browser, so this file loads it in
// a vm context with a minimal DOM stub (same harness shape as
// app-zoom.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");

function makeElement(id) {
  const listeners = new Map();
  return {
    id,
    style: {},
    textContent: "",
    innerHTML: "",
    value: "",
    disabled: false,
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, ev) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    focus() {},
    blur() {},
    select() {},
    setPointerCapture() {},
    naturalWidth: 0,
    naturalHeight: 0,
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 720, height: 506 };
    },
  };
}

function loadApp() {
  const clock = { now: 1_000_000 };
  const elements = {};
  const documentStub = {
    getElementById(id) {
      if (!elements[id]) elements[id] = makeElement(id);
      return elements[id];
    },
    addEventListener() {},
    activeElement: null,
    hidden: false,
  };
  const windowStub = { addEventListener() {} };
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(s) { this.sent.push(s); }
    close() { this.readyState = 3; }
  }
  const sandbox = {
    document: documentStub,
    window: windowStub,
    location: {
      search: "?s=sess&t=tok",
      protocol: "https:",
      host: "127.0.0.1",
    },
    WebSocket: FakeSocket,
    Date: { now: () => clock.now },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox);
  const ws = sockets[0];
  assert.ok(ws, "app.js should open a WebSocket on load");
  ws.readyState = 1;
  if (ws.onopen) ws.onopen();
  return { clock, elements, ws, sockets };
}

function statusOf(elements) {
  return elements["state"].innerHTML;
}

function sendMessage(ws, msg) {
  assert.ok(ws.onmessage, "the socket must have an onmessage handler");
  ws.onmessage({ data: JSON.stringify(msg) });
}

// On open, before the first frame, the status says the browser is
// starting — not "connected": the socket only means the relay
// answered, and the page is still black while Chrome boots.
test("on open, before the first frame, the status says the browser is starting", () => {
  const { elements } = loadApp();
  assert.ok(statusOf(elements).includes("در حال راه‌اندازی مرورگر"),
    `status must say starting, got: ${statusOf(elements)}`);
  assert.ok(!statusOf(elements).includes("وصل شد"),
    "the status must not claim connected before any frame");
});

// A state message arriving before any frame must not flip the
// status to connected either.
test("a state message before any frame keeps the starting status", () => {
  const { elements, ws } = loadApp();
  sendMessage(ws, { type: "state", control: "user" });
  assert.ok(statusOf(elements).includes("در حال راه‌اندازی مرورگر"),
    `status must still say starting, got: ${statusOf(elements)}`);
});

// The first frame flips the status to connected, with the green dot.
test("the first frame flips the status to connected", () => {
  const { elements, ws } = loadApp();
  sendMessage(ws, { type: "frame", data: "AAAA" });
  assert.ok(statusOf(elements).includes("وصل شد"),
    `status must say connected after the first frame, got: ${statusOf(elements)}`);
  assert.ok(statusOf(elements).includes('class="dot on"'),
    "the connected dot must be on after the first frame");
});

// After a reconnect the last frame is still on screen, so the
// socket opening goes straight to connected — no starting state.
test("after a reconnect, the status goes straight to connected", async () => {
  const { elements, ws, sockets } = loadApp();
  sendMessage(ws, { type: "frame", data: "AAAA" });
  assert.ok(statusOf(elements).includes("وصل شد"),
    "the first frame must flip the status to connected");
  // Drop the socket: the app retries after 2s (backoff 2000 * 1).
  // A real close sets readyState first (connect() refuses a second
  // socket while the old one is still open), then fires onclose.
  assert.ok(ws.onclose, "the socket must have an onclose handler");
  ws.close();
  ws.onclose({});
  const deadline = Date.now() + 5000;
  while (sockets.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(sockets.length, 2, "the app must reconnect with a new socket");
  const ws2 = sockets[1];
  ws2.readyState = 1;
  if (ws2.onopen) ws2.onopen();
  assert.ok(statusOf(elements).includes("وصل شد"),
    `after a reconnect the status must go straight to connected, got: ${statusOf(elements)}`);
});
