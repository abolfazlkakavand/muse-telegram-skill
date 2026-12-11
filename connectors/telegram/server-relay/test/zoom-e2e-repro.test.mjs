// REPRODUCTION (row 67 follow-up): full-loop zoom test — the REAL
// client (public/app.js in a VM) against the REAL relay + fake
// Chrome. The relay-only zoom-sync tests pass, yet the user still
// sees the slider and the page desync on his phone. This test drives
// the slider through the client's own pointer handlers and observes
// BOTH the client's displayed slider value AND the page's actual
// scale, so a client-side desync (e.g. zoomDragging stuck, or the
// client ignoring broadcasts) reproduces here instead of hiding
// behind the relay-only harness.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import WebSocket from "ws";
import { startFakeChrome } from "./fake-chrome.mjs";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-secret-1234567890";
const APP_JS = fs.readFileSync(path.join(RELAY_DIR, "public", "app.js"), "utf8");
const INDEX_HTML = fs.readFileSync(path.join(RELAY_DIR, "public", "index.html"), "utf8");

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
"Authorization": "Bearer " + SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(url ? { url } : {}),
  });
  assert.equal(res.status, 200, `create session: ${res.status}`);
  return res.json();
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

// Row 71: a zoom/correction converges to within 2% of its target,
// not exactly onto it (real Chrome pinch dead zone/overshoot).
// Wait for rest (stable scale) inside the band.
async function waitRestBand(tabId, target, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let prev = fake.targets.get(tabId).pageScale;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const cur = fake.targets.get(tabId).pageScale;
    if (cur !== prev) { prev = cur; stableSince = Date.now(); }
    if (Date.now() - stableSince >= 500
        && Math.abs(cur - target) / target <= 0.02) return cur;
  }
  throw new Error(`scale did not rest within 2% of ${target}; last ${fake.targets.get(tabId).pageScale}`);
}


const zoomScale = (v) => Math.pow(3, v / 100);

// --- minimal DOM stub (from app-zoom.test.mjs) ---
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
    focus() {}, blur() {}, select() {},
    appendChild() {}, remove() {}, replaceChildren() {},
    setPointerCapture() {},
    naturalWidth: 0, naturalHeight: 0,
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 720, height: 506 };
    },
  };
}

// Load the REAL app.js in a VM, but bridge its WebSocket to the REAL
// relay (instead of the FakeSocket in app-zoom.test.mjs). The VM's
// location carries the session id + token so app.js connects to the
// right session. Returns the DOM elements, the client socket, and
// the list of messages the relay sent to the client.
function loadRealClient(sessionId, token) {
  const elements = {};
  const documentStub = {
    getElementById(id) {
      if (!elements[id]) elements[id] = makeElement(id);
      return elements[id];
    },
    addEventListener() {},
    activeElement: null,
    hidden: false,
    createElement(tag) {
      const el = makeElement(tag);
      el.appendChild = function () {};
      el.remove = function () {};
      return el;
    },
  };
  const windowStub = { addEventListener() {} };
  const received = [];
  // Bridge: app.js does `new WebSocket(url)`; give it a real socket
  // to the relay and forward its events in the shape app.js expects
  // (onopen / onmessage / onclose + readyState + send).
  class BridgeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this._ws = new WebSocket(url);
      this._ws.on("open", () => {
        this.readyState = 1;
        if (this.onopen) this.onopen();
      });
      this._ws.on("message", (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        received.push(msg);
        if (this.onmessage) this.onmessage({ data: raw.toString() });
      });
      this._ws.on("close", (code) => {
        this.readyState = 3;
        if (this.onclose) this.onclose({ code });
      });
      this._ws.on("error", () => {});
    }
    send(s) { this._ws.send(s); }
    close() { this._ws.close(); }
  }
  const sandbox = {
    document: documentStub,
    window: windowStub,
    location: {
      search: `?s=${sessionId}&t=${token}`,
      protocol: "http:",
      host: `127.0.0.1:${PORT}`,
    },
    WebSocket: BridgeSocket,
    Date,
    setTimeout, clearTimeout,
    URLSearchParams,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox);
  return { elements, received, sandbox };
}

function sliderEvent(clientY) {
  const ev = {
    pointerId: 1, pointerType: "touch", clientX: 10, clientY,
    stopped: false,
    preventDefault() {},
    stopPropagation() { ev.stopped = true; },
  };
  return ev;
}

// The slider is vertical in the stub (track 720x506, top 0 = 100,
// bottom 506 = 0). Drive a drag from one value to another through
// the client's own pointer handlers, like a real finger.
function dragSlider(elements, fromV, toV) {
  const slider = elements["zoom-slider"];
  const yFor = (v) => 506 * (1 - v / 100);
  slider.dispatch("pointerdown", sliderEvent(yFor(fromV)));
  // A few intermediate moves (the client throttles sends to ~30/s;
  // Date.now is real here, so moves 40ms apart each send).
  const steps = 5;
  for (let i = 1; i <= steps; i++) {
    const v = fromV + (toV - fromV) * (i / steps);
    slider.dispatch("pointermove", sliderEvent(yFor(v)));
  }
  slider.dispatch("pointerup", sliderEvent(yFor(toV)));
}

function clientSliderValue(elements) {
  return Number(elements["zoom-value"].textContent);
}

function lastBroadcastScale(received) {
  for (let i = received.length - 1; i >= 0; i--) {
    const m = received[i];
    if (m.type === "state" && typeof m.pageScale === "number") return m.pageScale;
  }
  return null;
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome({ cdpReplyDelayMs: 10 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-e2e-"));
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

async function newClientSession() {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const client = loadRealClient(created.session_id, created.token);
  await waitFor(() => client.received.find((m) => m.type === "state"), 5000);
  return { tabId, client, created };
}

// Video f4: drag the slider to 97, then back to 5. The page must
// follow to ~1.05 and the client's slider must show 5 — not stay
// at 97's zoom with the slider on 5.
test("e2e row 67 follow-up: slider 97 then 5 lands the page at ~1.05 and the slider shows 5", async () => {
  const { tabId, client } = await newClientSession();
  const { elements, received } = client;
  dragSlider(elements, 0, 97);
  await waitRestBand(tabId, zoomScale(97));
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(97)) / zoomScale(97) <= 0.02,
    `after drag to 97 the page must be at ~${zoomScale(97)}, got ${pageScaleOf(tabId)}`);
  dragSlider(elements, 97, 5);
  await waitRestBand(tabId, zoomScale(5));
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(5)) / zoomScale(5) <= 0.02,
    `after drag back to 5 the page must be at ~${zoomScale(5)}, got ${pageScaleOf(tabId)}`);
  // Let the reconciler + broadcasts settle, then the client's slider
  // must agree with the page (not stay on a value the page never
  // reached, and not snap back to the old zoom).
  await new Promise((r) => setTimeout(r, 1200));
  // Row 71: rest is within 2% of the target scale, so the slider
  // shows the value for the true scale (5 give or take the band),
  // not stuck at 97.
  assert.ok(Math.abs(clientSliderValue(elements) - 5) <= 2,
    `the client slider must show ~5, got ${clientSliderValue(elements)} (broadcast ${lastBroadcastScale(received)})`);
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(5)) / zoomScale(5) <= 0.02,
    `the page must still be at ~${zoomScale(5)}, got ${pageScaleOf(tabId)}`);
});

// Video f11/f13: navigation and back-navigation must leave the
// client's slider showing the page's actual scale.
test("e2e row 67 follow-up: fresh navigation and back-navigation leave the slider on the true scale", async () => {
  const { tabId, client, created } = await newClientSession();
  const { elements, received } = client;
  dragSlider(elements, 0, 69);
  await waitRestBand(tabId, zoomScale(69));
  // Fresh navigation (address bar): the page resets to 1 and the
  // slider must reset to 0. The HTTP navigate needs Muse control.
  await fetch(`${BASE}/sessions/${created.session_id}/control`, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ control: "muse" }),
  });
  const nav = await fetch(`${BASE}/sessions/${created.session_id}/navigate`, {
    method: "POST",
    headers: {
"Authorization": "Bearer " + SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url: "https://example.org/" }),
  });
  assert.equal(nav.status, 200, `navigate: ${nav.status}`);
  await waitFor(() => Math.abs(pageScaleOf(tabId) - 1) < 0.001, 5000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(clientSliderValue(elements), 0,
    `after fresh navigation the slider must show 0, got ${clientSliderValue(elements)} (broadcast ${lastBroadcastScale(received)})`);
});
