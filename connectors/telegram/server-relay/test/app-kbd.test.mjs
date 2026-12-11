// Client-side keyboard tests for public/app.js (rows 75+77):
// the hidden input mirrors the PAGE field — seeded with its
// real value + selection on show-keyboard — and every change
// goes as one explicit edit (replace [start, end) with text),
// so mid-text insertion, autocorrect and paste-over-selection
// hit exactly the right range. Composition diffs like plain
// typing (row 77: no page IME composition, no yellow
// highlight, a suggestion pick applies exactly once in either
// Gboard event order). Backspace is sent by keydown only at
// the mirror's edge; inside the mirror the input edit carries
// the deletion. Seeds never rewrite an unchanged mirror, and
// edits typed between a tap and its re-seed are held.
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

function makeElement(id, doc) {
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
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    focus() { if (doc) doc.activeElement = this; },
    blur() {
      if (doc && doc.activeElement === this) doc.activeElement = null;
      this.dispatch("blur", {});
    },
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
      if (!elements[id]) elements[id] = makeElement(id, documentStub);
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

function seed(ws, state) {
  ws.onmessage({ data: JSON.stringify(
    { type: "show-keyboard", field: "INPUT", ...state }) });
}
function type(kbd, value, selStart, selEnd) {
  kbd.value = value;
  kbd.selectionStart = selStart;
  kbd.selectionEnd = selEnd ?? selStart;
  kbd.dispatch("input", { isComposing: false });
}

// Fake IME (Gboard): provisional text diffs into the page at
// once as plain edits (no composition messages, no page IME
// highlight), and the final text lands exactly once.
test("fake IME: composition diffs at once, lands once", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "", valueLength: 0,
    selectionStart: 0, selectionEnd: 0 });
  kbd.dispatch("compositionstart", {});
  kbd.value = "d96@gm";
  kbd.selectionStart = kbd.selectionEnd = 6;
  kbd.dispatch("input", { isComposing: true });
  kbd.value = "d96@gmail.com";
  kbd.selectionStart = kbd.selectionEnd = 13;
  kbd.dispatch("input", { isComposing: true });
  assert.deepEqual(
    sent(ws).filter((m) => m.type === "edit")
      .map((m) => [m.start, m.end, m.text]),
    [[0, 0, "d96@gm"], [6, 6, "ail.com"]],
    "provisional text must appear immediately as edits");
  kbd.dispatch("compositionend", { data: "d96@gmail.com" });
  kbd.dispatch("input", { isComposing: false });
  assert.equal(sent(ws).filter((m) => m.type === "edit").length, 2,
    "no duplicate edit after compositionend");
  assert.equal(
    sent(ws).filter((m) => m.type === "composition").length, 0,
    "the page never holds a composition (no yellow highlight)");
});

// Row 77 regression: a Gboard suggestion pick. Both event
// orders must replace the typed prefix exactly once — row 75
// committed on compositionend and then diffed the following
// input against the stale mirror, duplicating live
// ("sala" -> "salam m", "سسلام").
test("suggestion pick replaces prefix once, both orders", () => {
  for (const endFirst of [false, true]) {
    const { elements, ws } = loadApp();
    const kbd = elements.kbd;
    seed(ws, { value: "", valueLength: 0,
      selectionStart: 0, selectionEnd: 0 });
    kbd.dispatch("compositionstart", {});
    kbd.value = "sala";
    kbd.selectionStart = kbd.selectionEnd = 4;
    kbd.dispatch("input", { isComposing: true });
    if (endFirst) {
      kbd.dispatch("compositionend", { data: "سلام " });
      kbd.value = "سلام ";
      kbd.selectionStart = kbd.selectionEnd = 5;
      kbd.dispatch("input",
        { isComposing: false, inputType: "insertCompositionText" });
    } else {
      kbd.value = "سلام ";
      kbd.selectionStart = kbd.selectionEnd = 5;
      kbd.dispatch("input", { isComposing: true });
      kbd.dispatch("compositionend", { data: "سلام " });
      kbd.dispatch("input",
        { isComposing: false, inputType: "insertCompositionText" });
    }
    assert.deepEqual(
      sent(ws).filter((m) => m.type === "edit")
        .map((m) => [m.start, m.end, m.text]),
      [[0, 0, "sala"], [0, 4, "سلام "]],
      `endFirst=${endFirst}: suggestion replaces prefix once`);
  }
});

// insertReplacementText with a target range: trust the range
// the browser reports, not the ambiguous character diff.
test("replacement text uses the target range", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "aa teh bb", valueLength: 9,
    selectionStart: 6, selectionEnd: 6 });
  kbd.dispatch("beforeinput", {
    inputType: "insertReplacementText", data: "the",
    getTargetRanges: () => [{ startOffset: 3, endOffset: 6 }],
  });
  kbd.value = "aa the bb";
  kbd.selectionStart = kbd.selectionEnd = 6;
  kbd.dispatch("input", { inputType: "insertReplacementText" });
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual([edits[0].start, edits[0].end, edits[0].text],
    [3, 6, "the"]);
});

// Row 77 seed discipline: the relay seeds twice per tap; an
// unchanged seed must not rewrite the mirror (that reset
// Gboard's suggestion state), and a mid-text tap moves only
// the mirror cursor. Typing/backspace then edit mid-text.
test("seed no-op, selection-only move, mid-text edit", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 4, selectionEnd: 4 });
  let writes = 0;
  let value = kbd.value;
  Object.defineProperty(kbd, "value", {
    get: () => value,
    set: (v) => { writes++; value = v; },
  });
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 4, selectionEnd: 4 });
  assert.equal(writes, 0, "unchanged seed must not rewrite mirror");
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 2, selectionEnd: 2 });
  assert.equal(writes, 0, "cursor-only seed must not rewrite mirror");
  assert.equal(kbd.selectionStart, 2);
  // Type mid-text, then backspace mid-text.
  kbd.value = "abXcd";
  kbd.selectionStart = kbd.selectionEnd = 3;
  kbd.dispatch("input", { isComposing: false });
  kbd.value = "abcd";
  kbd.selectionStart = kbd.selectionEnd = 2;
  kbd.dispatch("input", { isComposing: false });
  assert.deepEqual(
    sent(ws).filter((m) => m.type === "edit")
      .map((m) => [m.start, m.end, m.text]),
    [[2, 2, "X"], [2, 3, ""]]);
});

// Row 77: edits typed between a tap and its re-seed are held
// until the seed lands, so they edit at the tap's cursor —
// not the pre-tap line start/end.
test("edits held between tap and re-seed", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 4, selectionEnd: 4 });
  elements.view.dispatch("pointerdown", {
    pointerType: "touch", pointerId: 1,
    clientX: 100, clientY: 100, preventDefault() {},
  });
  // Typed before the re-seed arrives: mirror still at old
  // cursor in this stub; the edit must not go out yet.
  kbd.value = "abcdX";
  kbd.selectionStart = kbd.selectionEnd = 5;
  kbd.dispatch("input", { isComposing: false });
  assert.equal(sent(ws).filter((m) => m.type === "edit").length, 0,
    "edit held until re-seed");
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 2, selectionEnd: 2 });
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.equal(edits.length, 1, "held edit released after seed");
});

// Plain typing sends one edit per keystroke at the real cursor;
// Backspace inside the mirror is one edit, not a key as well.
test("plain typing edits at the cursor, Backspace once", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "", valueLength: 0,
    selectionStart: 0, selectionEnd: 0 });
  type(kbd, "a", 1);
  type(kbd, "ab", 2);
  type(kbd, "abc", 3);
  assert.deepEqual(
    sent(ws).filter((m) => m.type === "edit")
      .map((m) => [m.start, m.end, m.text]),
    [[0, 0, "a"], [1, 1, "b"], [2, 2, "c"]]);
  kbd.dispatch("keydown", { key: "Backspace", code: "Backspace",
    preventDefault() {} });
  assert.equal(sent(ws).filter((m) => m.type === "key").length, 0,
    "keydown Backspace inside the mirror must not send");
  type(kbd, "ab", 2);
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual([edits[3].start, edits[3].end, edits[3].text],
    [2, 3, ""]);
  // Backspace with an empty mirror: no input event, key sends.
  kbd.dispatch("blur", {});
  kbd.dispatch("keydown", { key: "Backspace", code: "Backspace",
    preventDefault() {} });
  assert.equal(sent(ws).filter((m) => m.type === "key").length, 1);
});

// Row 75 core: the mirror is seeded from the page, so inserting
// in the middle edits the middle — the old append-only diff
// deleted the wrong characters here.
test("mid-text insertion edits the real cursor range", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 2, selectionEnd: 2 });
  assert.equal(kbd.value, "abcd");
  type(kbd, "abXcd", 3);
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.equal(edits.length, 1);
  assert.deepEqual(
    [edits[0].start, edits[0].end, edits[0].text,
      edits[0].expectedLength],
    [2, 2, "X", 4]);
});

// Autocorrect replacing a word mid-text: replace exactly the
// word range, nothing else.
test("autocorrect replacement replaces only its range", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 2, selectionEnd: 2 });
  type(kbd, "aXcd", 2);
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual([edits[0].start, edits[0].end, edits[0].text],
    [1, 2, "X"]);
});

// Paste over a selection replaces the selection — even when the
// pasted text equals the selected text.
test("paste replaces the selection", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 1, selectionEnd: 3 });
  kbd.dispatch("beforeinput",
    { inputType: "insertFromPaste", data: "XYZ" });
  type(kbd, "aXYZd", 4);
  let edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual([edits[0].start, edits[0].end, edits[0].text],
    [1, 3, "XYZ"]);
  // Same-text paste: value unchanged, selection collapses; the
  // edit must still go out so the page selection collapses too.
  seed(ws, { value: "abcd", valueLength: 4,
    selectionStart: 1, selectionEnd: 3 });
  kbd.dispatch("beforeinput",
    { inputType: "insertFromPaste", data: "bc" });
  type(kbd, "abcd", 3);
  edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual([edits[1].start, edits[1].end, edits[1].text],
    [1, 3, "bc"]);
});

// A password field mirrors bullets; typed text still edits at
// the right range and bullets never go back as text.
test("password mirror is bullets, edits stay exact", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: null, valueLength: 4, password: true,
    selectionStart: 4, selectionEnd: 4 });
  assert.equal(kbd.value, "••••");
  type(kbd, "••••x", 5);
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual([edits[0].start, edits[0].end, edits[0].text],
    [4, 4, "x"]);
});

// Blur clears the mirror: text typed after the keyboard reopens
// is sent as new text, not diffed against stale text.
test("blur clears the keyboard mirror", () => {
  const { elements, ws } = loadApp();
  const kbd = elements.kbd;
  seed(ws, { value: "", valueLength: 0,
    selectionStart: 0, selectionEnd: 0 });
  type(kbd, "ab", 2);
  kbd.dispatch("blur", {});
  assert.equal(kbd.value, "");
  type(kbd, "c", 1);
  const edits = sent(ws).filter((m) => m.type === "edit");
  assert.deepEqual(edits.map((m) => m.text), ["ab", "c"]);
  assert.equal(edits[1].expectedLength, undefined,
    "unseeded mirror edits cursor-relative");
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
