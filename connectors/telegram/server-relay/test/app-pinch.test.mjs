// Client-side pinch tests for public/app.js: the 1:1 pinch —
// during a pinch NO touchMove is sent to Chrome; the zoom is
// applied LIVE by the relay (a pinchZoom message carrying the
// current finger-distance ratio, throttled to ~30/sec, sets the
// scale directly with Emulation.setPageScaleFactor), so the page
// follows the fingers. There is no CSS preview any more (the
// round-3 <img> scale shrank the page to a small rect in black,
// row 57) and no replay gesture on release (it would zoom twice);
// the release ends the touch carrying the target ratio and the
// relay sets the exact final scale (see server.js
// correctPinchScale). Plus the tap slop, the 2px lift, the
// black-bar guard, phone geometry, and the reconnect behaviour
// (row 44): input queued while the socket is down, and a gesture
// that survives a drop instead of dying.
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
// 900/506, a touch point is lifted 2 screen px first (capped at 8
// page px).
const SCALE = Math.max(1280 / 720, 900 / 506);
const LIFT = Math.min(Math.round(2 * SCALE), 8);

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
    classList: (() => {
      const classes = new Set();
      return {
        add(c) { classes.add(c); },
        remove(...cs) { for (const c of cs) classes.delete(c); },
        contains(c) { return classes.has(c); },
      };
    })(),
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

function sentPinchZooms(ws) {
  return ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "pinchZoom");
}

function pinchZoomRatios(ws) {
  return sentPinchZooms(ws).map((m) => m.ratio);
}

// A phone's frame: the view is width x height, the frame is the
// 720x506 screenshot (natural size), so the displayed image is
// letterboxed. Returns the content box (screen px) the same way
// app.js computes it.
function setPhoneGeometry(elements, width, height) {
  // Row 82: layout/mapping derive from the VIEW rect (top-anchored),
  // so the stub sets the view and the frame to the same phone size.
  elements.view.getBoundingClientRect =
    () => ({ left: 0, top: 0, width, height });
  elements.frame.getBoundingClientRect =
    () => ({ left: 0, top: 0, width, height });
  elements.frame.naturalWidth = 720;
  elements.frame.naturalHeight = 506;
}

function phoneBox(width, height) {
  const s = Math.min(width / 720, height / 506);
  const w = 720 * s, h = 506 * s;
  return {
    // Top-anchored (row 82): oy is the view top, never centred.
    ox: (width - w) / 2, oy: 0,
    scaleX: 1280 / (720 * s), scaleY: 900 / (506 * s),
  };
}

// Live pinch zoom (round 4 stage 2, rows 57-58): during a pinch
// the page follows the fingers via setPageScaleFactor — the client
// sends the current finger-distance ratio (a pinchZoom message,
// throttled to ~30/sec) and NO touchMove goes to Chrome at all.
// There is no CSS preview any more: the live page zoom IS the
// feedback, and no transform is ever applied to the <img> (the
// wrapper is never transformed either). The clip wrapper itself is
// never transformed (it IS the window — it must stay fixed).
test("pinch zooms live and applies no CSS transform", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  assert.ok(!frame.style.transform,
    `no transform before the first move, got ${frame.style.transform}`);
  assert.ok(!clip.style.transform, "the wrapper is never transformed");
  assert.deepEqual(pinchZoomRatios(ws), [],
    "no live zoom before the first move");
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  // Fingers 220 apart from a 200 start: the live zoom ratio is 1.1.
  assert.ok(!frame.style.transform, "no transform during a pinch");
  assert.ok(!clip.style.transform, "the wrapper stays unscaled");
  assert.deepEqual(pinchZoomRatios(ws), [1.1],
    `live zoom ratios are ${pinchZoomRatios(ws)}, want [1.1]`);
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  // Fingers 210 apart now: the live zoom follows to ratio 1.05.
  assert.ok(!frame.style.transform, "still no transform");
  assert.deepEqual(pinchZoomRatios(ws), [1.1, 1.05],
    `live zoom ratios are ${pinchZoomRatios(ws)}, want [1.1, 1.05]`);
  // And no touchMove reached the relay during the whole pinch.
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0,
    "no touchMove may be sent during a pinch");
});

// No prediction — the live zoom carries the stale finger at exactly
// its last real position. Finger B moved at t+40, finger A moves
// at t+80: after B's move the ratio must be the 220 distance
// (B at 320, A still at 100), not ahead of it.
test("live pinch zoom carries exact finger positions, no prediction", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  assert.deepEqual(pinchZoomRatios(ws), [1.1],
    "after B moves to 320 the distance is 220 (A still at 100)");
  assert.ok(!frame.style.transform, "no transform during a pinch");
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  assert.deepEqual(pinchZoomRatios(ws), [1.1, 1.05]);
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
});

// On release there is no replay gesture (it would zoom twice —
// the live zoom already applied the scale): the live touch ends
// carrying the target ratio so the relay can set the exact final
// scale, then the finger still down is re-started.
test("pinch release ends the touch with the ratio, no replay move, then re-starts the finger", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  assert.deepEqual(pinchZoomRatios(ws), [1.1, 1.05],
    "the live zoom ran during the pinch");
  view.dispatch("pointerup", touchEvent(2, 320, 200));
  assert.ok(!frame.style.transform, "no transform at any point");
  assert.ok(!clip.style.transform, "the wrapper was never transformed");
  const all = sentTouches(ws);
  // Two starts (one per finger down), then the release: one end
  // carrying the ratio, then the re-start. No replay gesture.
  assert.deepEqual(all.map((m) => m.kind), [
    "touchStart", "touchStart", "touchEnd", "touchStart",
  ]);
  // The release end carries the target ratio and no points.
  assert.deepEqual(all[2].points, []);
  assert.ok(Math.abs(all[2].pinchRatio - 1.05) < 1e-9,
    `pinchRatio is ${all[2].pinchRatio}, want 1.05`);
  // No touchMove at all — not during the pinch, not on release.
  assert.equal(all.filter((m) => m.kind === "touchMove").length, 0);
  // The finger still down is re-started at its true position.
  assert.deepEqual(all[3].points,
    [{ id: 1, x: viewX(110), y: viewY(200) }]);
});

// A pinch that barely moved is not a zoom: the touch just ends and
// the remaining finger is re-started, with no release move.
test("a pinch that barely moved sends no release move", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 302, 200)); // ratio 1.01
  view.dispatch("pointerup", touchEvent(2, 302, 200));
  const all = sentTouches(ws);
  assert.deepEqual(all.map((m) => m.kind), [
    "touchStart", "touchStart", "touchEnd", "touchStart",
  ]);
  assert.deepEqual(all[2].points, []);
  assert.equal(all[2].pinchRatio, undefined);
});

// After the release, the finger still down scrolls: its move goes
// out (the pinch-lift half of the CDP contract — the remaining
// finger was re-started, so Chrome has a live touch for it). There
// is no release move any more, so the scroll is the only touchMove.
test("after a pinch lift the remaining finger still scrolls", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  view.dispatch("pointerup", touchEvent(2, 320, 200));
  // Finger 1 drags down 150 screen px.
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 350));
  const moves = sentTouches(ws).filter((m) => m.kind === "touchMove");
  // No release move any more — the only move is the scroll.
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0].points,
    [{ id: 1, x: viewX(110), y: viewY(350) }]);
});

// The move throttle no longer decides what is stored: two fast
// pointermoves (the second under 33ms) must leave the latest
// position stored — the live zoom (which reads the stored
// positions, throttled to ~30/sec) proves it: the t+20 move sends
// nothing, but the next live update uses its position.
test("a throttled move still stores the latest position", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  view.dispatch("pointermove", touchEvent(2, 320, 200)); // t+0
  assert.deepEqual(pinchZoomRatios(ws), [1.1],
    "the first move sends the live zoom at once");
  assert.ok(!frame.style.transform, "no transform during a pinch");
  clock.now += 20;
  view.dispatch("pointermove", touchEvent(2, 340, 200)); // t+20: throttled for sending
  assert.deepEqual(pinchZoomRatios(ws), [1.1],
    "the t+20 move sends nothing (throttled)");
  // The next live update must use the t+20 stored position (340),
  // not the t+0 one (320): finger 1 moves to 110, so the distance
  // is 340-110 = 230 and the ratio is 1.15 — it would be 1.05
  // from the stale 320 position.
  clock.now += 20;
  view.dispatch("pointermove", touchEvent(1, 110, 200)); // t+40
  assert.deepEqual(pinchZoomRatios(ws), [1.1, 1.15],
    `live zoom ratios are ${pinchZoomRatios(ws)}, want [1.1, 1.15]`);
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
  // And a single finger's moves are still throttled to 30/sec.
  const { clock: c2, elements: e2, ws: w2 } = loadApp();
  const v2 = e2.view;
  v2.dispatch("pointerdown", touchEvent(1, 100, 200));
  v2.dispatch("pointermove", touchEvent(1, 100, 300)); // t+0: sent
  c2.now += 20;
  v2.dispatch("pointermove", touchEvent(1, 100, 320)); // t+20: dropped
  c2.now += 20;
  v2.dispatch("pointermove", touchEvent(1, 100, 340)); // t+40: sent
  assert.equal(
    sentTouches(w2).filter((m) => m.kind === "touchMove").length, 2,
    "single-finger moves 20ms apart must be throttled to 30/sec");
});

// One finger is not a pinch: no preview, no prediction, exact points.
test("single finger: no preview and exact points", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 100, 300));
  assert.ok(!frame.style.transform, "no preview for a single finger");
  assert.ok(!clip.style.transform, "no preview for a single finger");
  const moves = sentTouches(ws).filter((m) => m.kind === "touchMove");
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0].points, [{ id: 1, x: viewX(100), y: viewY(300) }]);
});

// Tap slop: a finger that trembles 3 CSS px on the glass is still a
// tap — its touchStart and touchEnd go at ONE point and no
// touchMove is sent at all.
test("a tap with 3px tremor sends start and end at one point, no move", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 200, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 202, 201)); // ~2.2px: tremor
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 203, 202)); // ~3.6px: tremor
  view.dispatch("pointerup", touchEvent(1, 203, 202));
  const all = sentTouches(ws);
  assert.deepEqual(all.map((m) => m.kind), ["touchStart", "touchEnd"]);
  assert.deepEqual(all[0].points,
    [{ id: 1, x: viewX(200), y: viewY(200) }]);
  assert.deepEqual(all[1].points, []);
});

// touchEnd/touchCancel carry no points (CDP contract). A single
// tap ends with an empty touchEnd; losing one finger's capture
// cancels with an empty touchCancel and re-starts the finger
// still down, so its next move is not dropped as "no touch".
test("touchEnd and touchCancel carry no points", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerup", touchEvent(1, 100, 200));
  let all = sentTouches(ws);
  assert.deepEqual(all.map((m) => m.kind), ["touchStart", "touchEnd"]);
  assert.deepEqual(all[1].points, []);
  // Two fingers down, one loses capture.
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  view.dispatch("lostpointercapture", touchEvent(1, 100, 200));
  all = sentTouches(ws);
  const tail = all.slice(-2);
  assert.deepEqual(tail.map((m) => m.kind), ["touchCancel", "touchStart"]);
  assert.deepEqual(tail[0].points, []);
  assert.deepEqual(tail[1].points,
    [{ id: 2, x: viewX(300), y: viewY(200) }]);
});

// Phone geometry, keyboard closed (411x221): a tap at the centre
// of a 56px box must land inside the box. With the old 10px lift
// it landed 41 page px above the aim — outside the box.
test("phone 411x221: a tap at the centre of a 56px box lands inside it", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  setPhoneGeometry(elements, 411, 221);
  // The box is 56 viewport px tall, centred on (640, 450):
  // y 422..478. Its centre is screen (205.5, 112.5).
  view.dispatch("pointerdown", touchEvent(1, 206, 113));
  const starts = sentTouches(ws).filter((m) => m.kind === "touchStart");
  assert.equal(starts.length, 1);
  const p = starts[0].points[0];
  assert.ok(p.y >= 422 && p.y <= 478,
    `tap y is ${p.y}, want inside 422..478`);
  assert.ok(Math.abs(p.x - 640) <= 5, `tap x is ${p.x}, want ~640`);
});

// Phone geometry, keyboard open (315x221): the same tap lands
// inside the box.
test("phone 315x221: a tap at the centre of a 56px box lands inside it", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  setPhoneGeometry(elements, 315, 221);
  view.dispatch("pointerdown", touchEvent(1, 157, 113));
  const starts = sentTouches(ws).filter((m) => m.kind === "touchStart");
  assert.equal(starts.length, 1);
  const p = starts[0].points[0];
  assert.ok(p.y >= 422 && p.y <= 478,
    `tap y is ${p.y}, want inside 422..478`);
  assert.ok(Math.abs(p.x - 640) <= 5, `tap x is ${p.x}, want ~640`);
});

// A touch on the black letterbox bars (outside the displayed image)
// is ignored, not clamped to the nearest edge: with the keyboard
// open the 411x221 view has ~48 CSS px of bar on each side.
test("a touch on the black bars is ignored", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  setPhoneGeometry(elements, 411, 221);
  view.dispatch("pointerdown", touchEvent(1, 10, 110)); // left bar
  view.dispatch("pointerdown", touchEvent(2, 400, 110)); // right bar
  assert.equal(sentTouches(ws).length, 0,
    "touches on the bars must send nothing");
  view.dispatch("pointerdown", touchEvent(3, 200, 110)); // inside
  const starts = sentTouches(ws).filter((m) => m.kind === "touchStart");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].points[0].id, 3);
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
  // The cancel carries no points (CDP contract).
  assert.deepEqual(
    sentTouches(ws).find((m) => m.kind === "touchCancel").points, []);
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
  assert.deepEqual(
    sentTouches(next).find((m) => m.kind === "touchCancel").points, []);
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
  assert.deepEqual(
    sentTouches(ws).find((m) => m.kind === "touchEnd").points, []);
});

// Row 80: a frame from a 1365x681 viewport (override refused)
// maps through the MEASURED viewport the relay reports in state —
// the image centre lands on (682, 340), the real centre, not on
// (640, 450) with y scaled by 900/681 (the owner's bad Notte
// touch). The box is top-anchored in the 720x506 view: the
// 720x359 image spans y 0..359, centre (360, 179.5).
test("a 720x359 frame maps the image centre to the measured viewport centre", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  frame.naturalWidth = 720;
  frame.naturalHeight = 359;
  ws.onmessage({ data: JSON.stringify({
    type: "state", control: "user", pageScale: 1,
    viewportWidth: 1365, viewportHeight: 681,
  }) });
  view.dispatch("pointerdown", touchEvent(1, 360, 180));
  const starts = sentTouches(ws).filter((m) => m.kind === "touchStart");
  assert.equal(starts.length, 1);
  // Centre of the real viewport is (682, 340); the touch lift
  // (2 screen px at the Y scale 681/359, capped at 8) takes 4 off.
  assert.deepEqual(starts[0].points, [{ id: 1, x: 683, y: 337 }]);
});

// The same frame, with a precise mouse pointer (no lift): the
// centre maps exactly, and the bottom-right corner of the
// displayed image maps to the bottom-right of the measured
// viewport (within rounding).
test("a 720x359 frame maps mouse points without the lift", () => {
  const { elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  frame.naturalWidth = 720;
  frame.naturalHeight = 359;
  ws.onmessage({ data: JSON.stringify({
    type: "state", control: "user", pageScale: 1,
    viewportWidth: 1365, viewportHeight: 681,
  }) });
  const mouseEvent = (pointerId, clientX, clientY) => ({
    pointerId, pointerType: "mouse", clientX, clientY,
    preventDefault() {},
  });
  view.dispatch("pointerdown", mouseEvent(1, 360, 180));
  const pressed = ws.sent.map((s) => JSON.parse(s))
    .find((m) => m.type === "mouse" && m.kind === "mousePressed");
  assert.ok(pressed, "a mouse press must be sent");
  assert.equal(pressed.x, 683);
  assert.ok(Math.abs(pressed.y - 341) <= 1,
    `centre y is ${pressed.y}, want ~341`);
  view.dispatch("pointerdown", mouseEvent(2, 720, 359));
  const pressed2 = ws.sent.map((s) => JSON.parse(s))
    .filter((m) => m.type === "mouse" && m.kind === "mousePressed");
  assert.equal(pressed2[1].x, 1365);
  assert.ok(Math.abs(pressed2[1].y - 681) <= 1,
    `bottom-right y is ${pressed2[1].y}, want ~681`);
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

// Live pinch zoom on phone geometry (411x221, frame 720x506):
// with the CSS preview gone there is no transform to feed back
// into the mapping at all — the wrapper geometry stays exactly
// where the pinch started, no transform is ever applied, the live
// zoom ratios track the fingers, and the release ends the touch
// with the right ratio (no release move). The touch points map
// through the true box throughout.
test("live pinch zoom: wrapper box stays fixed, no transform, ratios track (phone 411x221)", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  setPhoneGeometry(elements, 411, 221);
  frame.naturalWidth = 720;
  frame.naturalHeight = 506;
  const VIEW_W = 411, VIEW_H = 221;
  const box = phoneBox(VIEW_W, VIEW_H);
  const boxW = 720 * Math.min(VIEW_W / 720, VIEW_H / 506);
  const boxH = 506 * Math.min(VIEW_W / 720, VIEW_H / 506);
  const lift = Math.min(Math.round(2 * box.scaleY), 8);
  const phoneX = (cx) => Math.round((cx - box.ox) * box.scaleX);
  const phoneY = (cy) => Math.round((cy - box.oy) * box.scaleY) - lift;
  // Fingers 200 apart about the midpoint (200, 110).
  view.dispatch("pointerdown", touchEvent(1, 100, 110));
  view.dispatch("pointerdown", touchEvent(2, 300, 110));
  const startGeom = {
    left: clip.style.left, top: clip.style.top,
    width: clip.style.width, height: clip.style.height,
  };
  // The wrapper is laid out exactly over the displayed image.
  assert.ok(Math.abs(parseFloat(startGeom.left) - box.ox) < 1,
    `clip left is ${startGeom.left}, want ~${box.ox}px`);
  assert.ok(Math.abs(parseFloat(startGeom.width) - boxW) < 1,
    `clip width is ${startGeom.width}, want ~${boxW}px`);
  assert.ok(Math.abs(parseFloat(startGeom.height) - boxH) < 1,
    `clip height is ${startGeom.height}, want ~${boxH}px`);
  // Symmetric spread, midpoint fixed at (200, 110): 220, 240, 280.
  // Each finger moves on its own clock step, so each move sends a
  // live zoom with the ratio from the positions so far.
  const steps = [
    [[90, 110], [310, 110]],
    [[80, 110], [320, 110]],
    [[60, 110], [340, 110]],
  ];
  for (const [[x1, y1], [x2, y2]] of steps) {
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(1, x1, y1));
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(2, x2, y2));
    // No transform is ever applied, and the wrapper never moves.
    assert.ok(!frame.style.transform,
      `a transform appeared mid-pinch: ${frame.style.transform}`);
    assert.ok(!frame.style.transformOrigin,
      "no transform origin may be set mid-pinch");
    assert.ok(!clip.style.transform,
      "the wrapper must never be transformed mid-pinch");
    assert.equal(clip.style.left, startGeom.left,
      `clip left drifted to ${clip.style.left}`);
    assert.equal(clip.style.top, startGeom.top,
      `clip top drifted to ${clip.style.top}`);
    assert.equal(clip.style.width, startGeom.width,
      `clip width drifted to ${clip.style.width}`);
    assert.equal(clip.style.height, startGeom.height,
      `clip height drifted to ${clip.style.height}`);
  }
  // The live zoom tracked the fingers step by step: after each
  // single-finger move the ratio is the distance so far.
  assert.deepEqual(pinchZoomRatios(ws), [1.05, 1.1, 1.15, 1.2, 1.3, 1.4],
    `live zoom ratios are ${pinchZoomRatios(ws)}`);
  // No touchMove reached the relay during the whole pinch.
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
  // Release: no transform, the wrapper is exactly where the pinch
  // started, and the touch ends with the right ratio — no move.
  view.dispatch("pointerup", touchEvent(2, 340, 110));
  assert.ok(!frame.style.transform, "no transform at any point");
  assert.ok(!frame.style.transformOrigin, "no origin at any point");
  assert.ok(!clip.style.transform, "the wrapper was never transformed");
  assert.equal(clip.style.left, startGeom.left);
  assert.equal(clip.style.top, startGeom.top);
  assert.equal(clip.style.width, startGeom.width);
  assert.equal(clip.style.height, startGeom.height);
  const all = sentTouches(ws);
  assert.deepEqual(all.map((m) => m.kind), [
    "touchStart", "touchStart", "touchEnd", "touchStart",
  ]);
  // User ratio 280/200 = 1.4 on the release end.
  assert.deepEqual(all[2].points, []);
  assert.ok(Math.abs(all[2].pinchRatio - 1.4) < 1e-9,
    `pinchRatio is ${all[2].pinchRatio}, want 1.4`);
  // The finger still down is re-started at its true position,
  // mapped through the true box.
  assert.deepEqual(all[3].points,
    [{ id: 1, x: phoneX(60), y: phoneY(110) }]);
});

// Round 4 stage 2: the browser window stays FIXED during a zoom.
// There is no preview transform any more (the round-3 <img> scale
// shrank the page to a small rect in black on a zoom-out, video
// 2026-12-09 ~0:49-0:51) — the live page zoom is the feedback.
// With several moves in BOTH directions on the real-phone geometry
// (411x221, frame 720x506) the wrapper's box must not change at
// all (neither size nor position), no transform may ever be set,
// and the live zoom ratios must track the fingers in both
// directions. The old code failed this on a zoom-out.
test("pinch both directions: the wrapper box never changes, no transform, live ratios track (phone 411x221)", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  setPhoneGeometry(elements, 411, 221);
  frame.naturalWidth = 720;
  frame.naturalHeight = 506;
  const box = phoneBox(411, 221);
  // Fingers 200 apart about the midpoint (200, 110).
  view.dispatch("pointerdown", touchEvent(1, 100, 110));
  view.dispatch("pointerdown", touchEvent(2, 300, 110));
  const startGeom = {
    left: clip.style.left, top: clip.style.top,
    width: clip.style.width, height: clip.style.height,
  };
  // The wrapper is laid out exactly over the displayed image.
  assert.ok(Math.abs(parseFloat(startGeom.left) - box.ox) < 1,
    `clip left is ${startGeom.left}, want ~${box.ox}px`);
  assert.ok(Math.abs(parseFloat(startGeom.width) - 720 * Math.min(411 / 720, 221 / 506)) < 1,
    `clip width is ${startGeom.width}`);
  const checkFixed = (what) => {
    assert.equal(clip.style.left, startGeom.left,
      `clip left changed (${what}): ${clip.style.left}`);
    assert.equal(clip.style.top, startGeom.top,
      `clip top changed (${what}): ${clip.style.top}`);
    assert.equal(clip.style.width, startGeom.width,
      `clip width changed (${what}): ${clip.style.width}`);
    assert.equal(clip.style.height, startGeom.height,
      `clip height changed (${what}): ${clip.style.height}`);
    assert.ok(!clip.style.transform,
      `the wrapper must never be transformed (${what})`);
    assert.ok(!clip.style.transformOrigin,
      `the wrapper must never get a transform origin (${what})`);
    assert.ok(!frame.style.transform,
      `the img must never be transformed (${what})`);
    assert.ok(!frame.style.transformOrigin,
      `the img must never get a transform origin (${what})`);
  };
  // Each finger moves on its own clock step, so each move sends a
  // live zoom with the ratio from the positions so far.
  const moveBoth = (x1, y1, x2, y2) => {
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(1, x1, y1));
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(2, x2, y2));
  };
  // Zoom IN: spread 200 -> 220 -> 260 -> 300.
  moveBoth(90, 110, 310, 110);
  checkFixed("zoom-in to 1.1");
  moveBoth(70, 110, 330, 110);
  checkFixed("zoom-in to 1.3");
  moveBoth(50, 110, 350, 110);
  checkFixed("zoom-in to 1.5");
  // Zoom OUT: pinch back 300 -> 220 -> 140 -> 100.
  moveBoth(90, 110, 310, 110);
  checkFixed("zoom-out to 1.1");
  moveBoth(130, 110, 270, 110);
  checkFixed("zoom-out to 0.7");
  moveBoth(150, 110, 250, 110);
  checkFixed("zoom-out to 0.5");
  // The live zoom tracked the fingers in both directions: the
  // ratio after each single-finger move is the distance so far.
  assert.deepEqual(pinchZoomRatios(ws),
    [1.05, 1.1, 1.2, 1.3, 1.4, 1.5, 1.3, 1.1, 0.9, 0.7, 0.6, 0.5],
    `live zoom ratios are ${pinchZoomRatios(ws)}`);
  // No touchMove reached the relay during the whole pinch.
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
  // Release: no transform, the wrapper is exactly where the pinch
  // started, and the touch ends with the final ratio — no move.
  view.dispatch("pointerup", touchEvent(2, 250, 110));
  checkFixed("after release");
  const all = sentTouches(ws);
  assert.deepEqual(all.map((m) => m.kind), [
    "touchStart", "touchStart", "touchEnd", "touchStart",
  ]);
  assert.deepEqual(all[2].points, []);
  assert.ok(Math.abs(all[2].pinchRatio - 0.5) < 1e-9,
    `pinchRatio is ${all[2].pinchRatio}, want 0.5`);
});

// Round 3, item 3a: a finger whose up was lost stays in the map and
// would turn the next scroll into a two-finger pinch. A new touch
// purges pointers idle >10s: the stale finger is cancelled in
// Chrome (an empty touchCancel, which frees the stuck point —
// proven on real Chrome, 2026-12-09) and the new finger starts
// cleanly, so the next scroll is a single-finger scroll, not a pinch.
test("a stale finger is purged on the next touch (10s idle)", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  // Finger 1's up is lost (no pointerup, no cancel): it lingers.
  clock.now += 11000; // past the 10s stale window
  view.dispatch("pointerdown", touchEvent(2, 100, 300));
  const all = sentTouches(ws);
  // The stale finger is cancelled first, then the new finger
  // starts — the next scroll is a single-finger scroll, not a pinch.
  assert.deepEqual(all.map((m) => m.kind),
    ["touchStart", "touchCancel", "touchStart"]);
  assert.deepEqual(all[1].points, [],
    "the purge cancel carries no points (CDP contract)");
  assert.deepEqual(all[2].points,
    [{ id: 2, x: viewX(100), y: viewY(300) }]);
  // And a finger idle for only 5s is NOT purged (still a live touch).
  const { clock: c2, elements: e2, ws: w2 } = loadApp();
  const v2 = e2.view;
  v2.dispatch("pointerdown", touchEvent(1, 100, 200));
  c2.now += 5000;
  v2.dispatch("pointerdown", touchEvent(2, 100, 300));
  assert.deepEqual(sentTouches(w2).map((m) => m.kind),
    ["touchStart", "touchStart"],
    "a 5s-old finger is still live and must not be cancelled");
});

// Round 3, item 3a: on a RECONNECT the client sends one empty
// touchCancel first, even with no finger down in its map — a
// touchEnd lost in the drop leaves a finger down in Chrome while
// the map is empty, and this cancel frees it (proven on real
// Chrome). If no touch is down Chrome answers an error, which the
// relay drops. On the FIRST open there is nothing to clear, so
// nothing is sent.
test("a reconnect sends an empty touchCancel even with no finger down", async () => {
  const { elements, ws, sockets } = loadApp();
  const view = elements.view;
  // The first open sends nothing: no touch ever reached Chrome.
  assert.deepEqual(sentTouches(ws), [],
    "the first open must not send a cancel");
  // Drop and reconnect: the new socket clears Chrome's state.
  ws.close();
  ws.onclose({ code: 1006 });
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(sockets.length, 2, "the retry should open a new socket");
  const next = sockets[1];
  next.readyState = 1;
  next.onopen();
  assert.deepEqual(sentTouches(next).map((m) => m.kind), ["touchCancel"]);
  assert.deepEqual(sentTouches(next)[0].points, [],
    "the reconnect cancel carries no points (CDP contract)");
  // The view still works after the cancel: a tap goes out normally.
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerup", touchEvent(1, 100, 200));
  assert.deepEqual(sentTouches(next).slice(1).map((m) => m.kind),
    ["touchStart", "touchEnd"]);
});

// Stage 3 (rows 59-61) client tests.

// (row 60) The live pinchZoom carries the fingers' midpoint in
// frame coords, so the relay can keep that page point fixed.
// Fingers (90,253) and (270,253) on a 720x506 phone: the midpoint
// (180,253) on screen is (320,450) in frame coords at the start;
// moving finger 2 to (360,253) makes the distance 270 (ratio 1.5)
// and the midpoint (225,253) -> (400,450).
test("pinchZoom carries the fingers' midpoint in frame coords", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  setPhoneGeometry(elements, 720, 506);
  view.dispatch("pointerdown", touchEvent(1, 90, 253));
  view.dispatch("pointerdown", touchEvent(2, 270, 253));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 360, 253));
  const zooms = sentPinchZooms(ws);
  assert.equal(zooms.length, 1, `one pinchZoom, got ${zooms.length}`);
  assert.ok(Math.abs(zooms[0].ratio - 1.5) < 0.001,
    `ratio ${zooms[0].ratio}, want 1.5`);
  assert.equal(zooms[0].midX, 400, `midX ${zooms[0].midX}, want 400`);
  assert.equal(zooms[0].midY, 450, `midY ${zooms[0].midY}, want 450`);
});

function sliderEvent(clientX, clientY) {
  return { pointerId: 1, clientX, clientY,
    preventDefault() {}, stopPropagation() {} };
}

function sentZooms(ws) {
  return ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "zoom");
}

// (row 61) On a portrait phone the slider sits BELOW the frame,
// in the black letterbox — never on the page. And the HTML puts
// it outside the frame-clip (a sibling), not inside it.
test("the slider sits below the frame in portrait, not on it", () => {
  const { elements } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const slider = elements["zoom-slider"];
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 382, height: 854 });
  setPhoneGeometry(elements, 382, 854);
  frame.dispatch("load", {});
  // The frame (720x506 image in a 382x854 view) is 382 wide and
  // ~268 tall, TOP-anchored (row 82, so the keyboard cannot cover
  // it): its bottom is ~268, the view is 854.
  const s = Math.min(382 / 720, 854 / 506);
  const frameBottom = 506 * s;
  assert.equal(slider.style.display, "flex",
    "the slider must be visible on a portrait phone");
  assert.ok(slider.classList.contains("zoom-horizontal"),
    "the slider must be horizontal below the frame");
  const top = parseFloat(slider.style.top);
  const left = parseFloat(slider.style.left);
  const width = parseFloat(slider.style.width);
  const height = parseFloat(slider.style.height);
  assert.ok(top >= frameBottom - 0.01 && top <= frameBottom + 10,
    `slider top ${top} must sit just below the frame bottom ${frameBottom}`);
  assert.ok(left >= -0.01 && left + width <= 382 + 0.01,
    `slider must fit the view width, got left ${left} width ${width}`);
  assert.ok(top + height <= 854 + 0.01,
    `slider bottom ${top + height} must fit the view height 854`);
  // And the HTML: the frame-clip contains only the img — the
  // slider is a sibling of the clip, not a child of it.
  const html = fs.readFileSync(
    path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(html.includes('<div id="frame-clip"><img id="frame" alt=""></div>'),
    "frame-clip must contain only the img; the slider must be a sibling");
});

// (row 61) On a landscape phone the bars are left/right, so the
// slider goes vertical to the frame's right — still outside it.
test("the slider sits to the frame's right in landscape", () => {
  const { elements } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const slider = elements["zoom-slider"];
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 854, height: 382 });
  setPhoneGeometry(elements, 854, 382);
  frame.dispatch("load", {});
  const s = Math.min(854 / 720, 382 / 506);
  const frameRight = (854 - 720 * s) / 2 + 720 * s;
  assert.equal(slider.style.display, "flex",
    "the slider must be visible on a landscape phone");
  assert.ok(slider.classList.contains("zoom-vertical"),
    "the slider must be vertical to the frame's right");
  const left = parseFloat(slider.style.left);
  const width = parseFloat(slider.style.width);
  assert.ok(left >= frameRight - 0.01 && left <= frameRight + 10,
    `slider left ${left} must sit just right of the frame right ${frameRight}`);
  assert.equal(width, 30, `vertical slider width must be 30, got ${width}`);
});

// (row 59) A slider drag updates the thumb on every move (smooth
// local UI) but sends to the relay at most ~30/sec — the old code
// sent every pointermove. The value comes from the pointer's X
// on a horizontal slider.
test("slider drag sends at most ~30/sec but updates the thumb every move", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const slider = elements["zoom-slider"];
  const track = elements["zoom-track"];
  const thumb = elements["zoom-thumb"];
  const value = elements["zoom-value"];
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 382, height: 854 });
  setPhoneGeometry(elements, 382, 854);
  frame.dispatch("load", {});
  assert.ok(slider.classList.contains("zoom-horizontal"),
    "the slider must be horizontal for this drag");
  // The track, as laid out: a horizontal bar.
  track.getBoundingClientRect = () => ({ left: 40, top: 600, width: 300, height: 4 });
  slider.dispatch("pointerdown", sliderEvent(40, 600));
  assert.deepEqual(sentZooms(ws).map((m) => m.value), [0],
    "pointerdown at the left edge must send zoom 0");
  // Three rapid moves at the same clock time: the thumb follows
  // every one, but nothing more is sent (throttled).
  slider.dispatch("pointermove", sliderEvent(100, 600));
  slider.dispatch("pointermove", sliderEvent(190, 600));
  slider.dispatch("pointermove", sliderEvent(280, 600));
  assert.equal(sentZooms(ws).length, 1,
    "rapid moves must not send (throttled to ~30/sec)");
  assert.equal(thumb.style.left, "80%",
    `thumb must follow the latest move, got ${thumb.style.left}`);
  assert.equal(value.textContent, "80",
    `value must follow the latest move, got ${value.textContent}`);
  // After 40ms the next move sends, and pointerup always sends
  // the final value.
  clock.now += 40;
  slider.dispatch("pointermove", sliderEvent(340, 600));
  slider.dispatch("pointerup", sliderEvent(340, 600));
  assert.deepEqual(sentZooms(ws).map((m) => m.value), [0, 100, 100],
    `sent zooms are ${JSON.stringify(sentZooms(ws).map((m) => m.value))}, want [0, 100, 100]`);
});

// (row 61) On a vertical slider the value comes from the
// pointer's height: 0 at the bottom, 100 at the top.
test("vertical slider value comes from the pointer height", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const slider = elements["zoom-slider"];
  const track = elements["zoom-track"];
  const thumb = elements["zoom-thumb"];
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 854, height: 382 });
  setPhoneGeometry(elements, 854, 382);
  frame.dispatch("load", {});
  assert.ok(slider.classList.contains("zoom-vertical"),
    "the slider must be vertical for this drag");
  track.getBoundingClientRect = () => ({ left: 700, top: 100, width: 4, height: 300 });
  slider.dispatch("pointerdown", sliderEvent(700, 400));
  assert.deepEqual(sentZooms(ws).map((m) => m.value), [0],
    "pointerdown at the bottom must send zoom 0");
  clock.now += 40;
  slider.dispatch("pointermove", sliderEvent(700, 250));
  assert.deepEqual(sentZooms(ws).map((m) => m.value), [0, 50],
    "a move to the middle must send zoom 50");
  assert.equal(thumb.style.bottom, "50%",
    `thumb must sit at 50%, got ${thumb.style.bottom}`);
});
