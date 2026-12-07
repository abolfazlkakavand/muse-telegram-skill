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
    if (!sessionId || !token) {
      hint.textContent = "لینک مرورگر ناقص است — دوباره از ربات بازش کن.";
      setStatus("خطا", "");
      return;
    }
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    var url = proto + "//" + location.host + "/ws?s="
      + encodeURIComponent(sessionId) + "&t=" + encodeURIComponent(token);
    ws = new WebSocket(url);
    setStatus("در حال وصل شدن…", "");

    ws.onopen = function () {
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

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "frame" && msg.data) {
        frame.src = "data:image/jpeg;base64," + msg.data;
      } else if (msg.type === "state") {
        control = msg.control || control;
        setWho();
        setStatus(connected ? "وصل شد" : "قطع شد", connected ? "on" : "user");
      }
    };

    ws.onclose = function (ev) {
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

    ws.onerror = function () {
      try { ws.close(); } catch (e) { /* ignore */ }
    };
  }

  var view = document.getElementById("view");

  view.addEventListener("pointerdown", function (ev) {
    ev.preventDefault();
    var p = viewPoint(ev);
    send({ type: "mouse", kind: "mousePressed", x: p.x, y: p.y, button: "left" });
    kbd.focus();
  });
  view.addEventListener("pointerup", function (ev) {
    var p = viewPoint(ev);
    send({ type: "mouse", kind: "mouseReleased", x: p.x, y: p.y, button: "left" });
  });
  var lastMove = 0;
  view.addEventListener("pointermove", function (ev) {
    var t = Date.now();
    if (t - lastMove < 33) return;
    lastMove = t;
    var p = viewPoint(ev);
    send({ type: "mouse", kind: "mouseMoved", x: p.x, y: p.y, button: "none" });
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

  setWho();
  connect();
})();
