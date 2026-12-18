// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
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
        try {
            tg.ready();
            tg.expand();
        }
        catch (e) { /* older client */ }
        try {
            if (tg.disableVerticalSwipes)
                tg.disableVerticalSwipes();
        }
        catch (e) { /* ignore */ }
    }
    var params = new URLSearchParams(location.search);
    var sessionId = params.get("s") || "";
    var token = params.get("t") || "";
    var frame = document.getElementById("frame");
    var frameClip = document.getElementById("frame-clip");
    var zoomSlider = document.getElementById("zoom-slider");
    var zoomTrack = document.getElementById("zoom-track");
    var zoomThumb = document.getElementById("zoom-thumb");
    var zoomValue = document.getElementById("zoom-value");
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
                if (!t.active)
                    send({ type: "tab-activate", tabId: t.id });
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
    var everConnected = false; // the socket has opened at least once
    var hasFrame = false; // a screencast frame has arrived (row 54)
    var control = "muse";
    var closedByUser = false;
    var lastMsgAt = 0; // last message from the relay (zombie check)
    var connectStartedAt = 0;
    var probeTimer = null;
    function setStatus(text, cls) {
        stateEl.innerHTML = '<span class="dot ' + (cls || "") + '"></span>' + text;
    }
    // Row 54: the socket opening only means the relay answered — the
    // browser itself may still be booting (Notte hands the session
    // back before its Chrome is ready). Until the first frame arrives
    // the page is black, so say it is starting instead of "connected".
    // After a reconnect the last frame is still on screen, so a
    // socket that already showed a frame goes straight to "connected".
    function setConnectedStatus() {
        if (!connected) {
            setStatus("قطع شد", "user");
            return;
        }
        if (hasFrame) {
            setStatus("وصل شد", "on");
            return;
        }
        setStatus("در حال راه‌اندازی مرورگر…", "");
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
    // Row 80/82: the displayed image's box, computed from the VIEW
    // (the container), never from the frame/clip itself. The old code
    // derived the box from the frame's own rect — but the frame fills
    // the clip, so each layout measured the previous layout: a frame
    // with a different aspect (Notte 1365x681 vs server 1280x900, a
    // settled screenshot vs a motion frame) shrank the clip to fit
    // inside itself, the next aspect shrank it again, and it could
    // never grow back — the view jumped up, sat smaller than the
    // screen with black below and the zoom slider displaced (owner
    // screenshot 2026-12-12). Fitting the frame aspect into the view
    // rect is idempotent: same view + same aspect = same box, always
    // full size.
    //
    // The box is anchored at the TOP of the view (owner order): the
    // phone keyboard opens over the bottom, so a top-anchored frame
    // stays visible while typing instead of being covered or pushed
    // up. When the keyboard shrinks the view height (same width),
    // the box keeps its full size — shrinking it to fit the reduced
    // height made the whole browser jump smaller on every keyboard
    // open. A width change (rotation) recomputes from scratch.
    //
    // Coordinates map through the tab's REAL viewport (reported by
    // the relay in every state message, measured after the viewport
    // override — row 80), not an assumed 1280x900: with Notte at
    // 1365x681 the old mapping scaled y by 900/681 and taps landed
    // far below the finger. Both browsers are forced to 1280x900
    // now, so this is normally 1280x900; the measured value keeps
    // touch exact even if an override is ever refused again.
    var viewportW = 1280;
    var viewportH = 900;
    var layoutMemory = null; // {viewW, viewH, w, h, aspect} at full height
    function frameAspect() {
        if (frame.naturalWidth > 0 && frame.naturalHeight > 0) {
            return frame.naturalWidth / frame.naturalHeight;
        }
        return viewportW / viewportH;
    }
    function contentBox() {
        var v = (typeof view !== "undefined" && view)
            ? view.getBoundingClientRect()
            : frame.getBoundingClientRect();
        var aspect = frameAspect();
        var w = v.width;
        var h = w / aspect;
        if (h > v.height) {
            h = v.height;
            w = h * aspect;
        }
        var keyboardShrink = layoutMemory
            && Math.abs(v.width - layoutMemory.viewW) < 2
            && v.height < layoutMemory.viewH - 40
            && Math.abs(aspect - layoutMemory.aspect) / layoutMemory.aspect < 0.01
            && layoutMemory.h > h;
        if (keyboardShrink) {
            w = layoutMemory.w;
            h = layoutMemory.h;
        }
        else if (!layoutMemory
            || Math.abs(v.width - layoutMemory.viewW) >= 2
            || v.height >= layoutMemory.viewH) {
            layoutMemory = { viewW: v.width, viewH: v.height, w: w, h: h,
                aspect: aspect };
        }
        return {
            ox: v.left + (v.width - w) / 2,
            oy: v.top, // top-anchored: the keyboard covers the bottom
            w: w, h: h,
            scaleX: viewportW / w,
            scaleY: viewportH / h,
        };
    }
    function viewPoint(ev) {
        // Map a pointer position on the <img> to the browser viewport
        // (the measured viewportW x viewportH — normally 1280x900).
        var b = contentBox();
        return {
            x: Math.round((ev.clientX - b.ox) * b.scaleX),
            y: Math.round((ev.clientY - b.oy) * b.scaleY),
            // The touch lift is vertical, so it uses the Y scale.
            scale: b.scaleY,
        };
    }
    // The clip wrapper IS the window (it is laid out exactly over the
    // displayed image). No transform is ever applied to the <img> or
    // the wrapper — the round-3 preview that scaled the <img> was
    // removed in round 4 stage 2 (it shrank the whole page to a small
    // rect in black, video 2026-12-09 ~0:49-0:51), and the live page
    // zoom is the feedback now. So the box is always measured live
    // and the layout can run any time, including mid-pinch. The
    // frame's natural size (and the window) can change the box, so
    // lay it out on load and on resize.
    function layoutFrameClip() {
        if (!frameClip)
            return;
        // The clip is positioned inside #view (its offset parent), so
        // its left/top are measured from the view's edge — not from the
        // frame's own rect, which IS the clip once laid out (measuring
        // from it zeroes the letterbox offset on the second layout and
        // the frame drifts to the view's left edge on every frame load).
        var v = view.getBoundingClientRect();
        var b = contentBox();
        frameClip.style.left = (b.ox - v.left) + "px";
        frameClip.style.top = (b.oy - v.top) + "px";
        frameClip.style.width = b.w + "px";
        frameClip.style.height = b.h + "px";
        layoutZoomSlider();
    }
    frame.addEventListener("load", layoutFrameClip);
    window.addEventListener("resize", layoutFrameClip);
    window.addEventListener("orientationchange", layoutFrameClip);
    // Row 82: the keyboard / Telegram viewport resize does not always
    // fire window resize in the WebView — visualViewport and
    // Telegram's own viewportChanged do. Layout is idempotent and
    // top-anchored, so re-running it on any of them is safe and the
    // frame never jumps or shrinks.
    if (window.visualViewport
        && window.visualViewport.addEventListener) {
        window.visualViewport.addEventListener("resize", layoutFrameClip);
    }
    if (tg && tg.onEvent) {
        try {
            tg.onEvent("viewportChanged", layoutFrameClip);
        }
        catch (e) { /* older client */ }
    }
    // The zoom slider lives OUTSIDE the frame (row 61): it sat on
    // the frame's right edge, where the hand lands, overlapping the
    // page. Now it sits in the black letterbox around the frame — a
    // horizontal bar below the frame (portrait, where the bars are
    // top/bottom) or a vertical bar to the frame's right (landscape,
    // where the bars are left/right). If the frame fills the view
    // there is no room and it hides (pinch still zooms). Laid out
    // with the frame, so it moves with the frame and never overlaps
    // it. zoomSliderHorizontal tells the drag/value code which way
    // the track runs.
    var zoomSliderHorizontal = false;
    function layoutZoomSlider() {
        if (!zoomSlider || !view)
            return;
        var v = view.getBoundingClientRect();
        var b = contentBox();
        var frameRight = b.ox + b.w;
        var frameBottom = b.oy + b.h;
        var viewRight = v.left + v.width;
        var viewBottom = v.top + v.height;
        var bottomBar = viewBottom - frameBottom;
        var rightBar = viewRight - frameRight;
        zoomSlider.classList.remove("zoom-horizontal", "zoom-vertical");
        if (bottomBar >= 56) {
            // Horizontal bar below the frame.
            zoomSliderHorizontal = true;
            zoomSlider.classList.add("zoom-horizontal");
            zoomSlider.style.display = "flex";
            zoomSlider.style.left = (b.ox - v.left) + "px";
            zoomSlider.style.top = (frameBottom - v.top + 8) + "px";
            zoomSlider.style.width = b.w + "px";
            zoomSlider.style.height = "48px";
        }
        else if (rightBar >= 40) {
            // Vertical bar to the frame's right.
            zoomSliderHorizontal = false;
            zoomSlider.classList.add("zoom-vertical");
            zoomSlider.style.display = "flex";
            zoomSlider.style.left = (frameRight - v.left + 6) + "px";
            zoomSlider.style.top = (b.oy - v.top) + "px";
            zoomSlider.style.width = "30px";
            zoomSlider.style.height = b.h + "px";
        }
        else {
            zoomSlider.style.display = "none";
        }
    }
    layoutZoomSlider();
    // A pointer on the black letterbox bars (outside the displayed
    // image) is not a tap on the page: ignore it instead of clamping
    // it to the nearest edge, which tapped the edge of the page.
    function insideImage(ev) {
        var b = contentBox();
        return ev.clientX >= b.ox && ev.clientX <= b.ox + b.w
            && ev.clientY >= b.oy && ev.clientY <= b.oy + b.h;
    }
    // A finger tap lands a little below where the eye aims: the contact
    // patch of a fingertip sits below the aimed point on the glass, and
    // the WebView reports the patch centre. Lift touch points up in
    // screen space before mapping, so a tap lands where the finger
    // points. Mouse pointers are precise and get no lift.
    // Live measurement (2026-12-08, real Gmail on Notte Chrome 158):
    // the old 10px lift overshot — aiming at the top quarter of a
    // 52px box missed, and the tap landed 27-41px above the aim. 2
    // screen px is enough to land inside the box; the cap keeps a
    // tall frame (Y scale up to ~2.5) from lifting more than 8 page px.
    var TOUCH_LIFT_SCREEN_PX = 2;
    var TOUCH_LIFT_MAX_PAGE_PX = 8;
    function touchPoint(ev) {
        var p = viewPoint(ev);
        p.y = Math.max(0, p.y - Math.min(Math.round(TOUCH_LIFT_SCREEN_PX * p.scale), TOUCH_LIFT_MAX_PAGE_PX));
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
            if (sendQueue.length >= SEND_QUEUE_MAX)
                sendQueue.shift();
        }
        sendQueue.push(obj);
    }
    function flushSendQueue() {
        if (!ws || ws.readyState !== WebSocket.OPEN)
            return;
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
    // pointer was unknown.) The zoom Chrome already applied stays —
    // the fingers never left the glass — and the next move continues
    // from the fingers' real positions.
    function restartPointers() {
        // A pinch in progress is re-anchored below (startPinch), if
        // two fingers are still down — drop the old anchor first.
        pinch = null;
        // No finger down in our map — but on a RECONNECT Chrome may
        // still have one (a touchEnd lost in the drop leaves a finger
        // down in Chrome while our map is empty, and the next tap would
        // then become a two-finger pinch: the freeze the owner
        // reported). Clear it with one empty touchCancel, which frees
        // the stuck point (proven on real Chrome, 2026-12-09: an empty
        // touchEnd and an empty touchCancel both free a phantom point;
        // a cancel ends the touch without clicking it). If no touch is
        // down Chrome answers an error, which the relay drops. On the
        // FIRST open there is nothing to clear, so nothing is sent.
        if (activePointers.size === 0) {
            if (everConnected) {
                send({ type: "touch", kind: "touchCancel", points: [] });
            }
            return;
        }
        // touchCancel carries no points (CDP contract): one empty
        // cancel ends every touch Chrome has, then the still-down
        // fingers start again at their current positions.
        send({ type: "touch", kind: "touchCancel", points: [] });
        send({ type: "touch", kind: "touchStart", points: touchPoints() });
        // A pinch that survives the drop keeps working: re-anchor it
        // at the fingers' current positions (the ratio is measured
        // from here, not from the original start — the best we can do
        // after the live touch was cancelled).
        if (activePointers.size >= 2)
            startPinch();
    }
    function connect() {
        // Never open a second socket while one is open or connecting:
        // the backoff retry and the return-to-page reconnect both call
        // here, and a duplicate socket would fight over the status line.
        if (ws && (ws.readyState === WebSocket.OPEN
            || ws.readyState === WebSocket.CONNECTING))
            return;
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
        connectStartedAt = Date.now();
        setStatus("در حال وصل شدن…", "");
        sock.onopen = function () {
            connected = true;
            lastMsgAt = Date.now();
            retries = 0;
            hint.style.display = "none";
            setConnectedStatus();
            // Prove to the relay that Telegram really opened this page, for
            // this account — only when the relay has initData binding on.
            // initData travels inside the socket message, never in the URL,
            // so it stays out of logs. It goes first: until it is verified
            // the relay ignores everything else.
            if (tg && tg.initData)
                send({ type: "init", initData: tg.initData });
            // Input queued while the socket was down goes now, in order.
            flushSendQueue();
            // A finger still down when the socket comes back keeps working:
            // re-start it in Chrome at its current position.
            restartPointers();
            everConnected = true;
        };
        sock.onmessage = function (ev) {
            lastMsgAt = Date.now();
            var msg;
            try {
                msg = JSON.parse(ev.data);
            }
            catch (e) {
                return;
            }
            if (msg.type === "frame" && msg.data) {
                frame.src = "data:image/jpeg;base64," + msg.data;
                if (!hasFrame) {
                    // First frame: the browser is really showing a page now.
                    hasFrame = true;
                    setConnectedStatus();
                }
            }
            else if (msg.type === "show-keyboard") {
                // The relay checked the page: the tap focused a writable
                // field, so open the keyboard, seeded with the field's
                // real value + selection (row 75). Taps elsewhere never
                // do this.
                seedKeyboard(msg);
            }
            else if (msg.type === "hide-keyboard") {
                // The tap did not focus a writable field: dismiss the phone
                // keyboard, so the next taps land on the page instead of a
                // keyboard that stays open and eats them.
                kbdField = "";
                kbdDropPending();
                kbd.blur();
            }
            else if (msg.type === "browser-closed") {
                // The browser was closed (from the menu, or by Muse): show
                // it and stop reconnecting — the socket close that follows
                // is expected, not a drop.
                closedByUser = true;
                sendQueue = []; // queued input is moot once the browser is closed
                hint.textContent = "مرورگر بسته شد ✅";
                hint.style.display = "flex";
                setStatus("بسته شد", "");
            }
            else if (msg.type === "state") {
                control = msg.control || control;
                setControlUI();
                setConnectedStatus();
                // Grey the back button out when there is no history to go
                // back to, instead of a dead tap with no feedback.
                if (typeof msg.canGoBack === "boolean") {
                    btnBack.disabled = !msg.canGoBack;
                }
                if (typeof msg.url === "string") {
                    currentUrl = msg.url;
                    // Do not clobber text the user is typing right now.
                    if (document.activeElement !== addr)
                        addr.value = msg.url;
                }
                if (Array.isArray(msg.tabs)) {
                    tabs = msg.tabs;
                    renderTabs();
                }
                // Row 80: the tab's measured viewport drives touch mapping.
                if (typeof msg.viewportWidth === "number" && msg.viewportWidth > 0
                    && typeof msg.viewportHeight === "number"
                    && msg.viewportHeight > 0
                    && (msg.viewportWidth !== viewportW
                        || msg.viewportHeight !== viewportH)) {
                    viewportW = msg.viewportWidth;
                    viewportH = msg.viewportHeight;
                    layoutMemory = null;
                    layoutFrameClip();
                }
                // Two-way zoom sync: a pinch (or the relay) changed the page
                // scale — move the slider to match. Not while the user is
                // dragging the slider, or the two would fight.
                if (typeof msg.pageScale === "number" && !zoomDragging) {
                    updateZoomSlider(scaleToZoomValue(msg.pageScale));
                }
            }
        };
        sock.onclose = function (ev) {
            // A stale socket (replaced by a newer connect) must not touch
            // the status line or schedule a retry for the live socket.
            if (ws !== sock)
                return;
            // The browser was closed on purpose: nothing to retry.
            if (closedByUser)
                return;
            connected = false;
            // A drag that was in flight when the socket dropped must not
            // linger: zoomDragging gates the state handler (the slider only
            // updates from broadcasts when !zoomDragging), so a stale true
            // here would make the slider ignore every broadcast after the
            // reconnect — a persistent desync. The next pointerdown sets
            // it true again.
            zoomDragging = false;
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
            try {
                sock.close();
            }
            catch (e) { /* ignore */ }
        };
    }
    var view = document.getElementById("view");
    layoutFrameClip(); // top-anchored box from the start (row 82)
    // Touch pointers become CDP touch events (a mouse drag does not
    // scroll a page on a phone, and pinch-zoom needs real touches);
    // mouse pointers keep the mouse path. touchStart/touchMove carry
    // every point currently down; touchEnd/touchCancel carry NO
    // points — the CDP contract is touchPoints: [] for an end or a
    // cancel (a point there is a protocol violation, and an empty
    // end also ends every finger at once, which is what a pinch
    // lift needs: the remaining finger is then started again).
    var activePointers = new Map();
    // The current points, exactly as the pointer events reported
    // them — a still finger is sent where it is, a moving finger
    // where it moved to; no prediction, no extrapolation, no
    // smoothing. (The row-39 prediction that extrapolated the stale
    // finger was removed: it overshot and made the distance jump.)
    function touchPoints() {
        var points = [];
        activePointers.forEach(function (p, id) {
            points.push({ id: id, x: p.x, y: p.y });
        });
        return points;
    }
    // Tap slop: a finger that trembles a few px on the glass is still
    // a tap, not a drag — its moves are not sent, so a tap never
    // turns into a tiny scroll. 8 screen px (CSS px on the phone) is
    // the usual tap slop. The anchor is the pointerdown position
    // (p.ox/p.oy); p.sx/p.sy is the finger's current screen position.
    var TAP_SLOP_SCREEN_PX = 8;
    // Pinch zoom (round 4 stage 2, rows 57-58): the page follows the
    // fingers LIVE, like native Chrome. During a pinch NO touchMove
    // is sent to Chrome at all — Chrome's pinch scale accumulates
    // per move event (live probe 2026-12-08 on real Chrome 158:
    // 200->300 in 1 move = 1.30, in 10 moves = 3.01), so sending
    // moves overshoots however the stream is throttled. Instead the
    // client sends the current finger-distance ratio (a pinchZoom
    // message, throttled to ~30/sec) and the relay zooms with a
    // synthesised pinch gesture (row 65) — the live scale is the
    // pinch-start scale times the ratio. No CSS preview: the live
    // page zoom IS the feedback — the old preview scaled the <img>
    // and shrank the whole page to a small rect in black (row 57).
    // On release the relay lands the exact final scale (the round-2
    // correction, also a gesture). The pivot is the fingers'
    // midpoint (row 60, stage 3): the client sends it with each
    // live update and the relay's gesture keeps that page point
    // fixed on both axes, instead of magnifying toward the
    // top-left (a bare setPageScaleFactor anchors at the scroll
    // offset, and scrollBy cannot fix it where the page cannot
    // scroll — row 65).
    // Pinch state, set when the second finger goes down: the start
    // distance (screen px). The ratio is measured from it.
    var pinch = null;
    // Throttle for the live zoom sends during a pinch (see
    // pointermove): the scale must follow the fingers without
    // flooding the relay. Reset at each pinch start so the first
    // live update of a new pinch goes out at once.
    var lastPinchZoom = 0;
    function startPinch() {
        var list = [];
        activePointers.forEach(function (p, id) {
            list.push({ id: id, p: p });
        });
        if (list.length < 2)
            return;
        var a = list[0], b = list[1];
        var d = Math.hypot(a.p.sx - b.p.sx, a.p.sy - b.p.sy);
        if (d <= 0)
            return;
        // The start distance is the anchor: the live zoom ratio and
        // the release ratio are both measured from it. A fresh anchor
        // also resets the live-zoom throttle, so the first live update
        // of the new pinch goes out at once.
        pinch = { d0: d };
        lastPinchZoom = 0;
    }
    // End a pinch: the zoom is already live (the page followed the
    // fingers via the relay's pinch gesture during the pinch), so there is
    // no replay gesture — replaying it would zoom twice, because
    // the live scale is already the target. End the live touch
    // carrying the final ratio, so the relay lands the exact final
    // scale (the round-2 correction), then re-start the finger
    // still down so it can scroll. `liftedId` is the finger that
    // just left the glass, `lifted` its record, at its release
    // position.
    function endPinch(liftedId, lifted) {
        var p = pinch;
        pinch = null;
        if (!p || p.d0 <= 0) {
            send({ type: "touch", kind: "touchEnd", points: [] });
            return;
        }
        var remaining = null;
        activePointers.forEach(function (q, id) {
            if (!remaining)
                remaining = { id: id, q: q };
        });
        if (!remaining) {
            // Both fingers lifted at once: nothing to re-start.
            send({ type: "touch", kind: "touchEnd", points: [] });
            return;
        }
        var b = remaining.q;
        var d = Math.hypot(lifted.sx - b.sx, lifted.sy - b.sy);
        var ratio = d / p.d0;
        // A pinch that barely moved is not a zoom: end the touch and
        // leave the scale alone (the dead zone would swallow it anyway).
        if (Math.abs(ratio - 1) < 0.02) {
            send({ type: "touch", kind: "touchEnd", points: [] });
            send({ type: "touch", kind: "touchStart",
                points: [{ id: remaining.id, x: b.x, y: b.y }] });
            return;
        }
        // End the live touch carrying the final ratio: the relay sets
        // the exact final scale (pinch-start scale * ratio) and sends
        // a fresh frame + state. No replay gesture — the live zoom
        // already applied the scale, and replaying it would zoom twice.
        send({ type: "touch", kind: "touchEnd", points: [],
            pinchRatio: ratio });
        // The finger still down keeps working as a single touch.
        send({ type: "touch", kind: "touchStart",
            points: [{ id: remaining.id, x: b.x, y: b.y }] });
    }
    // Zoom slider (0-100), bottom-to-top: 0 is normal (scale 1),
    // 100 is the cap (scale 3). Logarithmic, so the steps feel even:
    // scale = 3^(v/100), so 50 is ~1.73. The slider is a slim strip
    // on the right edge of the frame; dragging it zooms on the relay
    // with a synthesised pinch gesture centred on the viewport
    // centre (row 65) — the same gesture the pinch correction uses.
    // A pinch updates the slider back through the state message's
    // pageScale, so the two stay in sync. Tapping the value bubble
    // resets to 0.
    var ZOOM_MAX_SCALE = 3;
    var zoomDragging = false;
    function zoomValueToScale(v) {
        return Math.pow(ZOOM_MAX_SCALE, Math.max(0, Math.min(100, v)) / 100);
    }
    function scaleToZoomValue(scale) {
        if (!Number.isFinite(scale) || scale <= 1)
            return 0;
        var v = 100 * Math.log(scale) / Math.log(ZOOM_MAX_SCALE);
        return Math.max(0, Math.min(100, Math.round(v)));
    }
    // Move the thumb and the value label to v (0-100). Returns the
    // clamped value. Never sends: the caller decides. The thumb
    // moves along the track: left-to-right when the slider is
    // horizontal (below the frame), bottom-to-top when vertical.
    function updateZoomSlider(v) {
        v = Math.max(0, Math.min(100, Math.round(v)));
        if (zoomThumb) {
            if (zoomSliderHorizontal) {
                zoomThumb.style.left = v + "%";
                zoomThumb.style.bottom = "";
            }
            else {
                zoomThumb.style.bottom = v + "%";
                zoomThumb.style.left = "";
            }
        }
        if (zoomValue)
            zoomValue.textContent = String(v);
        return v;
    }
    function sendZoom(v) {
        send({ type: "zoom", value: updateZoomSlider(v) });
    }
    // Throttle for the slider sends during a drag (row 59): the
    // thumb/value update locally on every move (smooth 60fps UI),
    // but the relay only gets a new value ~30/sec — the old code
    // sent every pointermove and the relay awaited a scale set AND
    // a screenshot for each, so the page lagged in ~0.2s jumps.
    // Reset on pointerdown, so the first move of a drag goes out
    // at once; pointerup always sends the final value.
    var lastZoomSend = 0;
    // The slider value under a pointer: 0 at the left of the track
    // (horizontal) or the bottom (vertical), 100 at the other end.
    function zoomValueFromEvent(ev) {
        if (!zoomTrack)
            return 0;
        var r = zoomTrack.getBoundingClientRect();
        if (!r)
            return 0;
        if (zoomSliderHorizontal) {
            if (r.width <= 0)
                return 0;
            return Math.max(0, Math.min(100, 100 * (ev.clientX - r.left) / r.width));
        }
        if (r.height <= 0)
            return 0;
        var v = 100 * (1 - (ev.clientY - r.top) / r.height);
        return Math.max(0, Math.min(100, v));
    }
    if (zoomSlider) {
        zoomSlider.addEventListener("pointerdown", function (ev) {
            // A drag on the slider must not reach the page (or the page
            // would scroll under the finger while the zoom changes).
            ev.preventDefault();
            ev.stopPropagation();
            zoomDragging = true;
            lastZoomSend = Date.now();
            try {
                zoomSlider.setPointerCapture(ev.pointerId);
            }
            catch (e) { /* ignore */ }
            sendZoom(zoomValueFromEvent(ev));
        });
        zoomSlider.addEventListener("pointermove", function (ev) {
            if (!zoomDragging)
                return;
            ev.preventDefault();
            ev.stopPropagation();
            // Local UI first (smooth), then send at most ~30/sec.
            var v = updateZoomSlider(zoomValueFromEvent(ev));
            var now = Date.now();
            if (now - lastZoomSend >= 33) {
                lastZoomSend = now;
                send({ type: "zoom", value: v });
            }
        });
        zoomSlider.addEventListener("pointerup", function (ev) {
            if (!zoomDragging)
                return;
            ev.preventDefault();
            ev.stopPropagation();
            zoomDragging = false;
            sendZoom(zoomValueFromEvent(ev));
        });
        zoomSlider.addEventListener("pointercancel", function () {
            zoomDragging = false;
        });
        zoomSlider.addEventListener("lostpointercapture", function () {
            // Capture can be lost without a pointerup/pointercancel (the
            // browser takes the gesture, an interruption, the finger lifts
            // outside the slider). Without this zoomDragging stays true
            // forever and the state handler (which only updates the slider
            // when !zoomDragging) ignores every broadcast from the relay —
            // the slider then NEVER shows the page's true scale, a
            // persistent desync even when the relay is correct. This is
            // the same protection the page view already has.
            zoomDragging = false;
        });
    }
    if (zoomValue) {
        // A tap on the value bubble is a reset, not a drag: it must not
        // start the slider's pointerdown (which would set the zoom from
        // the tap's height instead).
        zoomValue.addEventListener("pointerdown", function (ev) {
            ev.stopPropagation();
        });
        zoomValue.addEventListener("click", function (ev) {
            ev.stopPropagation();
            sendZoom(0);
        });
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
        // A pinch is over once a finger is gone.
        if (pinch && activePointers.size < 2)
            pinch = null;
        // touchCancel carries no points (CDP contract): one empty
        // cancel ends every touch Chrome has — so a finger still down
        // must be started again, or its next move would be dropped
        // as "no touch started".
        send({ type: "touch", kind: "touchCancel", points: [] });
        if (activePointers.size > 0) {
            send({ type: "touch", kind: "touchStart", points: touchPoints() });
        }
    }
    function cancelAllPointers() {
        pinch = null;
        if (activePointers.size === 0)
            return;
        activePointers.clear();
        send({ type: "touch", kind: "touchCancel", points: [] });
    }
    function purgeStalePointers() {
        var now = Date.now();
        activePointers.forEach(function (p, id) {
            if (now - p.at > POINTER_STALE_MS)
                cancelPointer(id, p);
        });
    }
    view.addEventListener("pointerdown", function (ev) {
        ev.preventDefault();
        closeMenu();
        // Row 77: flush any pending mirror change BEFORE the tap
        // moves the page cursor, then hold further keyboard edits
        // until the relay re-seeds the mirror from the tap's real
        // cursor position — typing in between used to edit at the
        // pre-tap cursor (text at the line start/end).
        kbdTapStart();
        var p = ev.pointerType === "touch" ? touchPoint(ev) : viewPoint(ev);
        if (ev.pointerType === "touch") {
            if (!insideImage(ev))
                return;
            purgeStalePointers();
            // at is the last-seen time, for the stale-pointer guard;
            // the viewport x/y above is what Chrome gets. sx/sy is the
            // finger's current screen position, ox/oy the pointerdown
            // position (the tap-slop anchor), moved whether the finger
            // has moved past the slop yet.
            p.at = Date.now();
            p.sx = ev.clientX;
            p.sy = ev.clientY;
            p.ox = ev.clientX;
            p.oy = ev.clientY;
            p.moved = false;
            activePointers.set(ev.pointerId, p);
            try {
                view.setPointerCapture(ev.pointerId);
            }
            catch (e) { /* ignore */ }
            if (activePointers.size >= 2) {
                // The second finger turns the gesture into a pinch: both
                // fingers count as moved, so their moves are not held back
                // as tap tremor.
                activePointers.forEach(function (q) { q.moved = true; });
                startPinch();
                // Keep the clip laid out over the current frame at the
                // pinch start (the frame may have changed since the last
                // load/resize); layoutFrameClip is idempotent.
                layoutFrameClip();
            }
            send({ type: "touch", kind: "touchStart", points: touchPoints() });
        }
        else {
            if (!insideImage(ev))
                return;
            send({ type: "mouse", kind: "mousePressed", x: p.x, y: p.y, button: "left" });
        }
    });
    view.addEventListener("pointerup", function (ev) {
        var p = ev.pointerType === "touch" ? touchPoint(ev) : viewPoint(ev);
        if (ev.pointerType === "touch") {
            var q = activePointers.get(ev.pointerId);
            if (!q)
                return;
            var wasPinch = pinch && activePointers.size >= 2;
            activePointers.delete(ev.pointerId);
            if (wasPinch) {
                // The lifted finger's last position is its release point.
                q.sx = ev.clientX;
                q.sy = ev.clientY;
                endPinch(ev.pointerId, q);
            }
            else {
                // touchEnd carries no points (CDP contract).
                send({ type: "touch", kind: "touchEnd", points: [] });
            }
        }
        else {
            send({ type: "mouse", kind: "mouseReleased", x: p.x, y: p.y, button: "left" });
        }
    });
    view.addEventListener("pointercancel", function (ev) {
        if (ev.pointerType === "touch" && activePointers.has(ev.pointerId)) {
            // An interrupted gesture does not apply the pinch zoom — it
            // just ends the touch (and re-starts a finger still down).
            cancelPointer(ev.pointerId, activePointers.get(ev.pointerId));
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
        var p = ev.pointerType === "touch" ? touchPoint(ev) : viewPoint(ev);
        if (ev.pointerType === "touch") {
            var q = activePointers.get(ev.pointerId);
            if (!q)
                return;
            // Store the new position FIRST, then decide whether to send:
            // a move dropped by the throttle must not leave the other
            // finger's coordinates a throttle step stale — the pinch
            // distance is computed from the stored positions, and a
            // stale finger makes the distance (and the zoom) jump.
            p.at = Date.now();
            p.sx = ev.clientX;
            p.sy = ev.clientY;
            p.ox = q.ox;
            p.oy = q.oy;
            p.moved = q.moved;
            activePointers.set(ev.pointerId, p);
            // Tap slop: a finger that has not moved past the slop is
            // still a tap — do not send a move for it. Once it passes
            // the slop it is a drag, and its moves are sent.
            if (!p.moved) {
                if (Math.hypot(ev.clientX - p.ox, ev.clientY - p.oy)
                    < TAP_SLOP_SCREEN_PX)
                    return;
                p.moved = true;
            }
            // During a pinch no touchMove goes to Chrome — the zoom is
            // applied live via the relay's pinch gesture (see the pinch
            // comment above startPinch), not a raw gesture and not a CSS
            // preview. Send the current finger-distance ratio, throttled to
            // ~30/sec like single-finger moves: the relay zooms the live
            // scale = pinch-start scale * ratio, so the page follows the
            // fingers. The ratio is computed from the stored positions
            // (updated above), so a throttled move still leaves the
            // latest ratio for the next live update. The midpoint goes
            // along (frame coords, row 60): the relay keeps that page
            // point fixed instead of magnifying toward the top-left.
            if (pinch && activePointers.size >= 2) {
                if (t - lastPinchZoom >= 33) {
                    lastPinchZoom = t;
                    var pinchList = [];
                    activePointers.forEach(function (p) { pinchList.push(p); });
                    var pa = pinchList[0], pb = pinchList[1];
                    var dLive = Math.hypot(pa.sx - pb.sx, pa.sy - pb.sy);
                    var ratioLive = pinch.d0 > 0 ? dLive / pinch.d0 : 1;
                    var mid = viewPoint({
                        clientX: (pa.sx + pb.sx) / 2,
                        clientY: (pa.sy + pb.sy) / 2,
                    });
                    send({ type: "pinchZoom", ratio: ratioLive,
                        midX: mid.x, midY: mid.y });
                }
                return;
            }
            // The move throttle stays 33ms for a single finger: a faster
            // stream was tried and REVERTED (row 48) — a live probe on
            // real Chrome showed the pinch scale accumulates per move
            // event, so a 60/sec stream would overshoot more, not less.
            if (t - lastMove < 33)
                return;
            lastMove = t;
            send({ type: "touch", kind: "touchMove", points: touchPoints() });
        }
        else {
            if (t - lastMove < 33)
                return;
            lastMove = t;
            send({ type: "mouse", kind: "mouseMoved", x: p.x, y: p.y, button: "none" });
        }
    });
    view.addEventListener("wheel", function (ev) {
        ev.preventDefault();
        var p = viewPoint(ev);
        send({ type: "wheel", x: p.x, y: p.y, deltaX: ev.deltaX, deltaY: ev.deltaY });
    }, { passive: false });
    // Typing: the hidden input feeds the phone keyboard. `input`
    // carries the typed text (mobile keyboards often report key
    // "Unidentified"); keydown carries Enter/Backspace/arrows.
    //
    // Row 75 rework. The hidden input is a mirror of the PAGE field:
    // every tap that focuses a field re-seeds it with the field's
    // real value and selection (show-keyboard), so the mirror
    // cursor is the page cursor. Each change then goes as ONE
    // explicit edit — replace [start, end) with text — computed
    // with a common-prefix AND common-suffix diff, so inserting in
    // the middle, autocorrect replacing a word, and pasting over a
    // selection all replace exactly the right range. (Before, the
    // mirror held only what was typed into it, the diff assumed
    // append-at-end, and non-append changes were sent as Backspaces
    // + suffix applied at whatever cursor the page happened to
    // have: mid-text edits garbled or vanished, paste mixed texts.)
    //
    // Row 77: composition is diffed like everything else. Row 75
    // streamed it into the page as a real IME composition
    // (Input.imeSetComposition) and committed with insertText —
    // on the owner's Gboard that regressed three ways: the page
    // showed the composition's yellow highlight (lingering after
    // a mid-text tap), and a suggestion pick could apply TWICE
    // (compositionend committed the suggestion, then the input
    // event after it diffed against the pre-suggestion mirror
    // and sent a second edit: live "sala" -> "salam m"). Now
    // every input event — composing or not — sends one diff
    // edit, so provisional text appears at once as plain text
    // (no highlight, no typing delay), each value transition is
    // applied exactly once whatever order Gboard fires
    // compositionend/input in, and a suggestion replaces the
    // typed prefix exactly. The page never holds a composition.
    //
    // When the mirror cannot be seeded (value too long, a field
    // with no selection API), edits carry deleteBefore/deleteAfter
    // relative to the real selection and the relay applies them
    // cursor-relative. A password field mirrors bullets only —
    // its real value never leaves the page.
    var kbdPrev = "";
    var kbdSelStart = 0;
    var kbdSelEnd = 0;
    var kbdComposing = false;
    var kbdSyncKnown = false;
    var kbdPassword = false;
    var kbdBefore = null;
    // Row 77: edits typed between a tap and the relay's re-seed
    // are held (max KBD_SEED_WAIT_MS) so they edit at the tap's
    // real cursor, not the pre-tap one.
    var kbdAwaitSeed = false;
    var kbdPending = [];
    var kbdSeedTimer = null;
    var KBD_SEED_WAIT_MS = 300;
    function kbdSelection() {
        var s = kbd.selectionStart;
        var e = kbd.selectionEnd;
        if (typeof s !== "number")
            s = kbd.value.length;
        if (typeof e !== "number")
            e = s;
        return [s, e];
    }
    function rememberKbd() {
        kbdPrev = kbd.value;
        var sel = kbdSelection();
        kbdSelStart = sel[0];
        kbdSelEnd = sel[1];
    }
    // The only keyboard-open path besides the keyboard button:
    // the relay's show-keyboard seed. Never from a tap handler.
    function focusKeyboard() { kbd.focus(); }
    function sendKbdMsg(msg) {
        if (kbdAwaitSeed) {
            kbdPending.push(msg);
            return;
        }
        send(msg);
    }
    function releaseKbdPending() {
        kbdAwaitSeed = false;
        if (kbdSeedTimer) {
            clearTimeout(kbdSeedTimer);
            kbdSeedTimer = null;
        }
        var queued = kbdPending;
        kbdPending = [];
        for (var i = 0; i < queued.length; i++)
            send(queued[i]);
    }
    // The tap landed outside a field: queued edits belonged to
    // the old field and must not land wherever focus went.
    function kbdDropPending() {
        kbdAwaitSeed = false;
        if (kbdSeedTimer) {
            clearTimeout(kbdSeedTimer);
            kbdSeedTimer = null;
        }
        kbdPending = [];
    }
    // A tap on the page: send whatever the mirror still owes the
    // page, end our composition bookkeeping (the diff model has
    // already sent the provisional text as plain text), and hold
    // new edits until the re-seed lands. Only when the keyboard
    // is already open — a first tap into a field seeds at once
    // and typing before it is not a thing yet.
    function kbdTapStart() {
        flushKbd(true);
        kbdComposing = false;
        if (kbdField && document.activeElement === kbd) {
            kbdAwaitSeed = true;
            if (kbdSeedTimer)
                clearTimeout(kbdSeedTimer);
            kbdSeedTimer = setTimeout(releaseKbdPending, KBD_SEED_WAIT_MS);
        }
    }
    // Seed the mirror from the page field's real value + selection
    // and open the keyboard. Row 77 seed discipline: the relay
    // seeds twice per tap (immediate + settled) and row 75
    // rewrote the mirror both times, resetting Gboard's
    // composition/suggestion state under the owner's fingers.
    // Now: same value + same selection is a no-op; same value,
    // new selection (a mid-text tap) moves only the mirror
    // cursor; the mirror value is rewritten only when the page
    // truth actually differs (another field, page-side change).
    // A plain tap never moves the PAGE cursor — the mirror only
    // ever syncs FROM the page here.
    function seedKeyboard(msg) {
        var field = msg.field || "INPUT";
        var sameField = field === kbdField;
        kbdField = field;
        kbdPassword = !!msg.password;
        var s = typeof msg.selectionStart === "number"
            ? msg.selectionStart : null;
        var e = typeof msg.selectionEnd === "number"
            ? msg.selectionEnd : s;
        var valueKnown = typeof msg.value === "string";
        var sameValue = sameField && kbdSyncKnown && ((valueKnown && msg.value === kbdPrev)
            || (kbdPassword && typeof msg.valueLength === "number"
                && msg.valueLength === kbdPrev.length));
        if (sameValue) {
            if (s !== null) {
                s = Math.max(0, Math.min(kbd.value.length, s));
                e = Math.max(s, Math.min(kbd.value.length, e));
                if (s !== kbdSelStart || e !== kbdSelEnd) {
                    try {
                        kbd.setSelectionRange(s, e);
                    }
                    catch (err) { /* stub */ }
                    kbdSelStart = s;
                    kbdSelEnd = e;
                    kbdComposing = false;
                }
            }
            kbdBefore = null;
            focusKeyboard();
            releaseKbdPending();
            return;
        }
        if (!valueKnown && !kbdPassword && sameField && !kbdSyncKnown) {
            // Unseedable field (too long / no selection API) we are
            // already typing into cursor-relative: keep the mirror —
            // clearing it on every tap made Gboard re-insert its
            // composing word at the new cursor.
            focusKeyboard();
            releaseKbdPending();
            return;
        }
        kbdComposing = false;
        if (valueKnown) {
            kbd.value = msg.value;
            kbdSyncKnown = true;
        }
        else if (kbdPassword
            && typeof msg.valueLength === "number") {
            var bullets = "";
            var n = Math.min(msg.valueLength, 10000);
            for (var i = 0; i < n; i++)
                bullets += "•";
            kbd.value = bullets;
            kbdSyncKnown = true;
        }
        else {
            kbd.value = "";
            kbdSyncKnown = false;
        }
        if (s === null)
            s = kbd.value.length;
        if (e === null)
            e = s;
        s = Math.max(0, Math.min(kbd.value.length, s));
        e = Math.max(s, Math.min(kbd.value.length, e));
        try {
            kbd.setSelectionRange(s, e);
        }
        catch (err) { /* stub */ }
        kbdBefore = null;
        rememberKbd();
        // rememberKbd reads the selection back; a stub or a browser
        // that dropped it must not lose the seeded cursor.
        kbdSelStart = s;
        kbdSelEnd = e;
        focusKeyboard();
        releaseKbdPending();
    }
    function flushKbd(force) {
        var cur = kbd.value;
        var prev = kbdPrev;
        var ps = kbdSelStart;
        var pe = kbdSelEnd;
        var before = kbdBefore;
        kbdBefore = null;
        if (before) {
            ps = before.start;
            pe = before.end;
        }
        if (kbdField === "SELECT") {
            // A select jumps to an option by its first letter; send the
            // typed character and start the mirror over.
            if (cur && cur !== prev) {
                var tmsg = { type: "text", text: cur.slice(-1) };
                if (force)
                    send(tmsg);
                else
                    sendKbdMsg(tmsg);
            }
            kbd.value = "";
            kbdPrev = "";
            kbdSelStart = 0;
            kbdSelEnd = 0;
            return;
        }
        // Common prefix + common suffix: the changed range is what is
        // left between them, wherever in the text it sits.
        var p = 0;
        var maxP = Math.min(prev.length, cur.length);
        while (p < maxP && prev.charCodeAt(p) === cur.charCodeAt(p))
            p++;
        var sfx = 0;
        var maxS = Math.min(prev.length - p, cur.length - p);
        while (sfx < maxS
            && prev.charCodeAt(prev.length - 1 - sfx)
                === cur.charCodeAt(cur.length - 1 - sfx))
            sfx++;
        var start = p;
        var end = prev.length - sfx;
        var text = cur.slice(p, cur.length - sfx);
        var sel = kbdSelection();
        if (before && before.range
            && (before.inputType === "insertReplacementText"
                || before.inputType === "insertFromPaste"
                || before.inputType === "insertFromDrop")
            && before.range.start >= 0
            && before.range.end >= before.range.start
            && before.range.end <= prev.length) {
            // Gboard suggestion / autocorrect: the browser tells us
            // the exact range being replaced — trust it over the
            // character diff (repeated letters make diffs ambiguous).
            start = before.range.start;
            end = before.range.end;
            if (typeof before.data === "string") {
                text = before.data;
            }
            else {
                var rIns = cur.length - (prev.length - (end - start));
                text = rIns > 0 ? cur.slice(start, start + rIns) : "";
            }
        }
        else if (before && before.inputType === "insertFromPaste"
            && typeof before.data === "string") {
            // Paste replaces the selection even when the pasted text
            // equals what was selected (the value diff would be empty
            // and the page selection would stay selected).
            start = ps;
            end = pe;
            text = before.data;
        }
        else if (pe > ps && sel[0] === sel[1]) {
            // A selection was replaced (paste, type-over, delete): the
            // selection range is the truth even when repeated
            // characters make the prefix/suffix diff ambiguous.
            var insLen = cur.length - (prev.length - (pe - ps));
            if (insLen >= 0 && sel[0] >= insLen
                && prev.length - (pe - ps) + insLen === cur.length) {
                start = ps;
                end = pe;
                text = cur.slice(sel[0] - insLen, sel[0]);
            }
        }
        if (start === end && text === "") {
            rememberKbd();
            return;
        }
        if (kbdPassword && text) {
            // Never send mirror bullets back as if they were typed.
            text = text.split("•").join("");
            if (start === end && text === "") {
                rememberKbd();
                return;
            }
        }
        var msg = {
            type: "edit",
            start: start,
            end: end,
            text: text,
            deleteBefore: Math.max(0, ps - start),
            deleteAfter: Math.max(0, end - pe),
        };
        if (kbdSyncKnown)
            msg.expectedLength = prev.length;
        if (force)
            send(msg);
        else
            sendKbdMsg(msg);
        rememberKbd();
        if (kbd.value.length > 10000) {
            // Too long to mirror exactly: drop to cursor-relative
            // edits from an empty mirror rather than diffing stale.
            kbd.value = "";
            kbdPrev = "";
            kbdSelStart = 0;
            kbdSelEnd = 0;
            kbdSyncKnown = false;
        }
    }
    kbd.addEventListener("beforeinput", function (ev) {
        var sel = kbdSelection();
        var range = null;
        try {
            if (ev && ev.getTargetRanges) {
                var ranges = ev.getTargetRanges();
                if (ranges && ranges.length
                    && typeof ranges[0].startOffset === "number"
                    && typeof ranges[0].endOffset === "number") {
                    range = { start: ranges[0].startOffset,
                        end: ranges[0].endOffset };
                }
            }
        }
        catch (err) { /* older WebView: selection is the range */ }
        kbdBefore = {
            start: sel[0], end: sel[1],
            inputType: ev && ev.inputType,
            data: ev && ev.data,
            range: range,
        };
    });
    // Every input diffs and sends at once — composing or not.
    // Provisional Gboard text is plain text in the page from the
    // first keystroke (no composition, no yellow highlight, no
    // commit step to double-apply a suggestion).
    kbd.addEventListener("input", function () {
        flushKbd();
    });
    kbd.addEventListener("compositionstart", function () {
        kbdComposing = true;
        kbdBefore = null;
    });
    // compositionend needs no message of its own: if the mirror
    // value already holds the final text, this flush sends the
    // last diff; if Gboard updates the value after this event
    // (suggestion picks do), the input event that follows diffs
    // it. Either order applies the change exactly once.
    kbd.addEventListener("compositionend", function () {
        kbdComposing = false;
        flushKbd();
    });
    kbd.addEventListener("blur", function () {
        // Flush first so typed text is not lost, then clear: the
        // page field may change while the keyboard is gone, and
        // the next open re-seeds from the page anyway.
        flushKbd(true);
        kbdDropPending();
        kbdComposing = false;
        kbd.value = "";
        try {
            kbd.setSelectionRange(0, 0);
        }
        catch (err) { /* stub */ }
        kbdPrev = "";
        kbdSelStart = 0;
        kbdSelEnd = 0;
        kbdSyncKnown = false;
        kbdPassword = false;
        kbdBefore = null;
    });
    kbd.addEventListener("keydown", function (ev) {
        var key = ev.key;
        if (key === "Backspace" || key === "Delete") {
            // With mirror text on the deleting side, the input event's
            // edit sends the deletion — sending the key too would
            // delete twice. At the mirror's edge (or an empty mirror)
            // no input event fires, so the key goes here and the page
            // deletes at its real cursor.
            var sel = kbdSelection();
            var hasSelection = sel[1] > sel[0];
            var mirrorDeletes = hasSelection
                || (key === "Backspace" && sel[0] > 0
                    && sel[0] <= kbd.value.length)
                || (key === "Delete" && sel[1] < kbd.value.length);
            if (mirrorDeletes)
                return; // the input diff carries it
            if (kbdComposing)
                return; // Gboard edits its word via input
            ev.preventDefault();
            sendKbdMsg({ type: "key", key: key, code: ev.code || key });
            return;
        }
        if (key === "Enter" || key === "Escape" || key === "Tab"
            || key === "Home" || key === "End"
            || key === "PageUp" || key === "PageDown"
            || key.indexOf("Arrow") === 0) {
            if (key === "Enter")
                flushKbd();
            ev.preventDefault();
            sendKbdMsg({ type: "key", key: key, code: ev.code || key });
            if (key === "ArrowLeft" || key === "ArrowRight") {
                // Keep the mirror cursor where the page cursor went.
                var cur = kbdSelection();
                var next = key === "ArrowLeft"
                    ? Math.max(0, cur[0] - 1)
                    : Math.min(kbd.value.length, cur[1] + 1);
                try {
                    kbd.setSelectionRange(next, next);
                }
                catch (err) { }
                kbdSelStart = next;
                kbdSelEnd = next;
            }
            else if (key !== "Enter" && key !== "Escape") {
                // Up/Down/Home/End/Tab move the page cursor (or focus)
                // somewhere the
                // mirror cannot predict: drop to cursor-relative edits.
                kbd.value = "";
                kbdPrev = "";
                kbdSelStart = 0;
                kbdSelEnd = 0;
                kbdSyncKnown = false;
            }
            // Enter submits a single-line field (search box): dismiss
            // the keyboard like a real browser. In a multi-line field
            // Enter is a newline and the keyboard stays. The mirror
            // gains the newline so later diffs stay exact.
            if (key === "Enter") {
                if (kbdField !== "TEXTAREA" && kbdField !== "EDITABLE") {
                    kbd.blur();
                }
                else {
                    var at = kbdSelection();
                    kbd.value = kbd.value.slice(0, at[0]) + "\n"
                        + kbd.value.slice(at[1]);
                    try {
                        kbd.setSelectionRange(at[0] + 1, at[0] + 1);
                    }
                    catch (err) { }
                    rememberKbd();
                    kbdSelStart = at[0] + 1;
                    kbdSelEnd = at[0] + 1;
                }
            }
        }
    });
    document.addEventListener("keydown", function (ev) {
        if (document.activeElement === kbd)
            return;
        if (document.activeElement === addr)
            return;
        if (ev.key === "Enter" || ev.key === "Escape" || ev.key === "Tab"
            || ev.key.indexOf("Arrow") === 0) {
            send({ type: "key", key: ev.key, code: ev.code || ev.key });
        }
    });
    btnKbd.addEventListener("click", function () { kbd.focus(); });
    // Browser controls, like the buttons on a computer browser: one
    // back button and refresh. Any tap takes control for the user.
    btnBack.addEventListener("click", function () {
        if (btnBack.disabled)
            return;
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
            try {
                tg.sendData("control:muse");
            }
            catch (e) { /* older client */ }
        }
    }
    function takeControl() {
        send({ type: "control", control: "user" });
        control = "user";
        setControlUI();
    }
    function reconnect() {
        retries = 0;
        try {
            if (ws)
                ws.close();
        }
        catch (e) { /* ignore */ }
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
        if (!u)
            return;
        if (tg && tg.openLink) {
            try {
                tg.openLink(u);
            }
            catch (e) { /* ignore */ }
        }
        else {
            try {
                window.open(u, "_blank");
            }
            catch (e) { /* ignore */ }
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
        if (v && v.trim())
            send({ type: "navigate", url: v });
        addr.blur();
    });
    // Like a real browser's address bar: tapping it selects the whole
    // URL, so typing a link replaces it instead of appending to it.
    addr.addEventListener("focus", function () {
        try {
            addr.select();
        }
        catch (e) { /* ignore */ }
    });
    // A long URL scrolled the address bar: put it back at the start
    // on blur, so the beginning (the host) is what shows, not the tail.
    addr.addEventListener("blur", function () {
        try {
            addr.scrollLeft = 0;
        }
        catch (e) { /* ignore */ }
    });
    btnMuse.addEventListener("click", function () {
        if (control === "user")
            returnToMuse();
        else
            takeControl();
    });
    btnReconnect.addEventListener("click", function () { reconnect(); });
    // The socket dies when the WebApp is minimized or Telegram goes to
    // the background — and timers are throttled there, so the backoff
    // retry may not fire until long after the page comes back. Reconnect
    // at once when the page is visible again: the connection should only
    // truly stop when the WebApp is closed. The manual button stays as
    // a fallback.
    function forceReconnect() {
        retries = 0;
        connected = false;
        var old = ws;
        ws = null;
        try {
            if (old)
                old.close();
        }
        catch (e) { /* ignore */ }
        connect();
    }
    function reconnectNow() {
        if (closedByUser)
            return;
        if (ws && ws.readyState === WebSocket.CONNECTING) {
            // A handshake that started before the page was hidden can hang
            // forever; only a fresh one is worth waiting for.
            if (Date.now() - connectStartedAt > 8000)
                forceReconnect();
            return;
        }
        if (ws && ws.readyState === WebSocket.OPEN) {
            // Half-open zombie: minimized/backgrounded WebApps often keep
            // a socket that still reads OPEN but carries nothing (no close
            // event ever fires) — re-entering then showed a frozen page
            // until the relay heartbeat killed it up to a minute later.
            // Probe with an app-level ping; any relay message proves life,
            // silence for 2.5s forces a fresh socket on the same session.
            var sock = ws;
            var probedAt = Date.now();
            try {
                sock.send(JSON.stringify({ type: "ping" }));
            }
            catch (e) {
                forceReconnect();
                return;
            }
            if (probeTimer)
                clearTimeout(probeTimer);
            probeTimer = setTimeout(function () {
                probeTimer = null;
                if (ws === sock && lastMsgAt < probedAt
                    && !document.hidden && !closedByUser) {
                    forceReconnect();
                }
            }, 2500);
            return;
        }
        forceReconnect();
    }
    // While visible, a quiet socket is probed every 15s so a death is
    // found in seconds, not at the next tap (static pages send no
    // frames, so silence alone proves nothing without the probe).
    if (typeof setInterval === "function")
        setInterval(function () {
            if (document.hidden || closedByUser)
                return;
            if (ws && ws.readyState === WebSocket.OPEN
                && Date.now() - lastMsgAt > 15000)
                reconnectNow();
        }, 5000);
    document.addEventListener("visibilitychange", function () {
        if (!document.hidden)
            reconnectNow();
        else
            cancelAllPointers(); // a touch down when the page hides is dead — end it in Chrome too
    });
    window.addEventListener("pageshow", function () { reconnectNow(); });
    window.addEventListener("focus", function () { reconnectNow(); });
    window.addEventListener("online", function () { reconnectNow(); });
    setControlUI();
    connect();
})();
