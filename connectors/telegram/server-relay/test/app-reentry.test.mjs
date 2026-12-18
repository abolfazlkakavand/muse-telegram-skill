// Re-entry tests (owner bug 2026-12-12): leaving the browser to chat
// and coming back sometimes showed a frozen/late page. Root cause: a
// minimized WebApp keeps a half-open socket that still reads OPEN but
// carries nothing, and reconnectNow() trusted `connected`/OPEN and
// did nothing until the relay heartbeat killed it. Now return-to-page
// probes with an app-level ping and force-reconnects on silence; a
// hung CONNECTING handshake is likewise replaced.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");
// Stage 11: the viewer WebSocket handler moved to lib/ws.js.
const SERVER_JS = fs.readFileSync(
  path.join(__dirname, "..", "lib", "ws.js"), "utf8");

function makeElement(id) {
  const listeners = new Map();
  return {
    id, style: {}, textContent: "", innerHTML: "", value: "",
    disabled: false,
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, ev) { for (const fn of listeners.get(type) || []) fn(ev); },
    focus() {}, blur() {}, select() {}, setPointerCapture() {},
    naturalWidth: 0, naturalHeight: 0,
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 720, height: 506 };
    },
  };
}

function loadApp() {
  const clock = { now: 1_000_000 };
  const elements = {};
  const docListeners = new Map();
  const documentStub = {
    getElementById(id) {
      if (!elements[id]) elements[id] = makeElement(id);
      return elements[id];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    activeElement: null, hidden: false,
  };
  const timers = [];
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor(url) {
      this.url = url; this.readyState = 0; this.sent = [];
      sockets.push(this);
    }
    send(s) { this.sent.push(s); }
    close() { this.readyState = 3; }
  }
  const sandbox = {
    document: documentStub,
    window: { addEventListener() {} },
    location: { search: "?s=sess&t=tok", protocol: "https:", host: "127.0.0.1" },
    WebSocket: FakeSocket,
    Date: { now: () => clock.now },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    URLSearchParams, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox);
  const ws = sockets[0];
  ws.readyState = 1;
  ws.onopen();
  const fireVisible = () => {
    for (const fn of docListeners.get("visibilitychange") || []) fn();
  };
  const runTimers = (ms) => {
    for (const t of timers.splice(0)) if (t.ms === ms) t.fn();
  };
  return { clock, ws, sockets, fireVisible, runTimers };
}

test("return to a live socket probes with ping and keeps it on pong", () => {
  const { clock, ws, sockets, fireVisible, runTimers } = loadApp();
  clock.now += 60000;
  fireVisible();
  assert.ok(ws.sent.some((s) => s.includes('"ping"')),
    "return must probe the socket");
  ws.onmessage({ data: JSON.stringify({ type: "pong" }) });
  runTimers(2500);
  assert.equal(sockets.length, 1, "a live socket must not be replaced");
});

test("return to a zombie socket force-reconnects on probe silence", () => {
  const { clock, ws, sockets, fireVisible, runTimers } = loadApp();
  clock.now += 60000;
  fireVisible();
  runTimers(2500);
  assert.equal(sockets.length, 2,
    "silence after the probe must open a fresh socket");
  assert.equal(ws.readyState, 3, "the zombie socket is closed");
});

test("relay answers the app-level ping with pong", () => {
  assert.ok(SERVER_JS.includes('msg.type === "ping"'));
  assert.ok(SERVER_JS.includes('JSON.stringify({ type: "pong" })'));
});
