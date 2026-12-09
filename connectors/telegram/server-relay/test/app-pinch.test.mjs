// Client-side pinch tests for public/app.js: the 1:1 pinch —
// during a pinch NO touchMove is sent to Chrome; the zoom is shown
// by an exact local preview (a CSS transform on the <img> inside the
// fixed clip wrapper, clipped to the displayed image so the black
// bars never scale and the window itself never moves)
// and applied in ONE corrected move on release, with the relay
// correcting any residual (see server.js correctPinchScale). Plus
// the tap slop, the 2px lift, the black-bar guard, phone geometry,
// and the reconnect behaviour (row 44): input queued while the
// socket is down, and a gesture that survives a drop instead of
// dying.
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
// page px). The pinch curve is f(r) = 0.8696 * r (live-measured on
// real Chrome 158, 2026-12-08), so a release move for a user ratio
// R is sent at R / 0.8696.
const SCALE = Math.max(1280 / 720, 900 / 506);
const LIFT = Math.min(Math.round(2 * SCALE), 8);
const PINCH_K = 0.8696;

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

// A phone's frame: the view is width x height, the frame is the
// 720x506 screenshot (natural size), so the displayed image is
// letterboxed. Returns the content box (screen px) the same way
// app.js computes it.
function setPhoneGeometry(frame, width, height) {
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
  frame.naturalWidth = 720;
  frame.naturalHeight = 506;
}

function phoneBox(width, height) {
  const s = Math.min(width / 720, height / 506);
  const w = 720 * s, h = 506 * s;
  return {
    ox: (width - w) / 2, oy: (height - h) / 2,
    scaleX: 1280 / (720 * s), scaleY: 900 / (506 * s),
  };
}

// Parse a "12.3px 45px" transform-origin into [12.3, 45].
function parseOrigin(str) {
  return str.split(" ").map((v) => parseFloat(v));
}

// The pinch preview is exact: during a pinch the clip wrapper gets
// a CSS transform (scale = the true finger-distance ratio, origin
// = the true midpoint) and NO touchMove is sent to Chrome at all —
// the zoom is applied in one corrected move on release. The clip
// wrapper itself is never transformed (it IS the window — it must
// stay fixed); only the <img> inside it scales, clipped by the
// wrapper's overflow:hidden.
test("pinch shows an exact preview and sends no move until release", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  assert.ok(!frame.style.transform,
    `no preview before the first move, got ${frame.style.transform}`);
  assert.ok(!clip.style.transform, "the wrapper is never transformed");
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  // Fingers 220 apart from a 200 start: the preview is scale 1.1
  // about the midpoint (210, 200).
  assert.equal(frame.style.transform, "scale(1.1)");
  const o1 = parseOrigin(frame.style.transformOrigin);
  assert.ok(Math.abs(o1[0] - 209.82) < 0.5, `origin x is ${o1[0]}`);
  assert.ok(Math.abs(o1[1] - 200) < 0.5, `origin y is ${o1[1]}`);
  assert.ok(!clip.style.transform, "the wrapper stays unscaled");
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  // Fingers 210 apart now: the preview follows to scale 1.05.
  assert.equal(frame.style.transform, "scale(1.05)");
  const o2 = parseOrigin(frame.style.transformOrigin);
  assert.ok(Math.abs(o2[0] - 214.82) < 0.5, `origin x is ${o2[0]}`);
  assert.ok(Math.abs(o2[1] - 200) < 0.5, `origin y is ${o2[1]}`);
  // And no touchMove reached the relay during the whole pinch.
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0,
    "no touchMove may be sent during a pinch");
});

// No prediction — the preview carries the stale finger at exactly
// its last real position. Finger B moved at t+40, finger A moves
// at t+80: after B's move the preview must be the 220 distance
// (B at 320, A still at 100), not ahead of it.
test("pinch preview carries exact finger positions, no prediction", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(2, 320, 200));
  assert.equal(frame.style.transform, "scale(1.1)",
    "after B moves to 320 the distance is 220 (A still at 100)");
  clock.now += 40;
  view.dispatch("pointermove", touchEvent(1, 110, 200));
  assert.equal(frame.style.transform, "scale(1.05)");
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
});

// On release the zoom is applied in ONE move: end the live touch,
// start a fresh gesture at the fingers' start positions, one move
// to the corrected final positions (ratio R / 0.8696), end it with
// the target ratio so the relay can correct any residual, then
// re-start the finger still down. The preview clears.
test("pinch release sends one corrected move, then re-starts the finger", () => {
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
  assert.equal(frame.style.transform, "scale(1.05)");
  view.dispatch("pointerup", touchEvent(2, 320, 200));
  assert.equal(frame.style.transform, "",
    "the preview clears on release");
  assert.equal(frame.style.transformOrigin, "");
  assert.ok(!clip.style.transform, "the wrapper was never transformed");
  const all = sentTouches(ws);
  // Two starts (one per finger down), then the release sequence.
  assert.deepEqual(all.map((m) => m.kind), [
    "touchStart", "touchStart",
    "touchEnd", "touchStart", "touchMove", "touchEnd", "touchStart",
  ]);
  // The live touch ends with no points (CDP contract).
  assert.deepEqual(all[2].points, []);
  // The fresh gesture starts at the fingers' start positions.
  assert.deepEqual(all[3].points, [
    { id: 1, x: viewX(100), y: viewY(200) },
    { id: 2, x: viewX(300), y: viewY(200) },
  ]);
  // The single move: user ratio 210/200 = 1.05, corrected to
  // 1.05 / 0.8696 about the midpoint (215, 200) — the lifted
  // finger (2) on the far side, the remaining finger (1) near.
  const distSent = 200 * (1.05 / PINCH_K);
  const midX = 215;
  const aX = viewX(midX + distSent / 2);
  const bX = viewX(midX - distSent / 2);
  const byId = new Map(all[4].points.map((p) => [p.id, p]));
  assert.deepEqual(byId.get(2), { id: 2, x: aX, y: viewY(200) });
  assert.deepEqual(byId.get(1), { id: 1, x: bX, y: viewY(200) });
  // The release end carries the target ratio and no points.
  assert.deepEqual(all[5].points, []);
  assert.ok(Math.abs(all[5].pinchRatio - 1.05) < 1e-9,
    `pinchRatio is ${all[5].pinchRatio}, want 1.05`);
  // The finger still down is re-started at its true position.
  assert.deepEqual(all[6].points,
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
// finger was re-started, so Chrome has a live touch for it).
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
  // One move is the release move; the other is the scroll.
  assert.equal(moves.length, 2);
  assert.deepEqual(moves[1].points,
    [{ id: 1, x: viewX(110), y: viewY(350) }]);
});

// The move throttle no longer decides what is stored: two fast
// pointermoves (the second under 33ms) must leave the latest
// position stored — the pinch preview (which reads the stored
// positions, unthrottled) proves it.
test("a throttled move still stores the latest position", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  view.dispatch("pointerdown", touchEvent(1, 100, 200));
  view.dispatch("pointerdown", touchEvent(2, 300, 200));
  view.dispatch("pointermove", touchEvent(2, 320, 200)); // t+0
  assert.equal(frame.style.transform, "scale(1.1)");
  clock.now += 20;
  view.dispatch("pointermove", touchEvent(2, 340, 200)); // t+20: throttled for sending
  assert.equal(frame.style.transform, "scale(1.2)",
    "the preview must follow the t+20 position even though no move is sent");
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
  setPhoneGeometry(frame, 411, 221);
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
  setPhoneGeometry(frame, 315, 221);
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
  setPhoneGeometry(frame, 411, 221);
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
  // Centre of the viewport is (640, 450); the touch lift (2 screen
  // px at the Y scale 900/359, capped at 8 page px) takes 5 off the y.
  assert.deepEqual(starts[0].points, [{ id: 1, x: 640, y: 445 }]);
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

// The pinch-preview feedback loop (video 2026-12-09, frames 37-41):
// while a preview transform is applied, getBoundingClientRect
// returns the TRANSFORMED rect — and the old code re-laid-out the
// wrapper from it on every pointermove and every frame load, so the
// box and the origin compounded until the image flew off-screen
// (black frame, floating white rect mid-pinch) and the release move
// was mapped through the wrong box (giant zoom on release). The box
// is cached once at the pinch start and never re-measured mid-pinch:
// with several symmetric moves on the real-phone geometry
// (411x221, frame 720x506) the wrapper geometry and the origin stay
// exactly where the pinch started, the scale follows the fingers,
// and the release restores the geometry and maps through the true box.
test("pinch preview: wrapper box and origin stay fixed over many moves (phone 411x221)", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  // A real browser's getBoundingClientRect for the <img> (which
  // fills the clip wrapper) follows the wrapper's layout box AND
  // the <img>'s own transform: scaling the <img> about the origin
  // scales the rect the same way. The static stub rect cannot show
  // the loop, so model it here.
  frame.naturalWidth = 720;
  frame.naturalHeight = 506;
  const VIEW_W = 411, VIEW_H = 221;
  frame.getBoundingClientRect = () => {
    const left = parseFloat(clip.style.left || "0") || 0;
    const top = parseFloat(clip.style.top || "0") || 0;
    const w = parseFloat(clip.style.width || String(VIEW_W)) || VIEW_W;
    const h = parseFloat(clip.style.height || String(VIEW_H)) || VIEW_H;
    const m = /scale\(([\d.]+)\)/.exec(frame.style.transform || "");
    const s = m ? parseFloat(m[1]) : 1;
    const o = parseOrigin(frame.style.transformOrigin || "0px 0px");
    const ocx = left + o[0], ocy = top + o[1];
    return {
      left: ocx + (left - ocx) * s,
      top: ocy + (top - ocy) * s,
      width: w * s,
      height: h * s,
    };
  };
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
  // The origin is only set by the first preview update, so record
  // it after the first move and require it to stay put after that.
  const steps = [
    [[90, 110], [310, 110], 1.1],
    [[80, 110], [320, 110], 1.2],
    [[60, 110], [340, 110], 1.4],
  ];
  let startOrigin = null;
  for (const [[x1, y1], [x2, y2], ratio] of steps) {
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(1, x1, y1));
    view.dispatch("pointermove", touchEvent(2, x2, y2));
    assert.equal(frame.style.transform, `scale(${ratio})`,
      `preview scale after the move is ${frame.style.transform}`);
    assert.ok(!clip.style.transform,
      "the wrapper must never be transformed mid-pinch");
    if (startOrigin === null) {
      startOrigin = frame.style.transformOrigin;
      const o = parseOrigin(startOrigin);
      assert.ok(Math.abs(o[0] - (200 - box.ox)) < 1,
        `origin x is ${o[0]}, want ~${200 - box.ox}`);
      assert.ok(Math.abs(o[1] - 110) < 1, `origin y is ${o[1]}, want ~110`);
    }
    // The wrapper geometry and the origin never move mid-pinch.
    assert.equal(clip.style.left, startGeom.left,
      `clip left drifted to ${clip.style.left}`);
    assert.equal(clip.style.top, startGeom.top,
      `clip top drifted to ${clip.style.top}`);
    assert.equal(clip.style.width, startGeom.width,
      `clip width drifted to ${clip.style.width}`);
    assert.equal(clip.style.height, startGeom.height,
      `clip height drifted to ${clip.style.height}`);
    assert.equal(frame.style.transformOrigin, startOrigin,
      `origin drifted to ${frame.style.transformOrigin}`);
    // The image stays anchored under the fingers: its rect,
    // scaled about the fixed origin, still covers the clip box.
    const r = frame.getBoundingClientRect();
    assert.ok(r.left <= box.ox + 1 && r.left + r.width >= box.ox + boxW - 1,
      `frame rect ${JSON.stringify(r)} no longer covers the clip box`);
  }
  // No touchMove reached the relay during the whole pinch.
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
  // Release: the preview clears AND the wrapper geometry is
  // restored to exactly where the pinch started.
  view.dispatch("pointerup", touchEvent(2, 340, 110));
  assert.equal(frame.style.transform, "");
  assert.equal(frame.style.transformOrigin, "");
  assert.ok(!clip.style.transform, "the wrapper was never transformed");
  assert.equal(clip.style.left, startGeom.left);
  assert.equal(clip.style.top, startGeom.top);
  assert.equal(clip.style.width, startGeom.width);
  assert.equal(clip.style.height, startGeom.height);
  // The release move is mapped through the TRUE box: user ratio
  // 280/200 = 1.4, corrected to 1.4 / 0.8696 about the midpoint
  // (200, 110) — the lifted finger (2) on the far side, the
  // remaining finger (1) near.
  const all = sentTouches(ws);
  const move = all.find((m) => m.kind === "touchMove");
  assert.ok(move, "a release move must be sent");
  const distSent = 200 * (1.4 / PINCH_K);
  const midX = 200, midY = 110;
  const want = new Map([
    [2, { id: 2, x: phoneX(midX + distSent / 2), y: phoneY(midY) }],
    [1, { id: 1, x: phoneX(midX - distSent / 2), y: phoneY(midY) }],
  ]);
  for (const p of move.points) {
    const w = want.get(p.id);
    assert.ok(Math.abs(p.x - w.x) <= 2 && Math.abs(p.y - w.y) <= 2,
      `release point ${p.id} is (${p.x}, ${p.y}), want ~(${w.x}, ${w.y})`);
  }
});

// Round 3, item 1: the browser window stays FIXED during a zoom.
// The preview transform is on the <img> inside the wrapper, never
// on the wrapper itself (the wrapper IS the window — scaling it
// shrank/grew the whole browser with the pinch, video 2026-12-09
// ~47s). With several moves in BOTH directions on the real-phone
// geometry (411x221, frame 720x506) the wrapper's box must not
// change at all (neither size nor position) and its transform must
// stay empty; only the <img>'s transform follows the fingers.
// This test FAILS on the old code (the preview was on the wrapper).
test("pinch both directions: the wrapper box never changes, only the img scales (phone 411x221)", () => {
  const { clock, elements, ws } = loadApp();
  const view = elements.view;
  const frame = elements.frame;
  const clip = elements["frame-clip"];
  setPhoneGeometry(frame, 411, 221);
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
  };
  // Zoom IN: spread 200 -> 220 -> 260 -> 300 (ratios 1.1, 1.3, 1.5).
  const spread = [
    [[90, 110], [310, 110], 1.1],
    [[70, 110], [330, 110], 1.3],
    [[50, 110], [350, 110], 1.5],
  ];
  for (const [[x1, y1], [x2, y2], ratio] of spread) {
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(1, x1, y1));
    view.dispatch("pointermove", touchEvent(2, x2, y2));
    assert.equal(frame.style.transform, `scale(${ratio})`,
      `img scale after the spread is ${frame.style.transform}`);
    checkFixed(`zoom-in to ${ratio}`);
  }
  // Zoom OUT: pinch back 300 -> 220 -> 140 -> 100 (ratios 1.1, 0.7, 0.5).
  // The window must stay fixed in this direction too — the old bug
  // shrank the whole browser to a tiny rect on a zoom-out.
  const pinchIn = [
    [[90, 110], [310, 110], 1.1],
    [[130, 110], [270, 110], 0.7],
    [[150, 110], [250, 110], 0.5],
  ];
  for (const [[x1, y1], [x2, y2], ratio] of pinchIn) {
    clock.now += 40;
    view.dispatch("pointermove", touchEvent(1, x1, y1));
    view.dispatch("pointermove", touchEvent(2, x2, y2));
    assert.equal(frame.style.transform, `scale(${ratio})`,
      `img scale after the pinch-in is ${frame.style.transform}`);
    checkFixed(`zoom-out to ${ratio}`);
  }
  // No touchMove reached the relay during the whole pinch.
  assert.equal(
    sentTouches(ws).filter((m) => m.kind === "touchMove").length, 0);
  // Release: the preview clears and the wrapper is exactly where
  // the pinch started.
  view.dispatch("pointerup", touchEvent(2, 250, 110));
  assert.equal(frame.style.transform, "");
  assert.equal(frame.style.transformOrigin, "");
  checkFixed("after release");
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
