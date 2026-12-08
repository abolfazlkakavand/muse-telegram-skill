// Client-side pinch tests for public/app.js: the 1:1 pinch (row 48 —
// no prediction, no local preview, exact finger positions, faster
// move stream during a pinch), and the reconnect behaviour (row 44):
// input queued while the socket is down, and a gesture that
// survives a drop instead of dying.
// app.js runs in a browser, so this file loads it in a vm context
// with a minimal DOM stub and a controllable clock (Date.now).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");

// The view maps screen px to the 1280x900 viewport the same way
// app.js does (viewPoint): scale is the larger of 1280/720 and
// 900/506, a touch point is lifted 10 screen px first.
const SCALE = Math.max(1280 / 720, 900 / 506);
const LIFT = Math.round(10 * SCALE);

function viewX(clientX) {
  const w = 1280 / SCALE;
  const ox = (720 - w) / 2;
  return Math.round((clientX - ox) * SCALE);
}

function viewY(clientY) {
  const h = 900 / SCALE;
  const oy = (506 - h) / 2;
  return Math.round((clientY - oy) * SCALE) - LIFT;
}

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
    naturalWidth: 0, // no frame loaded yet: viewPoint falls back to 1280x900
    naturalHeight: 0,
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 720, height: 506 };
    },
  };
}

function loadApp(opts = {}) {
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
      // A real socket starts CONNECTING; the test drives the open.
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
  // autoOpen (the default) fires the open at once, like the old
  // harness did; pass { autoOpen: false } to drive the socket by
  // hand for the reconnect tests below.
  if (opts.autoOpen !== false) {
    ws.readyState = 1;
    if (ws.onopen) ws.onopen();
  }
  return { clock, elements, ws, sockets };
}

function touchEvent(pointerId, clientX, clientY) {
  return {
    pointerId, pointerType: "touch", clientX, clientY,
    preventDefault() {},
  };
}

function sentTouches(ws) {
  return ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "touch");
}

// Row 48: there is no local preview any more — a pinch never
// scales the frame (no CSS transform, no EMA). Only Chrome's real
// zoom shows, and the sent points carry the true finger positions.
test("pinch never scales the frame and sends true positions", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  assert.ok(!frame.style.transform,
    `frame must never be CSS-scaled, got ${frame.style.transform}`);
  assert.ok(!frame.style.transformOrigin,
    `frame transformOrigin must never be set, got ${frame.style.transformOrigin}`);
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  assert.ok(!frame.style.transform, "no transform while pinching");
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  assert.ok(!frame.style.transform, "no transform while pinching");
  const moves = sentTouches(ws).filter((m) => m.kind === "touchMove");
  assert.equal(moves.length, 2);
  // The last move carries the exact mapped positions of both
  // fingers — distance 210 screen px, no prediction, no smoothing.
  const byId = new Map(moves[1].points.map((p) => [p.id, p]));
  assert.deepEqual(byId.get(1), { id: 1, x: viewX(110), y: viewY(200) });
  assert.deepEqual(byId.get(2), { id: 2, x: viewX(320), y: viewY(200) });
  view.dispatch("pointerup", touchEvent(2, 320, 200));
  assert.ok(!frame.style.transform, "no transform after the pinch ends");
});

// Row 48: no prediction — the stale finger is sent at exactly its
// last real position. Finger B moved at t+40, finger A moves at
// t+80: B must be sent at viewX(320), not ahead of it.
test("pinch sends exact finger positions, no prediction", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  const moves = sentTouches(ws).filter((m) => m.kind === "touchMove");
  assert.equal(moves.length, 2);
  const last = moves[1];
  const byId = new Map(last.points.map((p) => [p.id, p]));
  const a = byId.get(1);
  const b = byId.get(2);
  assert.ok(Math.abs(a.x - viewX(110)) <= 1,
    `moving finger A sent at ${a.x}, want ~${viewX(110)}`);
  assert.equal(a.y, viewY(200));
  assert.equal(b.x, viewX(320),
    `stale finger B sent at ${b.x}, want exactly ${viewX(320)} (no prediction)`);
  assert.equal(b.y, viewY(200));
});

// Row 48: the move stream does NOT speed up during a pinch. A live
// probe on real Chrome showed the pinch scale accumulates per move
// event — the same 200->300 spread gives scale 1.30 in 1 move but
// 2.89 in 10 moves — so a 60/sec stream would overshoot more, not
// less. The throttle stays 33ms for every move, pinch or not.
test("pinch moves stay at 30/sec, no faster stream during a pinch", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const moveCount = () =>
    sentTouches(ws).filter((m) => m.kind === "touchMove").length;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  view.dispatch("pointermove", touchEvent(2, 320, 200)); // t+0: sent
  clock.now += 20;
  view.dispatch("pointermove", touchEvent(2, 340, 200)); // t+20: dropped (20 < 33)
  clock.now += 20;
  view.dispatch("pointermove", touchEvent(2, 360, 200)); // t+40: sent (40 >= 33)
  assert.equal(moveCount(), 2,
    "pinch moves 20ms apart must be throttled to 30/sec");
  // And the sent moves still carry both fingers' true positions.
  const moves = sentTouches(ws).filter((m) => m.kind === "touchMove");
  const byId = new Map(moves[1].points.map((p) => [p.id, p]));
  assert.deepEqual(byId.get(1), { id: 1, x: viewX(100), y: viewY(200) });
  assert.deepEqual(byId.get(2), { id: 2, x: viewX(360), y: viewY(200) });
});

// One finger is not a pinch: no preview, no prediction, exact points.
test("single finger: no preview and exact points", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 300));
  assert.ok(!frame.style.transform, "the frame must never be CSS-scaled");
  const moves = sentTouches(ws).filter((m) => m.kind === "touchMove");
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0].points, [{ id: 1, x: viewX(100), y: viewY(300) }]);
});

// Row 44: input while the socket is still connecting is queued and
// sent on open, in order — nothing vanishes silently.
test("input while connecting is queued and sent on open", () => {
  const { clock, elements, ws } = loadApp({ autoOpen: false });
  const view = elements.view;
  assert.equal(ws.readyState, 0, "socket should start CONNECTING");
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 300));
  assert.equal(ws.sent.length, 0, "nothing may be sent before the open");
  ws.readyState = 1;
  ws.onopen();
  // The queued start + move go first, in order; then the still-down
  // finger is re-started in Chrome (cancel + fresh start).
  const kinds = sentTouches(ws).map((m) => m.kind);
  assert.deepEqual(kinds,
    ["touchStart", "touchMove", "touchCancel", "touchStart"]);
  // And the gesture is still alive: the next move goes out normally.
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 350));
  const after = sentTouches(ws);
  assert.equal(after[after.length - 1].kind, "touchMove");
  assert.equal(after[after.length - 1].points[0].id, 1);
});

// Row 44: a drop mid-touch must not kill the gesture — on the
// reconnect the finger is re-started, and the next move works.
test("reconnect mid-touch keeps the gesture alive", async () => {
  const { clock, elements, ws, sockets } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 300));
  assert.deepEqual(sentTouches(ws).map((m) => m.kind),
    ["touchStart", "touchMove"]);
  // Drop the socket: close + onclose schedules the retry in 2s.
  ws.close();
  ws.onclose({ code: 1006 });
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(sockets.length, 2, "the retry should open a new socket");
  const next = sockets[1];
  next.readyState = 1;
  next.onopen();
  // The still-down finger is cancelled in Chrome and started again.
  assert.deepEqual(sentTouches(next).map((m) => m.kind),
    ["touchCancel", "touchStart"]);
  // The old socket got nothing after the drop.
  assert.deepEqual(sentTouches(ws).map((m) => m.kind),
    ["touchStart", "touchMove"]);
  // The gesture continues on the new socket: the next move is sent.
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 350));
  const after = sentTouches(next);
  assert.equal(after[after.length - 1].kind, "touchMove");
  assert.equal(after[after.length - 1].points[0].id, 1);
});

// Row 44: a finger lifted during the outage still ends cleanly —
// its end flushes in order and no phantom re-start is sent.
test("lift during the outage flushes the end and does not re-start", () => {
  const { clock, elements, ws } = loadApp({ autoOpen: false });
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 300));
  view.dispatch("pointerup", touchEvent(1, 100, 300));
  assert.equal(ws.sent.length, 0, "nothing may be sent before the open");
  ws.readyState = 1;
  ws.onopen();
  assert.deepEqual(sentTouches(ws).map((m) => m.kind),
    ["touchStart", "touchMove", "touchEnd"]);
});

// Row 46: the frame's natural size drives the mapping, not a
// hardcoded 1280x900. A Notte viewport of 1365x681 gives a 720x359
// frame (letterboxed in the 720x506 box); a tap in the middle of the
// displayed image must land in the middle of the 1280x900 viewport.
test("a 720x359 frame maps the image centre to the viewport centre", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  frame.naturalWidth = 720;
  frame.naturalHeight = 359;
  // The displayed image is 720x359, centred vertically in the
  // 720x506 box: it spans y 73.5..432.5, so its centre is (360, 253).
  view.dispatch("pointerdown", touchEvent(1, 360, 253));
  const starts = sentTouches(ws).filter((m) => m.kind === "touchStart");
  assert.equal(starts.length, 1);
  // Centre of the viewport is (640, 450); the touch lift (10 screen
  // px at the Y scale 900/359) takes 25 off the y.
  assert.deepEqual(starts[0].points, [{ id: 1, x: 640, y: 425 }]);
});

// The same frame, with a precise mouse pointer (no lift): the centre
// maps exactly, and the bottom-right corner of the displayed image
// maps to the bottom-right of the viewport (within rounding).
test("a 720x359 frame maps mouse points without the lift", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  frame.naturalWidth = 720;
  frame.naturalHeight = 359;
  const mouseEvent = (pointerId, clientX, clientY) => ({
    pointerId, pointerType: "mouse", clientX, clientY,
    preventDefault() {},
  });
  view.dispatch("pointerdown", mouseEvent(1, 360, 253));
  const pressed = ws.sent.map((s) => JSON.parse(s))
    .find((m) => m.type === "mouse" && m.kind === "mousePressed");
  assert.ok(pressed, "a mouse press must be sent");
  assert.equal(pressed.x, 640);
  assert.equal(pressed.y, 450);
  view.dispatch("pointerdown", mouseEvent(2, 720, 432));
  const pressed2 = ws.sent.map((s) => JSON.parse(s))
    .filter((m) => m.type === "mouse" && m.kind === "mousePressed");
  assert.equal(pressed2[1].x, 1280);
  assert.ok(Math.abs(pressed2[1].y - 900) <= 1,
    `bottom-right y is ${pressed2[1].y}, want ~900`);
});

// Before the first frame loads the natural size is 0: viewPoint
// falls back to the 1280x900 mapping, exactly as before.
test("with no frame loaded, viewPoint falls back to 1280x900", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  assert.equal(frame.naturalWidth, 0);
  assert.equal(frame.naturalHeight, 0);
  view.dispatch("pointerdown", touchEvent(1, 360, 253));
  const starts = sentTouches(ws).filter((m) => m.kind === "touchStart");
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].points,
    [{ id: 1, x: viewX(360), y: viewY(253) }]);
});
