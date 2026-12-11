// Client-side zoom-slider tests for public/app.js: the slider
// lives OUTSIDE the frame, in the black letterbox around it
// (row 61) — a horizontal bar below the frame in portrait, a
// vertical bar to the frame's right in landscape (0-100,
// logarithmic scale = 3^(v/100), so 0 -> 1, 50 -> ~1.73, 100
// -> 3). Dragging it sends {type:"zoom", value} to the relay,
// which sets the exact scale with Emulation.setPageScaleFactor
// (the same exact set the pinch correction uses, not a gesture).
// The sends are throttled to ~30/sec during a drag (row 59) —
// the thumb/value still update on every move. A pinch updates
// the slider back through the state message's pageScale, so the
// two stay in sync. Tapping the value bubble resets to 0. A drag
// on the slider must never reach the page (no touch is sent).
// app.js runs in a browser, so this file loads it in a vm context
// with a minimal DOM stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");
const INDEX_HTML = fs.readFileSync(
  path.join(__dirname, "..", "public", "index.html"), "utf8");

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
  return { clock, elements, ws };
}

function sentZoom(ws) {
  return ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "zoom");
}

function sentTouches(ws) {
  return ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "touch");
}

// A pointer event on the slider. The stub track rect is 720x506
// (top 0, bottom 506), so clientY 506 is the bottom (value 0),
// 0 is the top (value 100) and 253 is the middle (value 50).
// Records whether stopPropagation was called.
function sliderEvent(clientY) {
  const ev = {
    pointerId: 1, pointerType: "touch", clientX: 10, clientY,
    stopped: false,
    preventDefault() {},
    stopPropagation() { ev.stopped = true; },
  };
  return ev;
}

function stateMessage(ws, pageScale) {
  assert.ok(ws.onmessage, "the socket must have an onmessage handler");
  ws.onmessage({ data: JSON.stringify({
    type: "state", control: "user", pageScale,
  }) });
}

// The slider exists in the page: outside the frame wrapper
// (row 61 — it sat on the frame's right edge, where the hand
// lands), with its value bubble, track and thumb.
test("the zoom slider markup is in the page", () => {
  assert.ok(INDEX_HTML.includes('id="zoom-slider"'),
    "index.html must have the zoom slider");
  assert.ok(INDEX_HTML.includes('id="zoom-value"'),
    "index.html must have the zoom value bubble");
  assert.ok(INDEX_HTML.includes('id="zoom-track"'),
    "index.html must have the zoom track");
  assert.ok(INDEX_HTML.includes('id="zoom-thumb"'),
    "index.html must have the zoom thumb");
  // Outside the frame wrapper (a sibling of the clip, not inside
  // it): the clip contains only the img.
  assert.ok(INDEX_HTML.includes('<div id="frame-clip"><img id="frame" alt=""></div>'),
    "frame-clip must contain only the img; the slider must be a sibling");
});

// Dragging the slider sends the value: bottom is 0, top is 100,
// the middle is 50. The thumb and the value label follow. The
// sends are throttled to ~30/sec (row 59), so the clock advances
// between moves.
test("dragging the slider sends 0 at the bottom, 100 at the top, 50 in the middle", () => {
  const { clock, elements, ws } = loadApp();
  const slider = elements["zoom-slider"];
  const thumb = elements["zoom-thumb"];
  const value = elements["zoom-value"];
  // Bottom (value 0, normal).
  slider.dispatch("pointerdown", sliderEvent(506));
  assert.deepEqual(sentZoom(ws).map((m) => m.value), [0]);
  assert.equal(thumb.style.bottom, "0%");
  assert.equal(value.textContent, "0");
  // Drag to the middle (value 50).
  clock.now += 40;
  slider.dispatch("pointermove", sliderEvent(253));
  assert.deepEqual(sentZoom(ws).map((m) => m.value), [0, 50]);
  assert.equal(thumb.style.bottom, "50%");
  assert.equal(value.textContent, "50");
  // Drag to the top (value 100, the cap).
  clock.now += 40;
  slider.dispatch("pointermove", sliderEvent(0));
  assert.deepEqual(sentZoom(ws).map((m) => m.value), [0, 50, 100]);
  assert.equal(thumb.style.bottom, "100%");
  assert.equal(value.textContent, "100");
  slider.dispatch("pointerup", sliderEvent(0));
  // A drag past the track's ends clamps, it never sends >100.
  slider.dispatch("pointerdown", sliderEvent(-50));
  assert.equal(sentZoom(ws)[sentZoom(ws).length - 1].value, 100);
  slider.dispatch("pointerup", sliderEvent(-50));
});

// A drag on the slider never reaches the page: no touch is sent,
// and the event is stopped so the view's pointer handlers never
// see it.
test("a slider drag sends no touch to the page", () => {
  const { elements, ws } = loadApp();
  const slider = elements["zoom-slider"];
  const down = sliderEvent(400);
  slider.dispatch("pointerdown", down);
  assert.ok(down.stopped, "the slider drag must stop propagation");
  slider.dispatch("pointermove", sliderEvent(300));
  slider.dispatch("pointerup", sliderEvent(300));
  assert.equal(sentTouches(ws).length, 0,
    "a slider drag must not send any touch to Chrome");
  assert.ok(sentZoom(ws).length > 0, "the drag must send a zoom");
});

// Tapping the value bubble resets to 0 (and does not start a drag:
// the bubble's pointerdown is stopped, so no zoom-from-height is
// sent before the reset).
test("tapping the value bubble resets the zoom to 0", () => {
  const { elements, ws } = loadApp();
  const slider = elements["zoom-slider"];
  const value = elements["zoom-value"];
  // Zoom in first.
  slider.dispatch("pointerdown", sliderEvent(0));
  slider.dispatch("pointerup", sliderEvent(0));
  assert.equal(sentZoom(ws)[sentZoom(ws).length - 1].value, 100);
  assert.equal(value.textContent, "100");
  // Tap the bubble: pointerdown must not start a drag.
  const down = sliderEvent(10);
  value.dispatch("pointerdown", down);
  assert.ok(down.stopped, "the bubble tap must not start a drag");
  assert.equal(sentZoom(ws)[sentZoom(ws).length - 1].value, 100,
    "the bubble pointerdown alone must not send a zoom");
  // The tap (click) resets.
  const click = { stopped: false, stopPropagation() { click.stopped = true; } };
  value.dispatch("click", click);
  assert.ok(click.stopped, "the bubble click must stop propagation");
  assert.equal(sentZoom(ws)[sentZoom(ws).length - 1].value, 0);
  assert.equal(value.textContent, "0");
  assert.equal(elements["zoom-thumb"].style.bottom, "0%");
});

// Two-way sync: a pinch changes the page scale, and the state
// message carries it back — the slider moves to match (1.73 is
// ~50, 1 is 0, 3 is 100). The slider never sends while syncing.
test("a state pageScale moves the slider (pinch syncs back)", () => {
  const { elements, ws } = loadApp();
  const thumb = elements["zoom-thumb"];
  const value = elements["zoom-value"];
  stateMessage(ws, 1.73);
  assert.equal(value.textContent, "50");
  assert.equal(thumb.style.bottom, "50%");
  assert.equal(sentZoom(ws).length, 0,
    "syncing the slider must not send a zoom back");
  stateMessage(ws, 3);
  assert.equal(value.textContent, "100");
  assert.equal(thumb.style.bottom, "100%");
  stateMessage(ws, 1);
  assert.equal(value.textContent, "0");
  assert.equal(thumb.style.bottom, "0%");
  // A scale below 1 (a page that reports one) clamps to 0.
  stateMessage(ws, 0.5);
  assert.equal(value.textContent, "0");
});

// While the user is dragging the slider, an incoming state message
// must not fight the drag: the slider keeps the dragged value.
test("an incoming state does not fight an ongoing slider drag", () => {
  const { elements, ws } = loadApp();
  const slider = elements["zoom-slider"];
  const value = elements["zoom-value"];
  slider.dispatch("pointerdown", sliderEvent(253)); // drag to 50
  assert.equal(value.textContent, "50");
  stateMessage(ws, 1); // the relay still thinks the scale is 1
  assert.equal(value.textContent, "50",
    "the state must not move the slider mid-drag");
  slider.dispatch("pointerup", sliderEvent(253));
  stateMessage(ws, 1.73); // after the drag, sync resumes
  assert.equal(value.textContent, "50");
});

// Row 67 follow-up: if the slider's pointer capture is lost
// without a pointerup/pointercancel (the browser takes the gesture,
// an interruption, the finger lifts outside the slider),
// zoomDragging must reset — otherwise the state handler ignores
// every broadcast forever and the slider never shows the page's
// true scale (a persistent desync even when the relay is correct).
test("lostpointercapture on the slider resumes state sync", () => {
  const { elements, ws } = loadApp();
  const slider = elements["zoom-slider"];
  const value = elements["zoom-value"];
  slider.dispatch("pointerdown", sliderEvent(253)); // drag to 50
  assert.equal(value.textContent, "50");
  stateMessage(ws, 1); // ignored mid-drag
  assert.equal(value.textContent, "50");
  // Capture lost, no pointerup ever arrives.
  slider.dispatch("lostpointercapture", { pointerId: 1 });
  // Sync must resume: the next state moves the slider.
  stateMessage(ws, 1);
  assert.equal(value.textContent, "0",
    "after lostpointercapture the slider must follow broadcasts again");
  stateMessage(ws, 3);
  assert.equal(value.textContent, "100");
});
