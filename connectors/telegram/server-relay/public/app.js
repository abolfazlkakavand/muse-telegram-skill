// WebApp client for the live browser (Muse Telegram skill).
//
// - Opens a WebSocket to the relay with the session id + token from the
//   page URL (?s=<session id>&t=<token>).
// - Shows live JPEG frames in the <img>.
// - Mouse, wheel and keyboard input go straight to the relay over the
//   socket and from there to the browser via CDP. Typing (including
//   passwords) never goes through the Telegram chat.
// - Any input takes control for the user; "back to Muse" returns it, and
//   also tells the agent through Telegram.WebApp.sendData('control:muse').
// - Closing this page does NOT close the session: reopening the same URL
//   (same session id + token) reconnects to the same browser.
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

  var ws = null;
  var retries = 0;
  var connected = false;
  var control = "muse";

  function setStatus(text, cls) {
    stateEl.innerHTML = '<span class="dot ' + (cls || "") + '"></span>' + text;
  }

  function setWho() {
    whoEl.textContent = control === "user"
      ? "کنترل دست توست" : "کنترل دست میوز است";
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
    };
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
        kbd.focus();
      } else if (msg.type === "state") {
        control = msg.control || control;
        setWho();
        setStatus(connected ? "وصل شد" : "قطع شد", connected ? "on" : "user");
      }
    };

    sock.onclose = function (ev) {
      // A stale socket (replaced by a newer connect) must not touch
      // the status line or schedule a retry for the live socket.
      if (ws !== sock) return;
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

  view.addEventListener("pointerdown", function (ev) {
    ev.preventDefault();
    var p = viewPoint(ev);
    if (ev.pointerType === "touch") {
      activePointers.set(ev.pointerId, p);
      try { view.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      send({ type: "touch", kind: "touchStart", points: touchPoints() });
    } else {
      send({ type: "mouse", kind: "mousePressed", x: p.x, y: p.y, button: "left" });
    }
  });
  view.addEventListener("pointerup", function (ev) {
    var p = viewPoint(ev);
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
      var p = viewPoint(ev);
      activePointers.delete(ev.pointerId);
      send({ type: "touch", kind: "touchCancel",
        points: [{ id: ev.pointerId, x: p.x, y: p.y }] });
    }
  });
  var lastMove = 0;
  view.addEventListener("pointermove", function (ev) {
    var t = Date.now();
    if (t - lastMove < 33) return;
    lastMove = t;
    var p = viewPoint(ev);
    if (ev.pointerType === "touch") {
      if (!activePointers.has(ev.pointerId)) return;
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
    }
  });
  document.addEventListener("keydown", function (ev) {
    if (document.activeElement === kbd) return;
    if (ev.key === "Enter" || ev.key === "Escape" || ev.key === "Tab"
        || ev.key.indexOf("Arrow") === 0) {
      send({ type: "key", key: ev.key, code: ev.code || ev.key });
    }
  });

  btnKbd.addEventListener("click", function () { kbd.focus(); });

  btnMuse.addEventListener("click", function () {
    send({ type: "control", control: "muse" });
    control = "muse";
    setWho();
    if (tg && tg.sendData) {
      try { tg.sendData("control:muse"); } catch (e) { /* older client */ }
    }
  });

  btnReconnect.addEventListener("click", function () {
    retries = 0;
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    connect();
  });

  // The socket dies when the WebApp is minimized or Telegram goes to
  // the background — and timers are throttled there, so the backoff
  // retry may not fire until long after the page comes back. Reconnect
  // at once when the page is visible again: the connection should only
  // truly stop when the WebApp is closed. The manual button stays as
  // a fallback.
  function reconnectNow() {
    if (connected) return;
    if (ws && (ws.readyState === WebSocket.OPEN
        || ws.readyState === WebSocket.CONNECTING)) return;
    retries = 0;
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    connect();
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) reconnectNow();
  });
  window.addEventListener("pageshow", function () { reconnectNow(); });
  window.addEventListener("focus", function () { reconnectNow(); });
  window.addEventListener("online", function () { reconnectNow(); });

  setWho();
  connect();
})();
