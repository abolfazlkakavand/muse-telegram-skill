// Rows 80+82 layout regressions (owner screenshots 2026-12-12):
// the browser view sometimes jumped up, sat smaller than the
// screen with black below and the zoom slider displaced. Root
// cause: layout derived the box from the frame/clip's own rect,
// so alternating frame aspects ratchet-shrank the clip and it
// could never grow back. Layout now fits the frame aspect into
// the VIEW rect, top-anchored (the phone keyboard covers the
// bottom), and a keyboard height-shrink keeps the full size.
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

function makeElement(id, doc) {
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
      for (const fn of listeners.get(type) || []) fn(ev || {});
    },
    focus() { if (doc) doc.activeElement = this; },
    blur() { if (doc && doc.activeElement === this) doc.activeElement = null; },
    select() {},
    setPointerCapture() {},
    naturalWidth: 0,
    naturalHeight: 0,
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 382, height: 854 };
    },
  };
}

function loadApp() {
  const elements = {};
  const documentStub = {
    getElementById(id) {
      if (!elements[id]) elements[id] = makeElement(id, documentStub);
      return elements[id];
    },
    addEventListener() {},
    activeElement: null,
    hidden: false,
  };
  const windowListeners = new Map();
  const windowStub = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatch(type) {
      for (const fn of windowListeners.get(type) || []) fn({});
    },
  };
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    send(s) { this.sent.push(s); }
    close() { this.readyState = 3; }
  }
  const sandbox = {
    document: documentStub,
    window: windowStub,
    location: { search: "?s=sess&t=tok", protocol: "https:", host: "127.0.0.1" },
    WebSocket: FakeSocket,
    Date: { now: () => 1_000_000 },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox);
  const ws = sockets[0];
  assert.ok(ws, "app.js should open a WebSocket on load");
  if (ws.onopen) ws.onopen();
  return { elements, ws, windowStub };
}

function setView(elements, width, height, top = 120) {
  elements.view.getBoundingClientRect =
    () => ({ left: 0, top, width, height });
}

function clipBox(elements) {
  const clip = elements["frame-clip"];
  return {
    left: parseFloat(clip.style.left),
    top: parseFloat(clip.style.top),
    width: parseFloat(clip.style.width),
    height: parseFloat(clip.style.height),
  };
}

test("alternating frame aspects never ratchet-shrink the view", () => {
  const { elements } = loadApp();
  const frame = elements.frame;
  setView(elements, 382, 854);
  // Server frame aspect (1280x900 -> 896x630): full width, top.
  frame.naturalWidth = 896;
  frame.naturalHeight = 630;
  frame.dispatch("load");
  let box = clipBox(elements);
  assert.equal(box.top, 0, "top-anchored");
  assert.ok(Math.abs(box.width - 382) < 0.01, `width ${box.width}`);
  assert.ok(Math.abs(box.height - 382 * 630 / 896) < 0.01);
  // Notte frame aspect (1365x681 -> 896x447): still full width.
  frame.naturalWidth = 896;
  frame.naturalHeight = 447;
  frame.dispatch("load");
  box = clipBox(elements);
  assert.equal(box.top, 0);
  assert.ok(Math.abs(box.width - 382) < 0.01,
    `width after aspect change ${box.width}, want full 382`);
  assert.ok(Math.abs(box.height - 382 * 447 / 896) < 0.01);
  // Back to the server aspect: exactly the first box again — the
  // old code shrank on every alternation and never grew back.
  frame.naturalWidth = 896;
  frame.naturalHeight = 630;
  frame.dispatch("load");
  box = clipBox(elements);
  assert.ok(Math.abs(box.width - 382) < 0.01);
  assert.ok(Math.abs(box.height - 382 * 630 / 896) < 0.01);
  assert.equal(box.left, 0);
  assert.equal(box.top, 0);
});

test("keyboard height-shrink keeps the full top-anchored size", () => {
  const { elements, windowStub } = loadApp();
  const frame = elements.frame;
  setView(elements, 382, 854);
  frame.naturalWidth = 896;
  frame.naturalHeight = 630;
  frame.dispatch("load");
  const full = clipBox(elements);
  // Keyboard opens: the view loses ~340px of height, same width.
  setView(elements, 382, 514);
  windowStub.dispatch("resize");
  let box = clipBox(elements);
  assert.equal(box.top, 0, "still top-anchored under the keyboard");
  assert.ok(Math.abs(box.width - full.width) < 0.01,
    `width shrank with the keyboard: ${box.width} vs ${full.width}`);
  assert.ok(Math.abs(box.height - full.height) < 0.01,
    `height shrank with the keyboard: ${box.height} vs ${full.height}`);
  // Keyboard closes: exactly the full box again.
  setView(elements, 382, 854);
  windowStub.dispatch("resize");
  box = clipBox(elements);
  assert.ok(Math.abs(box.width - full.width) < 0.01);
  assert.ok(Math.abs(box.height - full.height) < 0.01);
});

test("rotation recomputes from the new view size", () => {
  const { elements, windowStub } = loadApp();
  const frame = elements.frame;
  setView(elements, 382, 854);
  frame.naturalWidth = 896;
  frame.naturalHeight = 630;
  frame.dispatch("load");
  setView(elements, 854, 382);
  windowStub.dispatch("orientationchange");
  const box = clipBox(elements);
  // Landscape: height binds, width follows the aspect, top anchor.
  assert.equal(box.top, 0);
  assert.ok(Math.abs(box.height - 382) < 0.01);
  assert.ok(Math.abs(box.width - 382 * 896 / 630) < 0.01);
  assert.ok(box.left > 0, "centred horizontally in landscape");
});

test("index.html anchors layout against the keyboard", () => {
  assert.ok(INDEX_HTML.includes("--tg-viewport-stable-height"),
    "stable Telegram viewport height keeps layout from resizing");
  const kbd = INDEX_HTML.match(/#kbd \{[^}]*\}/);
  assert.ok(kbd && /top:\s*0/.test(kbd[0]) && !/bottom/.test(kbd[0]),
    "the hidden keyboard input is top-anchored, never bottom");
});
