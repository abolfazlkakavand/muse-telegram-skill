// Client-side keyboard tests for public/app.js: the hidden input
// is a mirror of what was already sent (kbdPrev) — only the diff
// goes to the page, so a composition (Gboard / a Persian keyboard
// building a word) is not sent half-built and then re-sent, which
// duplicated characters ('96' after '@'). While a composition is
// open nothing is sent; on compositionend the committed text goes
// as one diff. Backspace is sent by keydown only when the mirror
// is empty — when it holds text the input event's diff sends the
// deletion. The mirror is cleared on blur.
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
    scrollLeft: 0,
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
  ws.readyState = 1;
  if (ws.onopen) ws.onopen();
  return { elements, ws };
}

function sent(ws) {
  return ws.sent.map((s) => JSON.parse(s));
}

// Fake IME (Gboard): compositionstart, then input events with
// composing text (nothing sent), then compositionend with the
// committed text — exactly ONE text message, the full string.
// The input event that follows compositionend sends nothing
// (the diff is already empty).
test("fake IME: a composition sends exactly one text, the committed string", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  kbd.dispatch("compositionstart", {});
  kbd.value = "d96@gm";
  kbd.dispatch("input", { isComposing: true });
  kbd.value = "d96@gmail.com";
  kbd.dispatch("input", { isComposing: true });
  assert.deepEqual(sent(ws).filter((m) => m.type === "text"), [],
    "nothing may be sent while composing");
  kbd.dispatch("compositionend", {});
  // The input event that follows compositionend (same value).
  kbd.dispatch("input", { isComposing: false });
  const texts = sent(ws).filter((m) => m.type === "text");
  assert.equal(texts.length, 1,
    `want exactly one text message, got ${texts.length}`);
  assert.equal(texts[0].text, "d96@gmail.com");
});

// Plain typing (no composition) sends only the diff of each
// keystroke, and a Backspace in the mirror is sent once — by the
// input event's diff, not by keydown as well.
test("plain typing sends only the diff, and Backspace once", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  kbd.value = "a";
  kbd.dispatch("input", { isComposing: false });
  kbd.value = "ab";
  kbd.dispatch("input", { isComposing: false });
  kbd.value = "abc";
  kbd.dispatch("input", { isComposing: false });
  assert.deepEqual(
    sent(ws).filter((m) => m.type === "text").map((m) => m.text),
    ["a", "b", "c"]);
  // Backspace with text in the mirror: keydown must NOT send it
  // (the input event's diff will), or the page deletes two chars.
  kbd.dispatch("keydown", { key: "Backspace", code: "Backspace",
    preventDefault() {} });
  assert.equal(
    sent(ws).filter((m) => m.type === "key").length, 0,
    "keydown Backspace with text in the mirror must not send");
  kbd.value = "ab";
  kbd.dispatch("input", { isComposing: false });
  const keys = sent(ws).filter((m) => m.type === "key");
  assert.equal(keys.length, 1);
  assert.equal(keys[0].key, "Backspace");
  // Backspace with an empty mirror: there is no input event, so
  // keydown sends it.
  kbd.value = "";
  kbd.dispatch("blur", {});
  kbd.dispatch("keydown", { key: "Backspace", code: "Backspace",
    preventDefault() {} });
  assert.equal(
    sent(ws).filter((m) => m.type === "key").length, 2);
});

// Blur clears the mirror: text typed after the keyboard reopens
// is sent as new text, not diffed against stale text (which
// would send spurious Backspaces for the old value).
test("blur clears the keyboard mirror", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  kbd.value = "ab";
  kbd.dispatch("input", { isComposing: false });
  assert.deepEqual(
    sent(ws).filter((m) => m.type === "text").map((m) => m.text), ["ab"]);
  kbd.dispatch("blur", {});
  assert.equal(kbd.value, "");
  kbd.value = "c";
  kbd.dispatch("input", { isComposing: false });
  assert.deepEqual(
    sent(ws).filter((m) => m.type === "text").map((m) => m.text),
    ["ab", "c"]);
  assert.equal(
    sent(ws).filter((m) => m.type === "key").length, 0,
    "no Backspace may be sent for the cleared mirror");
});

// The address bar goes back to the start on blur, so the host
// shows instead of the tail of a long URL. And the static
// attributes: the address bar is LTR, the keyboard input is
// LTR / English / plain text with no spellcheck (a phone keyboard
// that "corrects" an email address corrupts it).
test("address bar scrolls to the start on blur; inputs are LTR", () => {
  const { elements } = loadApp();
  const addr = elements.addr;
  addr.scrollLeft = 50;
  addr.dispatch("blur", {});
  assert.equal(addr.scrollLeft, 0);
  const addrTag = INDEX_HTML.match(/<input id="addr"[^>]*>/)[0];
  assert.ok(addrTag.includes('dir="ltr"'), `addr: ${addrTag}`);
  const kbdTag = INDEX_HTML.match(/<input id="kbd"[^>]*>/)[0];
  for (const attr of ['spellcheck="false"', 'dir="ltr"', 'lang="en"',
    'inputmode="text"']) {
    assert.ok(kbdTag.includes(attr), `kbd must have ${attr}: ${kbdTag}`);
  }
});
