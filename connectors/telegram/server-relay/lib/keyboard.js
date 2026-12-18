// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): keyboard mirror/edit/composition.
// TypeScript source (stage 13); lib/keyboard.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import WebSocket from "ws";
import { activeTab } from "./tabs.js";
export const KEY_CODES = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
    ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
};
// Row 75: the keyboard mirror must start from the PAGE's truth.
// The old check returned only the field kind, so the phone's
// hidden input mirrored just what it had typed itself — its
// cursor/selection and the page's drifted apart the moment the
// owner tapped into the middle of existing text or selected some
// of it, and the next diff (autocorrect, paste-replace, a
// composition commit) deleted the wrong characters and inserted
// in the wrong place (live 2026-12-11: mirror "abcd"->"abX" with
// the page cursor mid-text produced "Xcd"; paste-replace over a
// selection wiped the whole field). The check now also returns
// the field's value and selection so the client can seed its
// mirror exactly. A password field's value is NEVER sent — only
// its length and selection, and the client mirrors bullets.
// Values over the cap come back null (the client then edits
// relative to the cursor instead of absolute ranges).
const KEYBOARD_FIELD_EXPR = `(() => { /* museKeyboardField */
  const el = document.activeElement;
  if (!el) return false;
  const editable = !!el.isContentEditable;
  const t = el.tagName;
  if (!editable && t !== "INPUT" && t !== "TEXTAREA" && t !== "SELECT") {
    return false;
  }
  if (el.disabled || el.readOnly) return false;
  const field = editable ? "EDITABLE" : t;
  if (field === "SELECT") return { field };
  const password = field === "INPUT" && el.type === "password";
  let value = "";
  let selStart = null;
  let selEnd = null;
  if (field === "EDITABLE") {
    value = el.textContent || "";
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      selStart = pre.toString().length;
      pre.setEnd(r.endContainer, r.endOffset);
      selEnd = pre.toString().length;
    }
  } else {
    value = password ? "" : (el.value || "");
    try {
      selStart = el.selectionStart;
      selEnd = el.selectionEnd;
    } catch (e) { /* number/date inputs have no selection API */ }
  }
  const valueLength = password ? (el.value || "").length : value.length;
  return {
    field,
    inputType: el.type || "",
    password,
    value: value.length > 10000 ? null : value,
    valueLength,
    selectionStart: selStart,
    selectionEnd: selEnd,
  };
})()`;
// Read the focused field's state, or null when no writable field
// is focused. Best-effort: any failure means no keyboard change.
async function readKeyboardField(tab) {
    try {
        const res = await tab.cdp.send("Runtime.evaluate", {
            expression: KEYBOARD_FIELD_EXPR,
            returnByValue: true,
        });
        const v = res.result && res.result.value;
        if (v === true)
            return { field: "INPUT" };
        if (v && typeof v === "object" && typeof v.field === "string") {
            return v;
        }
        return null;
    }
    catch {
        return null;
    }
}
// After a tap, open the phone keyboard only when the tap focused a
// writable field (search box, text area, select, editable text),
// seeded with the field's value + selection (row 75). The check
// runs in the page, so a tap on plain text or a link never pops
// the keyboard up — and when the tap did NOT focus a writable
// field, tell the phone to hide the keyboard it may still have
// open, so the next taps land on the page instead of a stuck
// keyboard. The immediate check right after touchEnd only ever
// SHOWS (focus may not have settled yet, and a premature hide
// would flicker the keyboard); the delayed check settles it.
export async function maybeShowKeyboard(session, opts = {}) {
    if (session.viewers.size === 0)
        return;
    const tab = activeTab(session);
    if (!tab)
        return;
    // Row 77: the immediate and settled checks race each other
    // and any edit still applying — a stale read seeding last
    // put the mirror cursor at the pre-tap position (the owner's
    // cursor jumping to the line start/end). Reads run on the
    // keyboard chain (after pending edits) and only the latest
    // check may send.
    const seq = (session.kbdSyncSeq = (session.kbdSyncSeq || 0) + 1);
    await enqueueKeyboard(session, async () => {
        const state = await readKeyboardField(tab);
        if (seq !== session.kbdSyncSeq)
            return;
        if (!state && opts.immediate)
            return;
        const msg = state
            ? JSON.stringify({ type: "show-keyboard", ...state })
            : JSON.stringify({ type: "hide-keyboard" });
        for (const viewer of session.viewers) {
            if (viewer.readyState === WebSocket.OPEN)
                viewer.send(msg);
        }
    });
}
// Row 77: keyboard messages apply one at a time, in arrival
// order. The ws handler is not serialised, so an edit, a
// composition commit and a tap's re-seed read could interleave
// — the read saw the field before the edit landed and seeded
// the mirror stale, and the next diff re-sent typed text
// (duplication) or edited at the wrong cursor.
export function enqueueKeyboard(session, fn) {
    const run = (session.kbdChain || Promise.resolve()).then(fn, fn);
    session.kbdChain = run.catch(() => { });
    return run;
}
function clampEditInt(v, max) {
    const n = Number(v);
    if (!Number.isFinite(n))
        return 0;
    return Math.max(0, Math.min(max, Math.floor(n)));
}
async function dispatchKey(tab, key) {
    const vk = KEY_CODES[key];
    const params = { type: "keyDown", key, code: key };
    if (vk) {
        params.windowsVirtualKeyCode = vk;
        params.nativeVirtualKeyCode = vk;
    }
    await tab.cdp.send("Input.dispatchKeyEvent", params);
    await tab.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}
// Row 75: one atomic edit — replace [start, end) of the focused
// field with text. The client computes the range from its seeded
// mirror; the relay verifies it against the field's real length
// and falls back to a cursor-relative edit (deleteBefore /
// deleteAfter around the real selection) when the page changed
// under the mirror (a controlled field reformatting, a value too
// long to mirror). Selection is set in the page first, then
// Input.insertText replaces exactly that range — no burst of
// Backspaces deleting whatever happens to sit left of a cursor
// the mirror knew nothing about.
export async function applyKeyboardEdit(session, tab, msg) {
    const text = typeof msg.text === "string" ? msg.text : "";
    if (text.length > 10000)
        return;
    const state = await readKeyboardField(tab);
    if (!state || state.field === "SELECT") {
        // No writable field (focus moved on): drop the edit. The
        // old plain-insert fallback landed the text wherever
        // Chrome happened to have focus (row 77).
        return;
    }
    const valueLength = Number.isInteger(state.valueLength)
        ? state.valueLength : 0;
    let start;
    let end;
    const absolute = Number.isInteger(msg.start)
        && Number.isInteger(msg.end)
        && msg.start >= 0 && msg.end >= msg.start
        && Number.isInteger(msg.expectedLength)
        && msg.expectedLength === valueLength
        && msg.end <= valueLength;
    if (absolute) {
        start = msg.start;
        end = msg.end;
    }
    else if (Number.isInteger(state.selectionStart)
        && Number.isInteger(state.selectionEnd)) {
        start = Math.max(0, state.selectionStart - clampEditInt(msg.deleteBefore, 10000));
        end = Math.min(valueLength, state.selectionEnd + clampEditInt(msg.deleteAfter, 10000));
    }
    else {
        // No selection API (number/date input): insert at the cursor,
        // or one Backspace for a pure deletion.
        if (text)
            await tab.cdp.send("Input.insertText", { text });
        else
            await dispatchKey(tab, "Backspace");
        return;
    }
    if (start === end && !text)
        return;
    // Skip the selection round trip when the range already IS the
    // page selection (plain typing, paste over a selection): one
    // CDP call, so the character lands with no added latency.
    if (state.selectionStart !== start || state.selectionEnd !== end) {
        await tab.cdp.send("Runtime.evaluate", {
            expression: `(() => { /* museKeyboardSelect(${start},${end}) */
        const el = document.activeElement;
        if (!el) return false;
        if (el.isContentEditable) {
          const walker = document.createTreeWalker(
            el, NodeFilter.SHOW_TEXT);
          let node;
          let pos = 0;
          let startNode = null;
          let startOff = 0;
          let endNode = null;
          let endOff = 0;
          while ((node = walker.nextNode())) {
            const len = node.textContent.length;
            if (startNode === null && ${start} <= pos + len) {
              startNode = node;
              startOff = ${start} - pos;
            }
            if (${end} <= pos + len) {
              endNode = node;
              endOff = ${end} - pos;
              break;
            }
            pos += len;
          }
          if (!startNode) return false;
          if (!endNode) { endNode = startNode; endOff = startOff; }
          const range = document.createRange();
          range.setStart(startNode, startOff);
          range.setEnd(endNode, endOff);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          return true;
        }
        try {
          el.setSelectionRange(${start}, ${end});
          return true;
        } catch (e) {
          return false;
        }
      })()`,
            returnByValue: true,
        });
    }
    if (text) {
        await tab.cdp.send("Input.insertText", { text });
    }
    else {
        await dispatchKey(tab, "Backspace");
    }
}
// Row 77: an older cached client may still stream composition
// messages. They are applied as plain range edits — NEVER as
// a page IME composition: Input.imeSetComposition painted the
// provisional word with a yellow highlight in the page (the
// owner's mid-text yellow text) and its commit raced the
// client's following input diff into duplicated suggestions.
// The current client sends diff edits only; this mapping keeps
// a stale WebApp correct too.
export async function applyComposition(session, tab, msg) {
    const phase = msg.phase;
    const text = typeof msg.text === "string" ? msg.text : "";
    if (text.length > 10000)
        return;
    if (phase === "update") {
        if (!session.composition) {
            session.composition = {
                start: Number.isInteger(msg.start) ? msg.start : null,
                origEnd: Number.isInteger(msg.end) ? msg.end : null,
                prevText: "",
                baseLength: Number.isInteger(msg.expectedLength)
                    ? msg.expectedLength : null,
            };
        }
        const rec = session.composition;
        if (rec.start === null || rec.origEnd === null) {
            if (text)
                await tab.cdp.send("Input.insertText", { text });
            rec.prevText = text;
            return;
        }
        const expected = rec.baseLength === null ? undefined
            : rec.baseLength - (rec.origEnd - rec.start)
                + rec.prevText.length;
        await applyKeyboardEdit(session, tab, {
            start: rec.start, end: rec.start + rec.prevText.length,
            text, expectedLength: expected,
            deleteBefore: rec.prevText.length, deleteAfter: 0,
        });
        rec.prevText = text;
        return;
    }
    if (phase === "commit") {
        const rec = session.composition;
        session.composition = null;
        if (rec && rec.start !== null && rec.origEnd !== null) {
            const expected = rec.baseLength === null ? undefined
                : rec.baseLength - (rec.origEnd - rec.start)
                    + rec.prevText.length;
            await applyKeyboardEdit(session, tab, {
                start: rec.start, end: rec.start + rec.prevText.length,
                text, expectedLength: expected,
                deleteBefore: rec.prevText.length, deleteAfter: 0,
            });
            return;
        }
        await applyKeyboardEdit(session, tab, {
            start: msg.start, end: msg.end, text,
            expectedLength: msg.expectedLength,
            deleteBefore: clampEditInt(msg.deleteBefore, 10000),
            deleteAfter: clampEditInt(msg.deleteAfter, 10000),
        });
        return;
    }
    if (phase === "cancel") {
        const rec = session.composition;
        session.composition = null;
        if (rec && rec.start !== null && rec.prevText) {
            // Remove the provisional text the updates inserted.
            const expected = rec.baseLength === null ? undefined
                : rec.baseLength - (rec.origEnd - rec.start)
                    + rec.prevText.length;
            await applyKeyboardEdit(session, tab, {
                start: rec.start, end: rec.start + rec.prevText.length,
                text: "", expectedLength: expected,
                deleteBefore: rec.prevText.length, deleteAfter: 0,
            });
        }
    }
}
