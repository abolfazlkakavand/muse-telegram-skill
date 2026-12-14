// Minimal fake Chrome for relay tests: a DevTools HTTP endpoint plus a
// CDP WebSocket per target. It mimics Chrome 158 where it matters:
// PUT /json/new answers 200 but IGNORES the URL in the body and always
// opens about:blank, so a relay that trusts the PUT body creates a
// blank tab. The fake answers Page.navigate, Runtime.evaluate and the
// screencast/input methods the relay uses, and records every CDP call
// for assertions. Needs no real Chrome.
import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";

function titleFor(url) {
  if (url === "https://example.com") return "Example Domain";
  if (url === "https://www.google.com") return "Google";
  return url || "";
}

export async function startFakeChrome(opts = {}) {
  const targets = new Map();
  const browserSockets = new Set(); // browser-level CDP sockets
  const calls = []; // {target, method, params, sessionId} in arrival order
  const navigations = []; // URLs passed to Page.navigate, in order
  const touchEvents = []; // Input.dispatchTouchEvent params, in order
  // Row 70: taps Chrome would fire. A touchStart followed by a
  // touchEnd whose points barely moved (within tap slop) is a TAP
  // on the element under the point; a touchCancel never produces
  // one. The fake tracks each down point's start + last position
  // and records a tap on an empty touchEnd when the movement is
  // under TAP_SLOP_PX. This is what the slider pinch must never
  // do: during a drag each step's move is tiny, so a touchEnd
  // ending the pinch taps whatever sits under the anchor.
  const taps = [];
  const TAP_SLOP_PX = 8;
  // Row 70: model a Chrome whose pinch undershoots — each move
  // applies only this fraction of the distance ratio (1 = exact).
  // DEPRECATED by row 71: the linear 0.8 model was far more
  // optimistic than real Chrome (it has no real dead zone), which
  // is why the row-70 fix passed its tests and stalled live.
  // Kept only so older tests keep their meaning; new zoom tests
  // use pinchModel: "real" below.
  const pinchUndershoot = Number(opts.pinchUndershoot ?? 1);
  // Row 71: pinchModel "real" — the response curve measured live
  // on real Chrome 158 (2026-12-11, the owner's relay, Google).
  // A pinch lands only a fraction k of its finger-distance ratio,
  // and k depends on the finger TRAVEL (frame px) and the move
  // count, with a hard dead zone at small travel:
  // - ratio 0.87 from scale 1.13, start distance 200: factor
  //   1.000 (nothing) at 1, 4 and 8 moves; at start distance 400:
  //   0.932 (4 moves), 0.913 (8 moves).
  // - ratio 1.15 from scale 1.0: 1.000 (d0=200), 1.070 (d0=400),
  //   1.120 (d0=600), 4 moves.
  // - ratio 1.30 from scale 1.0, d0=200: 1.130 (1 move), 1.160
  //   (8), 1.239 (20); d0=400, 4 moves: 1.282.
  // - ratio 1.93 from scale 1.0, d0=200: 1.678 (1), 2.029 (4),
  //   2.261 (8) — large ratios land at/past the request.
  // - ratio 0.80 from scale ~3.4, d0=200, 4 moves: factor 0.816;
  //   from scale 1.13: 0.917 (the dead zone is worse near 1,
  //   which frame-px travel captures: same CDP distance is less
  //   travel at low scale).
  // k(travel, moves) below is a rough fit to those points — good
  // enough that the row-70 single-move converge stalls in the
  // fake exactly as it did live (~scale 1.13 at slider 0), and
  // the row-71 multi-move + compensation + converge lands.
  const pinchModel = opts.pinchModel || "exact";
  function pinchResponseK(frameTravel, moves) {
    const base = frameTravel <= 25 ? 0
      : Math.min(1.1, (frameTravel - 25) / 85);
    const moveFactor = Math.min(1.35, 0.75 + (moves - 1) * 0.07);
    return base * moveFactor;
  }
  // Touch-protocol violations: a touchEnd/touchCancel that carries
  // points, or a touchStart/touchMove that carries none. Real Chrome
  // rejects these (the CDP contract is touchPoints: [] for an end
  // or a cancel); the fake errors them so a relay that forwards one
  // fails loudly in tests instead of silently corrupting Chrome's
  // touch state.
  const touchProtocolViolations = [];
  // Pinch zoom, as live-measured on real Chrome 158 (2026-12-08,
  // Notte, direct CDP) and re-proven live 2026-12-11: a real
  // two-finger pinch changes the page scale in BOTH directions —
  // pinch-in: Google 2.90 -> 1.0, example.com 2.41 -> 1.0;
  // pinch-out: 2.90 -> 4.0. The fake models the NET effect of a
  // relay-made pinch as the exact finger-distance ratio (the scale
  // follows the distance), floored at 1, with only a narrow dead
  // zone for touch slop. Real Chrome's per-move accumulation makes
  // the exact ratio approximate (one move undershoots, many moves
  // overshoot); the relay's correction loop + true-scale broadcast
  // handle that residual, and the tests verify the relay logic
  // (tracking, broadcast, anchor, no freeze, no desync) against
  // the exact model. The old 0.8696 single-move factor is NOT used
  // here: it describes one move in isolation, and a fixed factor
  // would make any ratio-based correction unable to converge.
  function pinchScaleFor(r) {
    if (r >= 0.98 && r <= 1.02) return 1;
    // Row 70: undershoot — a short pinch applies only a fraction
    // of the distance ratio (live: 0.85 -> ~0.97, 2.28 -> ~1.78).
    // 1 + (r - 1) * undershoot keeps the dead zone and the
    // direction, but shrinks the step, so the relay must converge.
    return 1 + (r - 1) * pinchUndershoot;
  }
  let startScreencastCalls = 0;
  let stopScreencastCalls = 0;
  let failNextNavigate = false;
  let failNavigateCount = 0;
  let activeElementIsTextField = false;
  // Row 75: the focused field's real state (value + selection),
  // so keyboard sync/edit/composition tests can read back exactly
  // what landed in the field. Null = no field focused (the legacy
  // boolean above still works for the older keyboard tests).
  let fieldState = null;
  // Row 73: what the relay's fresh-tab probe sees. Default is the
  // headless shape (HeadlessChrome UA, webdriver true, no plugins,
  // no window.chrome, 800x600 screen, outer == inner), so the
  // row-55 stealth fallback runs exactly as before. Tests can
  // switch it to the headed/real-desktop shape live-measured
  // 2026-12-11 and assert the relay then sends NO lies.
  const HEADLESS_PROBE = {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      + "(KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36",
    webdriver: true, plugins: 0, chromeRuntime: false,
    languages: ["en-US"],
  };
  const HEADLESS_GEOMETRY = {
    innerWidth: 1280, innerHeight: 900,
    outerWidth: 1280, outerHeight: 900,
    screenWidth: 800, screenHeight: 600,
    availWidth: 800, availHeight: 600, devicePixelRatio: 1,
  };
  let probeTemplate = { ...HEADLESS_PROBE };
  let geometryTemplate = { ...HEADLESS_GEOMETRY };
  let windowResizeStuck = false;
  // Row 80: Notte refuses Emulation.setDeviceMetricsOverride when
  // screenWidth/screenHeight ride along, and a plain override
  // really resizes the viewport. The fake models both, plus a
  // reject-everything mode for the measured-viewport fallback.
  let metricsOverrideReject = false;
  let lastWindowTargetId = null;
  // Row 66: hang the next N synthesised pinch gestures (no reply,
  // no scale change) — a gesture Chrome never answers, so the
  // relay's gesture timeout must fire and the zoom must recover.
  let hangPinchGestureCount = 0;
  // Row 66: fail the next N visualViewport.scale reads (CDP error,
  // so readPageScale returns null) — the relay must revert to the
  // confirmed scale instead of trusting the optimistic target.
  let failScaleReadCount = 0;
  // Test-only: delay every target-level CDP reply by this long, to
  // simulate a slow (remote) Chrome. The relay must pipeline fast
  // move events instead of serialising them behind each reply.
  const cdpReplyDelayMs = Number(opts.cdpReplyDelayMs || 0);
  // Row 67 follow-up: apply a synthesised pinch gesture's scale
  // AFTER this delay instead of instantly. Real Chrome applies the
  // pinch zoom in the compositor, asynchronously after the CDP
  // command returns — so the relay's immediate scale read after the
  // gesture can return the STALE (pre-gesture) scale. The fake
  // applies it instantly by default, which hides this timing gap.
  const pinchGestureApplyDelayMs = Number(opts.pinchGestureApplyDelayMs || 0);
  // Row 69: the same async-landing delay for a REAL touch pinch
  // (two-finger dispatchTouchEvent). The relay now zooms with real
  // touch, so the settle test drives this delay, not the synthetic
  // gesture's. Same meaning: the scale (and visual offset) land
  // after this delay; a read before it sees the stale scale.
  const touchPinchApplyDelayMs = Number(opts.touchPinchApplyDelayMs || 0);
  // Row 54: simulate a Chrome that is still booting when the session
  // is handed back — new remote tabs start "loading" and only become
  // "complete" after readyAfterMs, so the relay's readiness wait has
  // something real to wait for (default: ready at once).
  const readyAfterMs = Number(opts.readyAfterMs || 0);
  function initialReadyState() {
    return readyAfterMs > 0 ? "loading" : "complete";
  }
  function armReadyState(target) {
    if (readyAfterMs > 0) {
      setTimeout(() => { target.readyState = "complete"; }, readyAfterMs);
    }
  }
  let jsonNewCalls = 0; // PUT /json/new (local tab creation)
  // Browser-level (remote/Notte mode) counters: the Target domain.
  let createTargetCalls = 0;
  let attachCalls = 0;
  let detachCalls = 0;
  let closeTargetCalls = 0;
  // A non-Target method arriving on the browser socket with no
  // sessionId has nowhere to go: real Chrome errors it, and the
  // relay must never send one.
  let unroutedTargetCalls = 0;
  const sessionTargets = new Map(); // flattened sessionId -> targetId
  let browserSessionSeq = 0;

  const wss = new WebSocketServer({ noServer: true });

  // Chrome 158's real method set (as far as the relay uses it): an
  // unknown or removed method — Page.goBack / Page.goForward were
  // removed from Chrome 158 — must ERROR, like real Chrome, so a
  // relay that calls one fails loudly in tests instead of silently
  // doing nothing.
  const KNOWN_METHODS = new Set([
    "Page.enable",
    "Page.navigate", "Page.reload", "Page.captureScreenshot",
    "Page.startScreencast", "Page.stopScreencast", "Page.screencastFrameAck",
    "Page.getNavigationHistory", "Page.navigateToHistoryEntry",
    "Page.addScriptToEvaluateOnNewDocument",
    "Runtime.evaluate",
    "Input.dispatchMouseEvent", "Input.dispatchTouchEvent",
    "Input.dispatchKeyEvent", "Input.insertText",
    "Input.imeSetComposition",
    "Input.synthesizePinchGesture",
    "Emulation.setUserAgentOverride",
    "Emulation.setDeviceMetricsOverride",
    "Emulation.setTimezoneOverride",
    "Emulation.setPageScaleFactor",
    "Fetch.enable", "Fetch.continueRequest", "Fetch.failRequest",
    "Network.enable", "Network.setBlockedURLs",
  ]);

  let historySeq = 0;
  let requestSeq = 0;
  const pausedRequests = new Map(); // requestId -> resolve(verdict)
  function newHistoryEntry(url) {
    return {
      id: `hist-${++historySeq}`, url, title: titleFor(url),
      transitionType: "link",
      // Row 67: a page keeps its zoom in the back/forward cache —
      // going back to it restores the scale it had when left, it
      // does not reload at scale 1. Each entry remembers its scale.
      pageScale: 1,
    };
  }

  // Save the page's current scale into the history entry being
  // left, so a back/forward restore (bfcache) can bring it back.
  function saveCurrentScale(target) {
    const entry = target.history[target.historyIndex];
    if (entry) entry.pageScale = target.pageScale;
  }

  // Simulate one in-page request (fetch()/XHR/subresource) on a tab
  // whose Fetch interception is on: send Fetch.requestPaused and
  // resolve with "continued" or "failed" when the relay answers.
  // Real Chrome pauses the request until the relay answers; the fake
  // does the same from the test's point of view (the promise only
  // settles on the relay's verdict).
  function emitInPageRequest(targetId, url, resourceType = "Fetch") {
    const target = targets.get(targetId);
    if (!target) throw new Error(`unknown target ${targetId}`);
    if (!target.fetchEnabled) throw new Error("Fetch not enabled on target");
    if (!targetSocketOpen(target)) {
      throw new Error("target CDP socket not open");
    }
    const requestId = `req-${++requestSeq}`;
    const verdict = new Promise((resolve, reject) => {
      pausedRequests.set(requestId, resolve);
      setTimeout(() => {
        if (pausedRequests.has(requestId)) {
          pausedRequests.delete(requestId);
          reject(new Error(`relay never answered paused request ${url}`));
        }
      }, 5000);
    });
    sendToTarget(target, {
      method: "Fetch.requestPaused",
      params: {
        requestId,
        request: { url, method: "GET" },
        resourceType,
      },
    });
    return verdict;
  }

  // Send a CDP message to a target: a local target has its own
  // socket; a remote target's messages travel on the browser socket,
  // tagged with the target's flattened sessionId — exactly like real
  // Chrome in flattened mode.
  function sendToTarget(target, obj) {
    if (target.sessionId && target.browserWs
        && target.browserWs.readyState === 1) {
      target.browserWs.send(JSON.stringify(
        { sessionId: target.sessionId, ...obj }));
      return;
    }
    if (target.ws && target.ws.readyState === 1) {
      target.ws.send(JSON.stringify(obj));
    }
  }

  function targetSocketOpen(target) {
    return (target.ws && target.ws.readyState === 1)
      || (target.browserWs && target.browserWs.readyState === 1);
  }

  function handleCdpMessage(target, raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const { id, method, params } = msg;
    calls.push({ target: target.id, method, params: params || {},
      sessionId: msg.sessionId || null });
    let result = {};
    let error = null;
    if (!KNOWN_METHODS.has(method)) {
      error = { code: -32601, message: `'${method}' wasn't found` };
    } else if (method === "Emulation.setDeviceMetricsOverride") {
      if (metricsOverrideReject
          || params.screenWidth !== undefined
              && target.rejectScreenDims) {
        error = { code: -32000, message: "Native desktop viewport: "
          + "supports desktop width/height at the native DPR; "
          + "mobile, custom display and device emulation are "
          + "unsupported" };
      } else {
        const g = target.geometry
          || (target.geometry = { ...HEADLESS_GEOMETRY });
        const deltaW = g.outerWidth - g.innerWidth;
        const deltaH = g.outerHeight - g.innerHeight;
        g.innerWidth = params.width;
        g.innerHeight = params.height;
        g.outerWidth = params.width + deltaW;
        g.outerHeight = params.height + deltaH;
        if (params.screenWidth !== undefined) {
          g.screenWidth = params.screenWidth;
          g.screenHeight = params.screenHeight;
        }
      }
    } else if (method === "Page.navigate") {
      navigations.push(params.url);
      if (failNavigateCount > 0) {
        // The navigation lands nowhere: the tab stays blank.
        failNavigateCount--;
      } else if (failNextNavigate) {
        // The first navigation lands nowhere: the tab stays blank.
        failNextNavigate = false;
      } else {
        target.url = params.url;
        target.title = titleFor(params.url);
        // A new page loads at scale 1, and any pinch in progress
        // is gone with the old page. The old page's scale is kept
        // in its history entry (bfcache) for a later back.
        saveCurrentScale(target);
        target.pageScale = 1;
        target.pinch = null;
        // A navigation drops the forward history and appends an entry.
        target.history = target.history.slice(0, target.historyIndex + 1);
        target.history.push(newHistoryEntry(params.url));
        target.historyIndex = target.history.length - 1;
      }
    } else if (method === "Page.getNavigationHistory") {
      result = {
        currentIndex: target.historyIndex,
        entries: target.history.map((e) => ({ ...e })),
      };
    } else if (method === "Page.navigateToHistoryEntry") {
      const idx = target.history.findIndex((e) => e.id === params.entryId);
      if (idx < 0) {
        error = { code: -32602, message: "No entry with the given id" };
      } else {
        // Row 67: a history navigation restores the page from the
        // back/forward cache — it keeps the scale it had when left,
        // it does not reload at scale 1. (No Page.frameNavigated
        // here: the relay's back/forward handler re-reads the
        // restored scale and broadcasts it itself; emitting the
        // event as well would make the frameNavigated handler send
        // a second screenshot for the same restore.)
        saveCurrentScale(target);
        target.historyIndex = idx;
        target.url = target.history[idx].url;
        target.title = target.history[idx].title;
        target.pageScale = target.history[idx].pageScale || 1;
        target.pinch = null;
      }
    } else if (method === "Runtime.evaluate") {
      const expr = (params && params.expression) || "";
      if (expr.includes("museBrowserProbe")) {
        result = { result: { value: {
          ...probeTemplate,
          ...(target.geometry || HEADLESS_GEOMETRY),
        } } };
      } else if (expr.includes("museKeyboardField")) {
        // Row 75 field sync: value + selection, password value
        // withheld exactly like the real page expression.
        if (fieldState) {
          result = { result: { value: {
            field: fieldState.field,
            inputType: fieldState.inputType || "",
            password: !!fieldState.password,
            value: fieldState.password ? null : fieldState.value,
            valueLength: fieldState.value.length,
            selectionStart: fieldState.selectionStart,
            selectionEnd: fieldState.selectionEnd,
          } } };
        } else if (activeElementIsTextField) {
          result = { result: { value: {
            field: "INPUT", inputType: "text", password: false,
            value: "", valueLength: 0,
            selectionStart: 0, selectionEnd: 0,
          } } };
        } else {
          result = { result: { value: false } };
        }
      } else if (expr.includes("museKeyboardSelect")) {
        const m = /museKeyboardSelect\((\d+),(\d+)\)/.exec(expr);
        if (m && fieldState) {
          fieldState.selectionStart = Number(m[1]);
          fieldState.selectionEnd = Number(m[2]);
        }
        result = { result: { value: true } };
      } else if (expr.includes("activeElement")) {
        result = { result: { value: activeElementIsTextField } };
      } else if (expr.includes("visualViewport")) {
        // The relay reads only the scale (readPageScale). The
        // visual offset (pageLeft/pageTop) is NOT read: CDP touch
        // points are visual-viewport-relative, so the relay never
        // needs the offset (row 69, corrected model).
        if (failScaleReadCount > 0) {
          // Row 66: the scale read fails (CDP error) — readPageScale
          // returns null and the relay must revert to the confirmed
          // scale instead of trusting the optimistic target.
          failScaleReadCount--;
          error = { code: -32000, message: "Evaluation failed (test)" };
        } else {
          result = { result: { value: target.pageScale } };
        }
      } else if (expr.includes("scrollBy")) {
        // window.scrollBy(dx, dy): apply it to the target's scroll
        // offset (clamped at 0 and at the page's scrollable range,
        // like a real page edge) so tests can read back where a
        // zoom's anchor scroll landed. A page that cannot scroll
        // (maxScroll 0) does not move at all — the row-65 shape.
        const m = /scrollBy\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/.exec(expr);
        if (m) {
          const maxX = Number.isFinite(target.maxScrollX)
            ? target.maxScrollX : Infinity;
          const maxY = Number.isFinite(target.maxScrollY)
            ? target.maxScrollY : Infinity;
          target.scrollX = Math.min(maxX,
            Math.max(0, target.scrollX + parseFloat(m[1])));
          target.scrollY = Math.min(maxY,
            Math.max(0, target.scrollY + parseFloat(m[2])));
        }
        result = { result: { value: undefined } };
      } else if (expr.includes("readyState")) {
        // Row 54: the relay's readiness probe — the document's load
        // state and current URL, so the wait can tell a booting
        // Chrome from a ready one.
        result = { result: { value: {
          readyState: target.readyState || "complete",
          href: target.url,
        } } };
      } else {
        result = { result: { value: { url: target.url, title: target.title } } };
      }
    } else if (method === "Page.startScreencast") {
      startScreencastCalls++;
      target.screencastOn = true;
      if (opts.emitFrames) {
        setTimeout(() => emitFrame(target.id), 50);
      }
    } else if (method === "Page.stopScreencast") {
      stopScreencastCalls++;
      target.screencastOn = false;
    } else if (method === "Emulation.setPageScaleFactor") {
      const f = params && params.pageScaleFactor;
      if (Number.isFinite(f) && f > 0) {
        target.pageScale = f;
        // setPageScaleFactor anchors the visual viewport at the
        // scroll offset (top-left): the visual offset is reset, so
        // the anchor survives only via the document scroll — the
        // row-60/65 limit the synthesised pinch avoids.
        target.visX = 0;
        target.visY = 0;
      }
    } else if (method === "Input.synthesizePinchGesture") {
      // Row 66: a hung gesture — Chrome never answers (and never
      // applies the scale). The relay's gesture timeout must fire,
      // clear inFlight, and let the next zoom through.
      if (hangPinchGestureCount > 0) {
        hangPinchGestureCount--;
        return;
      }
      // Chrome's own pinch (row 65): it scales around the gesture
      // centre and pans the visual viewport, so the page point under
      // the centre stays fixed on both axes — whether or not the
      // page can scroll. The visual offset (visX/visY, CSS px
      // relative to the layout scroll) moves by
      // centre*(1/old - 1/new); the document scroll does not move.
      // The scale factor is applied directly (unlike a touchMove
      // pinch, whose factor depends on finger distance).
      // Row 69 (LIVE, real Chrome 158, 2026-12-11): the synthetic
      // pinch only zooms IN. A factor < 1 — even a small step such
      // as 0.92 — leaves the page scale UNCHANGED on Google and on
      // example.com, so the relay no longer uses this method for
      // zoom (it uses real touch events). The fake models that:
      // only a factor > 1 moves the scale.
      const f = params && params.scaleFactor;
      const gx = params && params.x;
      const gy = params && params.y;
      if (Number.isFinite(f) && f > 1) {
        const old = target.pageScale;
        // Row 69: snap a scale within float noise of 1 to exactly
        // 1 — a zoom-out lands at 1.0000000000000002 by float
        // arithmetic, and the exact-1 check below (which resets
        // the visual offset) must still fire.
        const next = Math.abs(Math.max(1, old * f) - 1) < 1e-9
          ? 1 : Math.max(1, old * f);
        const apply = () => {
          if (Number.isFinite(gx) && Number.isFinite(gy) && next !== old) {
            target.visX = (target.visX || 0) + gx * (1 / old - 1 / next);
            target.visY = (target.visY || 0) + gy * (1 / old - 1 / next);
          }
          target.pageScale = next;
          // Row 65: at scale 1 the visual viewport IS the layout
          // viewport, so its offset (relative to the layout scroll)
          // is 0 — real Chrome clamps it. Without this, a zoom-out
          // from a panned corner would leave the view panned to the
          // corner at scale 1 ("stuck at a corner") instead of
          // centred on the page.
          if (next === 1) {
            target.visX = 0;
            target.visY = 0;
          }
        };
        // Real Chrome applies the pinch zoom asynchronously (the
        // compositor lands it after the CDP command returns). When
        // the delay is set, the reply goes out first and the scale
        // lands later — so a scale read immediately after the
        // gesture sees the STALE scale.
        if (pinchGestureApplyDelayMs > 0) setTimeout(apply, pinchGestureApplyDelayMs);
        else apply();
      }
      result = {};
    } else if (method === "Input.dispatchTouchEvent") {
      const tp = params.touchPoints;
      const type = params.type;
      // Row 66 (rewired row 69): a hung pinch — Chrome never answers
      // the pinch's gesture (and never applies the scale). The
      // relay's gesture timeout must fire, clear inFlight, and let
      // the next zoom through. A pinch is a 2-point touch event: a
      // standalone pinch starts with a 2-point touchStart, a live
      // finger pinch moves with a 2-point touchMove — either one
      // hanging must stall the gesture the same way. A 1-point tap
      // is never hung.
      if ((type === "touchStart" || type === "touchMove")
          && tp && tp.length === 2 && hangPinchGestureCount > 0) {
        hangPinchGestureCount--;
        return;
      }
      if ((type === "touchEnd" || type === "touchCancel")
          && tp && tp.length > 0) {
        // The CDP contract is touchPoints: [] for an end/cancel.
        error = { code: -32602,
          message: "TouchEnd/TouchCancel must not contain touch points" };
        touchProtocolViolations.push({ type, touchPoints: tp });
      } else if ((type === "touchStart" || type === "touchMove")
          && (!tp || tp.length === 0)) {
        error = { code: -32602,
          message: "TouchStart/TouchMove must contain at least one touch point" };
        touchProtocolViolations.push({ type, touchPoints: tp || [] });
      } else {
        touchEvents.push({ type, touchPoints: tp, target: target.id });
        // Chrome's touch state: which point ids are down. An empty
        // end/cancel ends every finger at once (the stuck-finger
        // recovery: a phantom point is freed by one empty
        // touchEnd/touchCancel — proven on real Chrome, 2026-12-09).
        // A point that stays down turns the next tap into a
        // two-finger gesture, so the test can read it back.
        if (!target.activeTouchIds) target.activeTouchIds = new Set();
        if (!target.touchDown) target.touchDown = new Map();
        if (type === "touchStart" || type === "touchMove") {
          for (const p of tp) {
            target.activeTouchIds.add(p.id);
            if (type === "touchStart" || !target.touchDown.has(p.id)) {
              target.touchDown.set(p.id,
                { startX: p.x, startY: p.y, lastX: p.x, lastY: p.y });
            } else {
              const rec = target.touchDown.get(p.id);
              rec.lastX = p.x; rec.lastY = p.y;
            }
          }
        } else if (type === "touchEnd" || type === "touchCancel") {
          // Row 70: a touchEnd whose points barely moved is a TAP
          // (Chrome fires it on the element under the point); a
          // touchCancel never taps. The end carries no points, so
          // the tracked start/last positions decide.
          if (type === "touchEnd") {
            for (const [id, rec] of target.touchDown) {
              if (!target.activeTouchIds.has(id)) continue;
              const moved = Math.hypot(
                rec.lastX - rec.startX, rec.lastY - rec.startY);
              if (moved < TAP_SLOP_PX) {
                taps.push({ x: rec.lastX, y: rec.lastY });
              }
            }
          }
          target.activeTouchIds.clear();
          target.touchDown.clear();
        }
        // Simulate Chrome's pinch zoom (see pinchScaleFor above).
        // The scale is absolute from the pinch start (startScale *
        // factor(current distance / start distance)), and the visual
        // offset moves so the page point under the fingers' midpoint
        // stays fixed — the same anchor math as the synthetic
        // gesture. Row 69: a real touch pinch zooms BOTH ways on
        // real Chrome (pinch-in: Google 2.90 -> 1.0), so the scale
        // follows the distance ratio in either direction (floored
        // at 1). The landing is async when touchPinchApplyDelayMs
        // is set (compositor lag), like the synthetic gesture's.
        //
        // COORDINATES (row 69, corrected — CDP docs + Browsentic):
        // a dispatchTouchEvent point is CSS px relative to the
        // VISUAL viewport's corner, NOT a page coordinate. So the
        // frame point of the fingers' midpoint is (midX * scale,
        // midY * scale) — the midpoint is already in
        // visual-viewport CSS px and must NOT have the scroll /
        // visual offset subtracted (the first row-69 fake did that,
        // treating the point as a page coordinate, which cancelled
        // the relay's equally wrong pageLeft/pageTop addition and
        // hid both errors until the clamp broke the cancellation).
        // The page point under the midpoint is
        // scroll + vis + mid (the anchor), and the vis update below
        // keeps it fixed, exactly as the synthetic gesture does
        // with its frame centre.
        if (type === "touchStart" && tp.length === 2) {
          target.pinch = {
            startScale: target.pageScale,
            startDist: Math.hypot(
              tp[0].x - tp[1].x, tp[0].y - tp[1].y),
            // Row 71 ("real" model): move count (response grows
            // with moves) and the pinch-start anchor (visual
            // offset + midpoint), so a fixed CDP midpoint keeps
            // the anchored page point at the same frame position
            // across moves — as real Chrome does (live screenshots:
            // multi-move fixed-midpoint zoom-in kept the centre
            // content centred). The per-move accumulation formula
            // below (exact model) drifts that anchor across moves,
            // which real Chrome does not.
            moves: 0,
            startVisX: target.visX || 0,
            startVisY: target.visY || 0,
            startMidX: (tp[0].x + tp[1].x) / 2,
            startMidY: (tp[0].y + tp[1].y) / 2,
          };
        } else if (type === "touchMove" && tp.length === 2 && target.pinch
            && target.pinch.startDist > 0) {
          const d = Math.hypot(tp[0].x - tp[1].x, tp[0].y - tp[1].y);
          const r = d / target.pinch.startDist;
          const old = target.pageScale;
          target.pinch.moves += 1;
          // Row 69: snap a scale within float noise of 1 to exactly
          // 1 (see the synthetic gesture above) — otherwise the
          // exact-1 visual-offset reset below never fires and the
          // view is left panned at scale 1.
          let rawNext;
          if (pinchModel === "real") {
            // Row 71: landed factor = 1 + (ratio - 1) * k, with k
            // from the live-measured response (dead zone at small
            // finger travel, accumulation across moves).
            const frameTravel = Math.abs(d - target.pinch.startDist)
              * target.pinch.startScale;
            const k = pinchResponseK(frameTravel, target.pinch.moves);
            rawNext = Math.max(1,
              target.pinch.startScale * (1 + (r - 1) * k));
          } else {
            rawNext = Math.max(1,
              target.pinch.startScale * pinchScaleFor(r));
          }
          const next = Math.abs(rawNext - 1) < 1e-9 ? 1 : rawNext;
          const midX = (tp[0].x + tp[1].x) / 2;
          const midY = (tp[0].y + tp[1].y) / 2;
          const fx = midX * old;
          const fy = midY * old;
          const pinchRec = target.pinch;
          const applyTouchPinch = () => {
            if (pinchModel === "real"
                || (Math.abs(midX - pinchRec.startMidX) < 0.001
                  && Math.abs(midY - pinchRec.startMidY) < 0.001)) {
              // Anchor the page point that was under the midpoint
              // at pinch start at the same frame position
              // (startMid * startScale): vis = startVis + startMid
              // - mid * startScale / next. For a fixed midpoint
              // this keeps the centre content centred across all
              // moves, matching real Chrome (live screenshots,
              // row 71); the per-move accumulation below drifts
              // that anchor across moves, so it is kept only for
              // a moving midpoint (live finger pinch, where the
              // anchor follows the fingers).
              target.visX = pinchRec.startVisX + pinchRec.startMidX
                - midX * pinchRec.startScale / next;
              target.visY = pinchRec.startVisY + pinchRec.startMidY
                - midY * pinchRec.startScale / next;
            } else if (next !== old) {
              target.visX = (target.visX || 0) + fx * (1 / old - 1 / next);
              target.visY = (target.visY || 0) + fy * (1 / old - 1 / next);
            }
            target.pageScale = next;
            if (next === 1) {
              target.visX = 0;
              target.visY = 0;
            }
          };
          if (touchPinchApplyDelayMs > 0) {
            setTimeout(applyTouchPinch, touchPinchApplyDelayMs);
          } else applyTouchPinch();
        } else if (type === "touchEnd" || type === "touchCancel") {
          target.pinch = null;
        }
      }
    } else if (method === "Input.insertText") {
      // Replaces the field selection — or, with a composition
      // open, the provisional composition range (CDP insertText
      // commits the composition; it does not append after it).
      if (fieldState) {
        const comp = fieldState.composition;
        const a = comp ? comp.start
          : (fieldState.selectionStart ?? fieldState.value.length);
        const b = comp ? comp.end
          : (fieldState.selectionEnd ?? a);
        fieldState.composition = null;
        fieldState.value = fieldState.value.slice(0, a)
          + (params.text || "") + fieldState.value.slice(b);
        fieldState.selectionStart = a + (params.text || "").length;
        fieldState.selectionEnd = fieldState.selectionStart;
      }
    } else if (method === "Input.imeSetComposition") {
      if (fieldState) {
        const a = params.replacementStart
          ?? fieldState.selectionStart ?? fieldState.value.length;
        const b = params.replacementEnd
          ?? fieldState.selectionEnd ?? a;
        fieldState.value = fieldState.value.slice(0, a)
          + (params.text || "") + fieldState.value.slice(b);
        fieldState.selectionStart = a + (params.selectionStart || 0);
        fieldState.selectionEnd = a + (params.selectionEnd || 0);
        fieldState.composition = params.text
          ? { start: a, end: a + params.text.length } : null;
      }
    } else if (method === "Input.dispatchKeyEvent") {
      if (fieldState && params.type === "keyDown"
          && (params.key === "Backspace" || params.key === "Delete")) {
        let a = fieldState.selectionStart ?? fieldState.value.length;
        let b = fieldState.selectionEnd ?? a;
        if (a === b) {
          if (params.key === "Backspace" && a > 0) a -= 1;
          if (params.key === "Delete"
              && b < fieldState.value.length) b += 1;
        }
        fieldState.value = fieldState.value.slice(0, a)
          + fieldState.value.slice(b);
        fieldState.selectionStart = a;
        fieldState.selectionEnd = a;
      }
    } else if (method === "Page.captureScreenshot") {
      result = { data: "AAAA" };
    } else if (method === "Fetch.enable") {
      target.fetchEnabled = true;
    } else if (method === "Fetch.continueRequest") {
      const resolve = pausedRequests.get(params.requestId);
      if (resolve) { pausedRequests.delete(params.requestId); resolve("continued"); }
    } else if (method === "Fetch.failRequest") {
      const resolve = pausedRequests.get(params.requestId);
      if (resolve) { pausedRequests.delete(params.requestId); resolve("failed"); }
    }
    if (id !== undefined) {
      const reply = error ? { id, error } : { id, result };
      // A flattened session's replies carry its sessionId, like real
      // Chrome — the relay routes the reply back by it, so a reply
      // without it would never resolve the sender's promise.
      if (msg.sessionId) reply.sessionId = msg.sessionId;
      if (cdpReplyDelayMs > 0) {
        setTimeout(() => sendToTarget(target, reply), cdpReplyDelayMs);
      } else {
        sendToTarget(target, reply);
      }
    }
  }

  // Browser-level CDP (remote/Notte mode): one socket per browser.
  // Speaks the Target domain and routes flattened-session messages
  // (those carrying a sessionId) to the target's handler, which
  // answers on this same socket.
  function handleBrowserMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const { id, method, params } = msg;
    if (msg.sessionId) {
      const targetId = sessionTargets.get(msg.sessionId);
      const target = targetId && targets.get(targetId);
      if (!target) {
        ws.send(JSON.stringify({ id, sessionId: msg.sessionId,
          error: { code: -32602, message: "No session with the given id" } }));
        return;
      }
      handleCdpMessage(target, raw);
      return;
    }
    calls.push({ target: (params && params.targetId) || null, method,
      params: params || {}, sessionId: null });
    let result = {};
    let error = null;
    if (method === "Browser.getWindowForTarget") {
      const t = targets.get(params && params.targetId);
      if (!t) {
        error = { code: -32602, message: "No target with the given id" };
      } else {
        lastWindowTargetId = t.id;
        const g = t.geometry || HEADLESS_GEOMETRY;
        result = { windowId: 1, bounds: {
          left: 0, top: 0, width: g.outerWidth, height: g.outerHeight,
          windowState: "normal",
        } };
      }
    } else if (method === "Browser.setWindowBounds") {
      const t = targets.get(lastWindowTargetId);
      const b = (params && params.bounds) || {};
      if (t && Number.isFinite(b.width) && Number.isFinite(b.height)) {
        const g = t.geometry || (t.geometry = { ...HEADLESS_GEOMETRY });
        const chromeW = g.outerWidth - g.innerWidth;
        const chromeH = g.outerHeight - g.innerHeight;
        g.outerWidth = b.width;
        g.outerHeight = b.height;
        if (!windowResizeStuck) {
          g.innerWidth = b.width - chromeW;
          g.innerHeight = b.height - chromeH;
        }
      }
      result = {};
    } else if (method === "Target.createTarget") {
      createTargetCalls++;
      // Like the local PUT quirk, the URL in the call is ignored: the
      // target starts blank and the relay navigates it with CDP.
      const targetId = crypto.randomUUID();
      const target = {
        id: targetId, url: "about:blank", title: "", ws: null,
        browserWs: null, sessionId: null, screencastOn: false,
        fetchEnabled: false, pageScale: 1, pinch: null,
        scrollX: 0, scrollY: 0, visX: 0, visY: 0,
        maxScrollX: Infinity, maxScrollY: Infinity,
        readyState: initialReadyState(),
        history: [newHistoryEntry("about:blank")], historyIndex: 0,
        geometry: { ...geometryTemplate },
      };
      targets.set(targetId, target);
      armReadyState(target);
      result = { targetId };
    } else if (method === "Target.attachToTarget") {
      attachCalls++;
      const target = targets.get(params && params.targetId);
      if (!target) {
        error = { code: -32602, message: "No target with the given id" };
      } else {
        const sessionId = `remote-session-${++browserSessionSeq}`;
        target.sessionId = sessionId;
        target.browserWs = ws;
        sessionTargets.set(sessionId, target.id);
        result = { sessionId };
      }
    } else if (method === "Target.detachFromTarget") {
      detachCalls++;
      const targetId = sessionTargets.get(params && params.sessionId);
      if (targetId) {
        const target = targets.get(targetId);
        if (target) { target.sessionId = null; target.browserWs = null; }
        sessionTargets.delete(params.sessionId);
      }
      result = {};
    } else if (method === "Target.closeTarget") {
      closeTargetCalls++;
      const target = targets.get(params && params.targetId);
      if (target) {
        if (target.sessionId) sessionTargets.delete(target.sessionId);
        targets.delete(params.targetId);
      }
      result = { success: true };
    } else if (method === "Target.getTargets") {
      result = { targetInfos: [...targets.values()].map((t) => ({
        targetId: t.id, type: "page", title: t.title, url: t.url,
      })) };
    } else if (method === "Target.setDiscoverTargets") {
      // Target discovery: the relay turns this on so a page that
      // opens a tab itself (target=_blank / window.open, e.g. an
      // ad) is reported as Target.targetCreated instead of leaving
      // the relay driving a backgrounded tab. The flag is per
      // socket: each discovering socket gets the events.
      ws.discoverTargets = !!(params && params.discover);
      result = {};
    } else if (method) {
      unroutedTargetCalls++;
      error = { code: -32601, message: `'${method}' wasn't found` };
    }
    if (id !== undefined && ws.readyState === 1) {
      ws.send(JSON.stringify(error ? { id, error } : { id, result }));
    }
  }

  // A page opens a tab itself (target=_blank / window.open): Chrome
  // creates the target with the opener set and reports it as
  // Target.targetCreated on every discovering browser socket. The
  // relay must attach it, start its screencast and make it active
  // — otherwise input keeps going to the backgrounded opener tab.
  // Returns the new target id.
  function createPageTarget({ openerId = null, url = "about:blank" } = {}) {
    const id = crypto.randomUUID();
    targets.set(id, {
      id, url, title: titleFor(url), ws: null, screencastOn: false,
      pageScale: 1, pinch: null, scrollX: 0, scrollY: 0, visX: 0, visY: 0,
      maxScrollX: Infinity, maxScrollY: Infinity,
      readyState: "complete",
      history: [newHistoryEntry("about:blank")], historyIndex: 0,
      geometry: { ...geometryTemplate },
    });
    const targetInfo = {
      targetId: id, type: "page", title: titleFor(url), url,
      ...(openerId ? { openerId } : {}),
    };
    for (const ws of browserSockets) {
      if (ws.discoverTargets && ws.readyState === 1) {
        ws.send(JSON.stringify({
          method: "Target.targetCreated", params: { targetInfo } }));
      }
    }
    return id;
  }

  // A page closes a tab it opened (window.close, or the user
  // closes it in the browser): Chrome reports Target.targetDestroyed
  // and the target's own socket drops. The relay must drop the tab
  // from its list and fall back to another tab — not kill the
  // session (the row-3 teardown is for a dead Chrome, not a dead
  // tab).
  function destroyPageTarget(targetId) {
    const target = targets.get(targetId);
    if (!target) return false;
    if (target.sessionId) sessionTargets.delete(target.sessionId);
    targets.delete(targetId);
    if (target.ws) {
      try { target.ws.terminate(); } catch { /* already closed */ }
    }
    for (const ws of browserSockets) {
      if (ws.discoverTargets && ws.readyState === 1) {
        ws.send(JSON.stringify({
          method: "Target.targetDestroyed", params: { targetId } }));
      }
    }
    return true;
  }

  function emitFrame(targetId, dataLen) {
    const target = targets.get(targetId);
    if (!target || !targetSocketOpen(target)) return;
    sendToTarget(target, {
      method: "Page.screencastFrame",
      params: { sessionId: "fake-session", data: "A".repeat(dataLen || 4) },
    });
  }

  // A link tapped on the page: Chrome navigates by itself, so the
  // relay hears it as a main-frame Page.frameNavigated event, not as
  // a navigate call. Update the tab's URL + history the same way a
  // real navigation would, then emit the event. The new page loads
  // at scale 1; the old page's scale is kept in its history entry
  // (bfcache) for a later back. If the tab is ALREADY at this URL
  // (a relay-initiated Page.navigate just landed there), only emit
  // the event — pushing another entry would duplicate the history
  // and break a later back.
  function emitNavigation(targetId, url) {
    const target = targets.get(targetId);
    if (!target || !targetSocketOpen(target)) return;
    if (target.url !== url) {
      saveCurrentScale(target);
      target.url = url;
      target.title = titleFor(url);
      target.pageScale = 1;
      target.pinch = null;
      target.history = target.history.slice(0, target.historyIndex + 1);
      target.history.push(newHistoryEntry(url));
      target.historyIndex = target.history.length - 1;
    }
    sendToTarget(target, {
      method: "Page.frameNavigated",
      params: { frame: { id: `frame-${target.id}`, url } },
    });
  }

  function emitFrameToAll() {
    for (const target of targets.values()) {
      if (target.screencastOn) emitFrame(target.id);
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        Browser: "FakeChrome/158.0",
        webSocketDebuggerUrl:
          `ws://127.0.0.1:${server.address().port}/devtools/browser`,
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([...targets.values()].map((t) => ({
        id: t.id,
        type: "page",
        url: t.url,
        title: t.title,
        webSocketDebuggerUrl:
          `ws://127.0.0.1:${server.address().port}/devtools/page/${t.id}`,
      }))));
      return;
    }
    if (req.method === "PUT" && url.pathname === "/json/new") {
      jsonNewCalls++;
      // Drain the body, then ignore it: like Chrome 158, the URL in
      // the PUT body does not reach the new tab.
      req.resume();
      req.on("end", () => {
        const id = crypto.randomUUID();
        targets.set(id, {
          id, url: "about:blank", title: "", ws: null, screencastOn: false,
          pageScale: 1, pinch: null, scrollX: 0, scrollY: 0, visX: 0, visY: 0,
          maxScrollX: Infinity, maxScrollY: Infinity,
          readyState: "complete",
          // Real Chrome keeps the initial about:blank as a history
          // entry: a fresh tab's history is [about:blank], and the
          // first navigation appends after it — it is not replaced,
          // so back from the first real page must skip it, not land
          // on it.
          history: [newHistoryEntry("about:blank")], historyIndex: 0,
          geometry: { ...geometryTemplate },
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id,
          type: "page",
          url: "about:blank",
          webSocketDebuggerUrl:
            `ws://127.0.0.1:${server.address().port}/devtools/page/${id}`,
        }));
      });
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/json/close/")) {
      const id = url.pathname.replace("/json/close/", "");
      targets.delete(id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/devtools/browser") {
      // Browser-level CDP (remote/Notte mode): one socket per browser.
      wss.handleUpgrade(req, socket, head, (ws) => {
        browserSockets.add(ws);
        ws.on("message", (raw) => handleBrowserMessage(ws, raw));
        ws.on("close", () => {
          browserSockets.delete(ws);
          // A dropped browser socket detaches its sessions.
          for (const [sid, tid] of [...sessionTargets.entries()]) {
            const t = targets.get(tid);
            if (t && t.browserWs === ws) {
              t.sessionId = null;
              t.browserWs = null;
              sessionTargets.delete(sid);
            }
          }
        });
      });
      return;
    }
    const m = url.pathname.match(/^\/devtools\/page\/(.+)$/);
    if (!m || !targets.has(m[1])) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const target = targets.get(m[1]);
      target.ws = ws;
      ws.on("message", (raw) => handleCdpMessage(target, raw));
      ws.on("close", () => { if (target.ws === ws) target.ws = null; });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    port,
    browserUrl: `ws://127.0.0.1:${port}/devtools/browser`,
    calls,
    navigations,
    touchEvents,
    taps,
    touchProtocolViolations,
    get startScreencastCalls() { return startScreencastCalls; },
    get stopScreencastCalls() { return stopScreencastCalls; },
    get jsonNewCalls() { return jsonNewCalls; },
    get createTargetCalls() { return createTargetCalls; },
    get attachCalls() { return attachCalls; },
    get detachCalls() { return detachCalls; },
    get closeTargetCalls() { return closeTargetCalls; },
    get unroutedTargetCalls() { return unroutedTargetCalls; },
    get targets() { return targets; },
    // Row 65: model a page's scrollable range (a short form page
    // cannot scroll: max 0, 0; a tall page usually cannot scroll
    // sideways: maxX 0, maxY large). scrollBy clamps to it.
    setScrollLimits(targetId, maxScrollX, maxScrollY) {
      const t = targets.get(targetId);
      if (!t) return;
      t.maxScrollX = maxScrollX;
      t.maxScrollY = maxScrollY;
    },
    // Row 65: the page point currently under a frame point
    // (fx, fy): layout scroll + visual offset + frame / scale.
    // A zoom keeps its anchor when this point does not move.
    pagePointUnder(targetId, fx, fy) {
      const t = targets.get(targetId);
      if (!t) return null;
      return {
        x: t.scrollX + (t.visX || 0) + fx / t.pageScale,
        y: t.scrollY + (t.visY || 0) + fy / t.pageScale,
      };
    },
    armFailNextNavigate() { failNextNavigate = true; },
    armFailNavigations(n) { failNavigateCount = n; },
    // Row 66: hang the next n synthesised pinch gestures (no reply,
    // no scale change) and fail the next n visualViewport.scale
    // reads (CDP error, so readPageScale returns null).
    hangNextPinchGesture(n = 1) { hangPinchGestureCount += n; },
    failNextScaleRead(n = 1) { failScaleReadCount += n; },
    setActiveElementIsTextField(v) { activeElementIsTextField = Boolean(v); },
    // Row 75: set/read the focused field's value + selection.
    setFieldState(v) {
      fieldState = v ? {
        field: "INPUT", inputType: "text", password: false,
        value: "", selectionStart: 0, selectionEnd: 0, ...v,
      } : null;
    },
    getFieldState() { return fieldState ? { ...fieldState } : null; },
    // Row 73: switch the fresh-tab probe / geometry shape.
    setBrowserProbe(v) { probeTemplate = { ...HEADLESS_PROBE, ...v }; },
    setGeometry(v) { geometryTemplate = { ...HEADLESS_GEOMETRY, ...v }; },
    setWindowResizeStuck(v) { windowResizeStuck = Boolean(v); },
    setMetricsOverrideReject(v) { metricsOverrideReject = Boolean(v); },
    resetProbeAndGeometry() {
      probeTemplate = { ...HEADLESS_PROBE };
      geometryTemplate = { ...HEADLESS_GEOMETRY };
      windowResizeStuck = false;
      metricsOverrideReject = false;
    },
    emitInPageRequest,
    emitFrame,
    emitFrameToAll,
    emitNavigation,
    // Chrome's touch state on a tab: the point ids currently down.
    // A phantom point that was never ended stays here — and an
    // empty touchEnd/touchCancel clears it.
    activeTouchIds(targetId) {
      const t = targets.get(targetId);
      return t && t.activeTouchIds ? [...t.activeTouchIds] : [];
    },
    createPageTarget,
    destroyPageTarget,
    // Row 3: simulate the browser going away mid-session. terminate()
    // is abrupt (like a killed Chrome), not a graceful close.
    dropBrowserSockets() {
      for (const ws of [...browserSockets]) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
    },
    dropTargetSocket(targetId) {
      const target = targets.get(targetId);
      if (target && target.ws) {
        try { target.ws.terminate(); } catch { /* ignore */ }
      }
    },
    async close() {
      for (const target of targets.values()) {
        try { target.ws && target.ws.close(); } catch { /* ignore */ }
      }
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
