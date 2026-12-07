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
    var r = frame.getBoundingClientRect();
    var scaleX = 1280 / r.width;
    var scaleY = 900 / r.height;
    var scale = Math.max(scaleX, scaleY);
    var w = 1280 / scale;
    var h = 900 / scale;
    var ox = r.left + (r.width - w) / 2;
    var oy = r.top + (r.height - h) / 2;
    return {
      x: Math.round((ev.clientX - ox) * scale),
      y: Math.round((ev.clientY - oy) * scale),
      scale: scale,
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

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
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
      // A touch that was down when the socket dropped never reached
      // Chrome as an end: cancel it now, or the next scroll pinches.
      cancelAllPointers();
      // Prove to the relay that Telegram really opened this page, for
      // this account — only when the relay has initData binding on.
      // initData travels inside the socket message, never in the URL,
      // so it stays out of logs.
      if (tg && tg.initData) send({ type: "init", initData: tg.initData });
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

  function touchPoints() {
    var points = [];
    activePointers.forEach(function (p, id) {
      points.push({ id: id, x: p.x, y: p.y });
    });
    return points;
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
      p.at = Date.now();
      activePointers.set(ev.pointerId, p);
      try { view.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      send({ type: "touch", kind: "touchStart", points: touchPoints() });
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
    }
  });
  view.addEventListener("lostpointercapture", function (ev) {
    // Capture can be lost without a pointerup/pointercancel (the
    // browser takes the gesture, an interruption) — without this the
    // pointer lingers and the next scroll pinches.
    if (ev.pointerType === "touch" && activePointers.has(ev.pointerId)) {
      cancelPointer(ev.pointerId, activePointers.get(ev.pointerId));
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
      p.at = Date.now();
      activePointers.set(ev.pointerId, p);
      send({ type: "touch", kind: "touchMove", points: touchPoints() });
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
