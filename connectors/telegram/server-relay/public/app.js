// WebApp client for the live browser (Muse Telegram skill).
//
// - Opens a WebSocket to the relay with the session id + token from the
//   page URL (?s=<session id>&t=<token>).
// - Shows live JPEG frames in the <img>.
// - Mouse, wheel and keyboard input go straight to the relay over the
//   socket and from there to the browser via CDP. Typing (including
//   passwords) never goes through the Telegram chat.
// - Any input takes control for the user; the bottom button is a
//   toggle — "back to Muse" when you hold control, "back to manual
//   control" when Muse holds it — and also tells the agent through
//   Telegram.WebApp.sendData('control:muse').
// - Closing this page does NOT close the session: reopening the same URL
//   (same session id + token) reconnects to the same browser. The ☰
//   menu's "close browser" does close it for real.
(function () {
  "use strict";

  var tg = (window.Telegram && window.Telegram.WebApp) || null;
  if (tg) {
    try { tg.ready(); tg.expand(); } catch (e) { /* older client */ }
    try { if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch (e) { /* ignore */ }
  }

  var params = new URLSearchParams(location.search);
  var sessionId = params.get("s") || "";
  var token = params.get("t") || "";

  var frame = document.getElementById("frame");
  var hint = document.getElementById("hint");
  var stateEl = document.getElementById("state");
  var whoEl = document.getElementById("who");
  var kbd = document.getElementById("kbd");
  var btnKbd = document.getElementById("btn-kbd");
  var btnMuse = document.getElementById("btn-muse");
  var btnReconnect = document.getElementById("btn-reconnect");
  var btnBack = document.getElementById("btn-back");
  var btnReload = document.getElementById("btn-reload");
  var btnMenu = document.getElementById("btn-menu");
  var menu = document.getElementById("menu");
  var menuOpen = document.getElementById("menu-open");
  var menuReconnect = document.getElementById("menu-reconnect");
  var menuClose = document.getElementById("menu-close");
  var addr = document.getElementById("addr");
  var addrForm = document.getElementById("addr-form");
  var kbdField = "INPUT"; // kind of page field the keyboard is typing into
  var tabsEl = document.getElementById("tabs");
  var currentUrl = "";
  var tabs = [];

  // Tab strip, Chrome style: one button per tab (title + close ×)
  // plus a ＋ for a new tab. The relay sends the list with every
  // state message and after every tab change.
  function renderTabs() {
    tabsEl.innerHTML = "";
    tabs.forEach(function (t) {
      var el = document.createElement("div");
      el.className = "tab" + (t.active ? " active" : "");
      var label = document.createElement("span");
      label.className = "t";
      label.textContent = t.title
        || (t.url && t.url !== "about:blank" ? t.url : "تب جدید");
      el.appendChild(label);
      var x = document.createElement("button");
      x.className = "x";
      x.type = "button";
      x.textContent = "×";
      x.addEventListener("click", function (ev) {
        ev.stopPropagation();
        send({ type: "tab-close", tabId: t.id });
      });
      el.appendChild(x);
      el.addEventListener("click", function () {
        if (!t.active) send({ type: "tab-activate", tabId: t.id });
      });
      tabsEl.appendChild(el);
    });
    var plus = document.createElement("button");
    plus.className = "newtab";
    plus.type = "button";
    plus.textContent = "＋";
    plus.addEventListener("click", function () {
      send({ type: "tab-new" });
    });
    tabsEl.appendChild(plus);
  }

  var ws = null;
  var retries = 0;
  var connected = false;
  var control = "muse";
  var closedByUser = false;

  function setStatus(text, cls) {
    stateEl.innerHTML = '<span class="dot ' + (cls || "") + '"></span>' + text;
  }

  function setWho() {
    whoEl.textContent = control === "user"
      ? "کنترل دست توست" : "کنترل دست میوز است";
  }

  // The bottom button is a toggle, driven by the state message: when
  // you hold control it offers to hand control to Muse, and when
  // Muse holds it, it offers to take control back for you.
  function setControlUI() {
    setWho();
    btnMuse.textContent = control === "user"
      ? "↩️ برگردان به میوز" : "✋ برگردان به کنترل دستی";
  }

  function viewPoint(ev) {
    // Map a pointer position on the <img> to the 1280x900 browser viewport.
    // The frame's own aspect is the truth about the viewport's aspect:
    // a remote Chrome may report a different viewport than 1280x900
    // (observed 1365x681 on Notte, so the frame is 720x359, not
    // 720x506), and a hardcoded 1280:900 content box then maps every
    // tap off-target. Derive the content box from the frame's natural
    // size instead. The output coordinate space stays 1280x900 (the
    // relay clamps there) — only the aspect comes from the frame. The
    // relay also forces every tab to 1280x900 now, so the natural size
    // is normally 720x506 and this is exact; before the first frame
    // loads the natural size is 0, so fall back to 1280x900.
    var r = frame.getBoundingClientRect();
    var vw = frame.naturalWidth || 1280;
    var vh = frame.naturalHeight || 900;
    // The frame is a uniform downscale of the viewport, displayed
    // with object-fit: contain inside the element box.
    var s = Math.min(r.width / vw, r.height / vh);
    var w = vw * s;
    var h = vh * s;
    var ox = r.left + (r.width - w) / 2;
    var oy = r.top + (r.height - h) / 2;
    // Viewport px per screen px, per axis (equal when the frame aspect
    // is 1280:900, as it is once the viewport override applies).
    var scaleX = 1280 / (vw * s);
    var scaleY = 900 / (vh * s);
    return {
      x: Math.round((ev.clientX - ox) * scaleX),
      y: Math.round((ev.clientY - oy) * scaleY),
      // The touch lift is vertical, so it uses the Y scale.
      scale: scaleY,
    };
  }

  // A finger tap lands a little below where the eye aims: the contact
  // patch of a fingertip sits below the aimed point on the glass, and
  // the WebView reports the patch centre. Lift touch points up in
  // screen space before mapping, so a tap lands where the finger
  // points. Mouse pointers are precise and get no lift.
  var TOUCH_LIFT_SCREEN_PX = 10;

  function touchPoint(ev) {
    var p = viewPoint(ev);
    p.y = Math.max(0,
      p.y - Math.round(TOUCH_LIFT_SCREEN_PX * p.scale));
    return p;
  }

  // Outbound queue: input sent while the socket is down (still
  // connecting, or between a drop and the retry) used to vanish
  // silently, and a gesture that started before the drop died on
  // the reconnect. Queue it instead and flush on open, in order.
  // Moves are superseded by newer ones, so when the queue is full
  // the oldest move goes first — a start, end, key or command is
  // never dropped to make room for a move.
  var sendQueue = [];
  var SEND_QUEUE_MAX = 50;

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
      return;
    }
    if (sendQueue.length >= SEND_QUEUE_MAX) {
      for (var i = 0; i < sendQueue.length; i++) {
        var m = sendQueue[i];
        if ((m.type === "touch" && m.kind === "touchMove")
            || (m.type === "mouse" && m.kind === "mouseMoved")) {
          sendQueue.splice(i, 1);
          break;
        }
      }
      // No move in the queue at all: drop the oldest entry rather
      // than grow without bound.
      if (sendQueue.length >= SEND_QUEUE_MAX) sendQueue.shift();
    }
    sendQueue.push(obj);
  }

  function flushSendQueue() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    var queued = sendQueue;
    sendQueue = [];
    for (var i = 0; i < queued.length; i++) {
      ws.send(JSON.stringify(queued[i]));
    }
  }

  // Re-start every touch still down after a (re)connect: the touch
  // reached Chrome on the old socket, so cancel that stale touch and
  // start it again at its current position — the gesture continues
  // instead of dying until the user lifts and re-touches. The
  // pointers stay in the map, so a later pointermove/pointerup works
  // normally. (The old code cancelled the pointers and dropped them
  // from the map, so the next pointermove was ignored because the
  // pointer was unknown.) The pinch preview is untouched: the
  // fingers never left the glass, so the zoom already applied stays
  // and the next move scales from the original pinch start.
  function restartPointers() {
    // No finger down: no pinch can be live, so a stale preview
    // transform (from a pinch that ended while the socket was down)
    // is cleared — this is what the old onopen cancel did.
    if (activePointers.size === 0) { clearPinchPreview(); return; }
    var points = touchPoints();
    activePointers.forEach(function (p, id) {
      send({ type: "touch", kind: "touchCancel",
        points: [{ id: id, x: p.x, y: p.y }] });
    });
    send({ type: "touch", kind: "touchStart", points: points });
  }

  function connect() {
    // Never open a second socket while one is open or connecting:
    // the backoff retry and the return-to-page reconnect both call
    // here, and a duplicate socket would fight over the status line.
    if (ws && (ws.readyState === WebSocket.OPEN
        || ws.readyState === WebSocket.CONNECTING)) return;
    if (!sessionId || !token) {
      hint.textContent = "لینک مرورگر ناقص است — دوباره از ربات بازش کن.";
      setStatus("خطا", "");
      return;
    }
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    var url = proto + "//" + location.host + "/ws?s="
      + encodeURIComponent(sessionId) + "&t=" + encodeURIComponent(token);
    var sock = new WebSocket(url);
    ws = sock;
    setStatus("در حال وصل شدن…", "");

    sock.onopen = function () {
      connected = true;
      retries = 0;
      hint.style.display = "none";
      setStatus("وصل شد", "on");
      // Prove to the relay that Telegram really opened this page, for
      // this account — only when the relay has initData binding on.
      // initData travels inside the socket message, never in the URL,
      // so it stays out of logs. It goes first: until it is verified
      // the relay ignores everything else.
      if (tg && tg.initData) send({ type: "init", initData: tg.initData });
      // Input queued while the socket was down goes now, in order.
      flushSendQueue();
      // A finger still down when the socket comes back keeps working:
      // re-start it in Chrome at its current position.
      restartPointers();
    };

    sock.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "frame" && msg.data) {
        frame.src = "data:image/jpeg;base64," + msg.data;
      } else if (msg.type === "show-keyboard") {
        // The relay checked the page: the tap focused a writable
        // field, so open the keyboard. Taps elsewhere never do this.
        kbdField = msg.field || "INPUT";
        kbd.focus();
      } else if (msg.type === "hide-keyboard") {
        // The tap did not focus a writable field: dismiss the phone
        // keyboard, so the next taps land on the page instead of a
        // keyboard that stays open and eats them.
        kbdField = "";
        kbd.blur();
      } else if (msg.type === "browser-closed") {
        // The browser was closed (from the menu, or by Muse): show
        // it and stop reconnecting — the socket close that follows
        // is expected, not a drop.
        closedByUser = true;
        sendQueue = []; // queued input is moot once the browser is closed
        hint.textContent = "مرورگر بسته شد ✅";
        hint.style.display = "flex";
        setStatus("بسته شد", "");
      } else if (msg.type === "state") {
        control = msg.control || control;
        setControlUI();
        setStatus(connected ? "وصل شد" : "قطع شد", connected ? "on" : "user");
        // Grey the back button out when there is no history to go
        // back to, instead of a dead tap with no feedback.
        if (typeof msg.canGoBack === "boolean") {
          btnBack.disabled = !msg.canGoBack;
        }
        if (typeof msg.url === "string") {
          currentUrl = msg.url;
          // Do not clobber text the user is typing right now.
          if (document.activeElement !== addr) addr.value = msg.url;
        }
        if (Array.isArray(msg.tabs)) {
          tabs = msg.tabs;
          renderTabs();
        }
      }
    };

    sock.onclose = function (ev) {
      // A stale socket (replaced by a newer connect) must not touch
      // the status line or schedule a retry for the live socket.
      if (ws !== sock) return;
      // The browser was closed on purpose: nothing to retry.
      if (closedByUser) return;
      connected = false;
      setStatus("قطع شد", "");
      hint.style.display = "flex";
      if (ev && ev.code === 4401) {
        // Bad/expired token or failed Telegram check: retrying the same
        // link will not help — reopen from the bot for a fresh one.
        hint.textContent = "نشست منقضی شده یا تایید نشد — دوباره از ربات بازش کن.";
        return;
      }
      hint.textContent = "وصل قطع شد — مرورگر باز مانده است. «وصل دوباره» را بزن.";
      // Keep retrying with backoff capped at 30s: a dropped socket
      // (Cloudflare idle close, edge restart) must reopen on its own
      // onto the same session. A 4401 close is handled above and never
      // reaches here — retrying it would be pointless.
      retries++;
      setTimeout(connect, Math.min(2000 * retries, 30000));
    };

    sock.onerror = function () {
      try { sock.close(); } catch (e) { /* ignore */ }
    };
  }

  var view = document.getElementById("view");

  // Touch pointers become CDP touch events (a mouse drag does not
  // scroll a page on a phone, and pinch-zoom needs real touches);
  // mouse pointers keep the mouse path. touchStart/touchMove carry
  // every point currently down; touchEnd/touchCancel carry only the
  // point that left the screen.
  var activePointers = new Map();

  // Pinch prediction: a touchMove carries every point down, but only
  // the moving finger is fresh — the other finger's last event is up
  // to 33ms old (the move throttle below), so the pinch distance
  // Chrome sees mixes fresh + stale and the zoom jitters. When two
  // or more fingers are down, predict each point's current position
  // from its last two samples: a still finger has ~zero velocity, so
  // its prediction is just its position, and a finger whose event
  // was throttled is extrapolated to about where it is now. The
  // prediction is capped at a few pixels, so a wrong guess can never
  // yank the gesture. The relay damps what is left (see dampPinch
  // in server.js) — this is the first half, the relay the guarantee.
  var PINCH_PREDICT_MAX_PX = 12;
  var PINCH_PREDICT_MAX_AGE_MS = 100;

  function predictedPoints(now) {
    var points = [];
    activePointers.forEach(function (p, id) {
      var x = p.x, y = p.y;
      if (p.pat !== undefined && p.at > p.pat
          && now - p.at <= PINCH_PREDICT_MAX_AGE_MS) {
        var dt = p.at - p.pat;
        var dx = (p.x - p.px) / dt * (now - p.at);
        var dy = (p.y - p.py) / dt * (now - p.at);
        var len = Math.sqrt(dx * dx + dy * dy);
        if (len > PINCH_PREDICT_MAX_PX) {
          dx *= PINCH_PREDICT_MAX_PX / len;
          dy *= PINCH_PREDICT_MAX_PX / len;
        }
        x = Math.round(p.x + dx);
        y = Math.round(p.y + dy);
      }
      points.push({ id: id, x: x, y: y });
    });
    return points;
  }

  function touchPoints() {
    if (activePointers.size >= 2) return predictedPoints(Date.now());
    var points = [];
    activePointers.forEach(function (p, id) {
      points.push({ id: id, x: p.x, y: p.y });
    });
    return points;
  }

  // Instant pinch preview: the zoom Chrome applies only shows up
  // after the full round trip (touch -> relay -> Chrome -> frame),
  // so without feedback the user overshoots and the zoom jumps.
  // While two fingers are down, scale the displayed frame around
  // the pinch centroid by the distance ratio — the picture follows
  // the fingers at once, and Chrome's real zoom catches up behind
  // it. The scale is smoothed, so a jittery sample cannot wobble
  // the picture. The transform is cleared the moment the pinch
  // ends, so the next real frame shows the true zoom.
  var pinchPreview = null; // { dist, smooth } or null

  function pinchScreenGeometry() {
    var pts = [];
    activePointers.forEach(function (p) { pts.push(p); });
    if (pts.length < 2) return null;
    return {
      dist: Math.hypot(pts[0].sx - pts[1].sx, pts[0].sy - pts[1].sy),
      cx: (pts[0].sx + pts[1].sx) / 2,
      cy: (pts[0].sy + pts[1].sy) / 2,
    };
  }

  function updatePinchPreview() {
    var g = pinchScreenGeometry();
    if (!g || g.dist <= 0) { clearPinchPreview(); return; }
    if (!pinchPreview) pinchPreview = { dist: g.dist, smooth: 1 };
    var scale = Math.max(0.4, Math.min(3.5, g.dist / pinchPreview.dist));
    pinchPreview.smooth = pinchPreview.smooth * 0.4 + scale * 0.6;
    var r = frame.getBoundingClientRect();
    frame.style.transformOrigin =
      (g.cx - r.left) + "px " + (g.cy - r.top) + "px";
    frame.style.transform = "scale(" + pinchPreview.smooth.toFixed(3) + ")";
  }

  function clearPinchPreview() {
    pinchPreview = null;
    frame.style.transform = "";
    frame.style.transformOrigin = "";
  }

  // A pointer whose up was lost (capture lost, socket dropped, page
  // hidden mid-touch) stays in the map and turns the next scroll into
  // a two-point pinch — Chrome zooms instead of scrolling. Pointers
  // carry a last-seen time; a new touch purges ones idle >10s (a real
  // pinch starts both fingers within a second or two), and a lost
  // capture, a hidden page or a reconnect cancels everything outright
  // so Chrome's touch state matches ours.
  var POINTER_STALE_MS = 10000;

  function cancelPointer(id, p) {
    activePointers.delete(id);
    send({ type: "touch", kind: "touchCancel",
      points: [{ id: id, x: p.x, y: p.y }] });
  }

  function cancelAllPointers() {
    activePointers.forEach(function (p, id) { cancelPointer(id, p); });
    clearPinchPreview();
  }

  function purgeStalePointers() {
    var now = Date.now();
    activePointers.forEach(function (p, id) {
      if (now - p.at > POINTER_STALE_MS) cancelPointer(id, p);
    });
  }

  view.addEventListener("pointerdown", function (ev) {
    ev.preventDefault();
    closeMenu();
    var p = ev.pointerType === "touch" ? touchPoint(ev) : viewPoint(ev);
    if (ev.pointerType === "touch") {
      purgeStalePointers();
      // Screen position rides along for the pinch preview (the
      // viewport x/y above is what Chrome gets); px/py/pat are the
      // previous sample, for the pinch prediction.
      p.sx = ev.clientX; p.sy = ev.clientY;
      p.px = p.x; p.py = p.y;
      p.at = Date.now(); p.pat = p.at;
      activePointers.set(ev.pointerId, p);
      try { view.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      send({ type: "touch", kind: "touchStart", points: touchPoints() });
      if (activePointers.size >= 2) updatePinchPreview();
    } else {
      send({ type: "mouse", kind: "mousePressed", x: p.x, y: p.y, button: "left" });
    }
  });
  view.addEventListener("pointerup", function (ev) {
    var p = ev.pointerType === "touch" ? touchPoint(ev) : viewPoint(ev);
    if (ev.pointerType === "touch") {
      if (!activePointers.has(ev.pointerId)) return;
      activePointers.delete(ev.pointerId);
      send({ type: "touch", kind: "touchEnd",
        points: [{ id: ev.pointerId, x: p.x, y: p.y }] });
      if (activePointers.size < 2) clearPinchPreview();
    } else {
      send({ type: "mouse", kind: "mouseReleased", x: p.x, y: p.y, button: "left" });
    }
  });
  view.addEventListener("pointercancel", function (ev) {
    if (ev.pointerType === "touch" && activePointers.has(ev.pointerId)) {
      var p = touchPoint(ev);
      activePointers.delete(ev.pointerId);
      send({ type: "touch", kind: "touchCancel",
        points: [{ id: ev.pointerId, x: p.x, y: p.y }] });
      if (activePointers.size < 2) clearPinchPreview();
    }
  });
  view.addEventListener("lostpointercapture", function (ev) {
    // Capture can be lost without a pointerup/pointercancel (the
    // browser takes the gesture, an interruption) — without this the
    // pointer lingers and the next scroll pinches.
    if (ev.pointerType === "touch" && activePointers.has(ev.pointerId)) {
      cancelPointer(ev.pointerId, activePointers.get(ev.pointerId));
      if (activePointers.size < 2) clearPinchPreview();
    }
  });
  var lastMove = 0;
  view.addEventListener("pointermove", function (ev) {
    var t = Date.now();
    if (t - lastMove < 33) return;
    lastMove = t;
    var p = ev.pointerType === "touch" ? touchPoint(ev) : viewPoint(ev);
    if (ev.pointerType === "touch") {
      if (!activePointers.has(ev.pointerId)) return;
      var old = activePointers.get(ev.pointerId);
      p.px = old.x; p.py = old.y; p.pat = old.at;
      p.sx = ev.clientX; p.sy = ev.clientY;
      p.at = Date.now();
      activePointers.set(ev.pointerId, p);
      send({ type: "touch", kind: "touchMove", points: touchPoints() });
      if (activePointers.size >= 2) updatePinchPreview();
    } else {
      send({ type: "mouse", kind: "mouseMoved", x: p.x, y: p.y, button: "none" });
    }
  });
  view.addEventListener("wheel", function (ev) {
    ev.preventDefault();
    var p = viewPoint(ev);
    send({ type: "wheel", x: p.x, y: p.y, deltaX: ev.deltaX, deltaY: ev.deltaY });
  }, { passive: false });

  // Typing: the hidden input feeds the phone keyboard. `input` carries the
  // typed text (mobile keyboards often report key "Unidentified"); keydown
  // carries Enter/Backspace/arrows.
  kbd.addEventListener("input", function () {
    var text = kbd.value;
    kbd.value = "";
    if (text) send({ type: "text", text: text });
  });
  kbd.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" || ev.key === "Backspace" || ev.key === "Escape"
        || ev.key === "Tab" || ev.key.indexOf("Arrow") === 0) {
      ev.preventDefault();
      send({ type: "key", key: ev.key, code: ev.code || ev.key });
      // Enter submits a single-line field (search box): dismiss the
      // keyboard like a real browser. In a multi-line field Enter is
      // a newline and the keyboard stays.
      if (ev.key === "Enter" && kbdField !== "TEXTAREA"
          && kbdField !== "EDITABLE") kbd.blur();
    }
  });
  document.addEventListener("keydown", function (ev) {
    if (document.activeElement === kbd) return;
    if (document.activeElement === addr) return;
    if (ev.key === "Enter" || ev.key === "Escape" || ev.key === "Tab"
        || ev.key.indexOf("Arrow") === 0) {
      send({ type: "key", key: ev.key, code: ev.code || ev.key });
    }
  });

  btnKbd.addEventListener("click", function () { kbd.focus(); });

  // Browser controls, like the buttons on a computer browser: one
  // back button and refresh. Any tap takes control for the user.
  btnBack.addEventListener("click", function () {
    if (btnBack.disabled) return;
    send({ type: "action", action: "back" });
  });
  btnReload.addEventListener("click", function () {
    send({ type: "action", action: "reload" });
  });

  function returnToMuse() {
    send({ type: "control", control: "muse" });
    control = "muse";
    setControlUI();
    if (tg && tg.sendData) {
      try { tg.sendData("control:muse"); } catch (e) { /* older client */ }
    }
  }

  function takeControl() {
    send({ type: "control", control: "user" });
    control = "user";
    setControlUI();
  }

  function reconnect() {
    retries = 0;
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    connect();
  }

  function closeMenu() { menu.style.display = "none"; }

  btnMenu.addEventListener("click", function (ev) {
    ev.stopPropagation();
    menu.style.display = menu.style.display === "none" ? "block" : "none";
  });
  document.addEventListener("click", function () { closeMenu(); });
  menuReconnect.addEventListener("click", function () {
    closeMenu();
    reconnect();
  });
  menuClose.addEventListener("click", function () {
    closeMenu();
    // Close the browser for real: the relay shuts the session down
    // and tells this page, which then shows "closed" and stops
    // reconnecting. (Closing the WebApp page itself never closes
    // the session — this menu item is the way to close it here.)
    send({ type: "close-browser" });
  });
  menuOpen.addEventListener("click", function () {
    closeMenu();
    // Open the current page in the phone's own browser (Telegram
    // opens the link outside the WebApp; older clients fall back to
    // window.open). The relay is never involved.
    var u = currentUrl;
    if (!u) return;
    if (tg && tg.openLink) {
      try { tg.openLink(u); } catch (e) { /* ignore */ }
    } else {
      try { window.open(u, "_blank"); } catch (e) { /* ignore */ }
    }
  });

  // Address bar: a native input inside a form, so the phone keyboard's
  // Go button submits it. A bare input's keydown Enter never fires on
  // some Android keyboards, which left the link unopened and the
  // keyboard stuck. Submit navigates the active tab (URL or search
  // words — the relay resolves it) and dismisses the keyboard.
  addrForm.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var v = addr.value;
    if (v && v.trim()) send({ type: "navigate", url: v });
    addr.blur();
  });

  // Like a real browser's address bar: tapping it selects the whole
  // URL, so typing a link replaces it instead of appending to it.
  addr.addEventListener("focus", function () {
    try { addr.select(); } catch (e) { /* ignore */ }
  });

  btnMuse.addEventListener("click", function () {
    if (control === "user") returnToMuse();
    else takeControl();
  });

  btnReconnect.addEventListener("click", function () { reconnect(); });

  // The socket dies when the WebApp is minimized or Telegram goes to
  // the background — and timers are throttled there, so the backoff
  // retry may not fire until long after the page comes back. Reconnect
  // at once when the page is visible again: the connection should only
  // truly stop when the WebApp is closed. The manual button stays as
  // a fallback.
  function reconnectNow() {
    if (closedByUser) return;
    if (connected) return;
    if (ws && (ws.readyState === WebSocket.OPEN
        || ws.readyState === WebSocket.CONNECTING)) return;
    retries = 0;
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    connect();
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) reconnectNow();
    else cancelAllPointers(); // a touch down when the page hides is dead — end it in Chrome too
  });
  window.addEventListener("pageshow", function () { reconnectNow(); });
  window.addEventListener("focus", function () { reconnectNow(); });
  window.addEventListener("online", function () { reconnectNow(); });

  setControlUI();
  connect();
})();
