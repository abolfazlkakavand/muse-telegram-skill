// Regression test (row 69): the REAL root cause of the video's
// desync. The relay used to zoom with Input.synthesizePinchGesture,
// but live proof (2026-12-11, real Chrome 158) shows the synthetic
// pinch zooms IN but NEVER zooms out — a factor < 1 leaves the
// page scale unchanged on Google and on example.com, so a drag
// back to 5 left the page at 97's zoom. The relay now zooms with
// REAL two-finger touch events (dispatchTouchEvent), which zoom
// both ways live (pinch-in: Google 2.90 -> 1.0). This test drives
// the slider 97 -> 5 through the real relay + fake Chrome and
// requires the page to actually unzoom and the slider to show 5.
// The reconciler is DISABLED here (60s interval) so it cannot mask
// the fix: the slider must be corrected by the gesture's own
// broadcast, not by a later reconciler pass.
// The async-landing delay (100ms, a realistic compositor lag) is
// applied to the REAL touch pinch: a scale read immediately after
// the pinch can return the STALE pre-pinch scale, so the relay
// must wait for the scale to settle (readSettledScale) instead of
// trusting the immediate read.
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
const PORT = 18788;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-secret-1234567890";
const APP_JS = fs.readFileSync(path.join(RELAY_DIR, "public", "app.js"), "utf8");

// The gesture lands 100ms after the CDP command returns — a
// realistic compositor lag, longer than the relay's immediate read
// (so the first read is stale) but shorter than a drag pause.
const APPLY_DELAY_MS = 100;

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

const zoomScale = (v) => Math.pow(3, v / 100);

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
  const received = [];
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
    window: { addEventListener() {} },
    location: {
      search: `?s=${sessionId}&t=${token}`,
      protocol: "http:",
      host: `127.0.0.1:${PORT}`,
    },
    WebSocket: BridgeSocket,
    Date, setTimeout, clearTimeout, URLSearchParams, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox);
  return { elements, received };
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

function dragSlider(elements, fromV, toV) {
  const slider = elements["zoom-slider"];
  const yFor = (v) => 506 * (1 - v / 100);
  slider.dispatch("pointerdown", sliderEvent(yFor(fromV)));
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
  fake = await startFakeChrome({ cdpReplyDelayMs: 10, touchPinchApplyDelayMs: APPLY_DELAY_MS });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-zoom-delay-"));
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

async function newClientSession() {
  const known = new Set(fake.targets.keys());
  const created = await createSession("https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  const client = loadRealClient(created.session_id, created.token);
  await waitFor(() => client.received.find((m) => m.type === "state"), 5000);
  return { tabId, client, created };
}

test("async gesture (100ms apply delay) — drag 97 then 5, slider tracks the true scale", async () => {
  const { tabId, client } = await newClientSession();
  const { elements, received } = client;
  dragSlider(elements, 0, 97);
  await waitFor(() => Math.abs(pageScaleOf(tabId) - zoomScale(97)) < 0.05, 8000);
  // The gesture's own broadcast must carry the TRUE settled scale
  // (2.90), not the stale pre-gesture scale (1). The reconciler is
  // disabled, so if the slider is still 0 after 500ms the settle
  // fix did NOT work — this is the regression the video showed
  // (slider 0/5 while the page sat at 97's zoom).
  await new Promise((r) => setTimeout(r, 500));
  // Row 71: rest is within 2% of the target scale, so the slider
  // shows the true scale's value (97 give or take the band).
  assert.ok(Math.abs(clientSliderValue(elements) - 97) <= 2,
    `slider must show ~97 (the page's true scale), got ${clientSliderValue(elements)}`);
  assert.ok(Math.abs(lastBroadcastScale(received) - zoomScale(97)) / zoomScale(97) <= 0.02,
    `broadcast must carry the true scale ~${zoomScale(97)}, got ${lastBroadcastScale(received)}`);
  // Video f4: drag back to 5 — the page must actually unzoom (the
  // factor is computed from the true confirmed scale, not a stale
  // one) and the slider must agree.
  dragSlider(elements, 97, 5);
  await new Promise((r) => setTimeout(r, 3000));
  assert.ok(Math.abs(pageScaleOf(tabId) - zoomScale(5)) / zoomScale(5) <= 0.02,
    `page must settle at ~${zoomScale(5)}, got ${pageScaleOf(tabId)}`);
  assert.ok(Math.abs(clientSliderValue(elements) - 5) <= 2,
    `slider must show ~5, got ${clientSliderValue(elements)}`);
});
