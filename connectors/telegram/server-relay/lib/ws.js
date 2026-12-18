// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): WebApp WebSocket: heartbeat, origin check, viewer input.
// TypeScript source (stage 13); lib/ws.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import WebSocket from "ws";
import { WebSocketServer } from "ws";
import { isTokenExpired } from "./auth.js";
import { verifyInitData } from "./initdata.js";
import { assertSafeNavigationUrl } from "./ssrf.js";
import { INITDATA_OWNER_ID, INITDATA_REQUIRED, INITDATA_SECRET, RELAY_PUBLIC_URL, TOKEN_TTL_MS, authLimiter, tabViewport } from "./config.js";
import { getClientIp, isLoopbackAddr, log, safeEqual, sleep } from "./util.js";
import { SSRF_OPTS, guardFinalUrl } from "./runtime-state.js";
import { closeSession, sessions } from "./session.js";
import { activateTab, activeTab, closeTab, newTab, resolveAddress, stateMessage, syncSessionFromTab } from "./tabs.js";
import { broadcastState, noteViewerInput, sendFirstFrame, startScreencast, stopScreencast, watchScreencast } from "./screencast.js";
import { goHistory, refreshActive } from "./page.js";
import { correctPinchScale, gestureZoom, readPageScale, resyncScale } from "./zoom.js";
import { KEY_CODES, applyComposition, applyKeyboardEdit, enqueueKeyboard, maybeShowKeyboard } from "./keyboard.js";
// Attach the WebApp WebSocket endpoint to the HTTP server
// (called once by server.js). Returns the WebSocketServer.
export function attachWebSocket(server) {
    const wss = new WebSocketServer({
        server, path: "/ws", maxPayload: 1024 * 1024,
    });
    // Heartbeat: Cloudflare closes a WebSocket after ~100s with no data in
    // either direction, and its edge restarts drop long-lived sockets.
    // Ping every 30s; a socket that stops answering pong is terminated.
    // Browsers answer ping automatically, so the WebApp needs no code for
    // this — and the client's auto-reconnect reopens a dropped socket on
    // the same session. (No gzip/brotli on the screencast path: JPEG
    // frames are already compressed — re-compressing them would burn CPU
    // for ~0 bytes saved.)
    const WS_HEARTBEAT_MS = Number(process.env.WS_HEARTBEAT_MS || 30000);
    const heartbeat = setInterval(() => {
        for (const client of wss.clients) {
            // A token that expired while the socket was open must not keep
            // streaming: the connect-time check alone leaves a leaked token
            // alive until the socket drops. 4401 is terminal for the WebApp
            // (it shows "reopen from the bot" and stops retrying).
            if (client.sessionId) {
                const session = sessions.get(client.sessionId);
                if (session && isTokenExpired(session, TOKEN_TTL_MS)) {
                    try {
                        client.close(4401, "token expired");
                    }
                    catch { /* ignore */ }
                    continue;
                }
            }
            if (client.isAlive === false) {
                try {
                    client.terminate();
                }
                catch { /* ignore */ }
                continue;
            }
            client.isAlive = false;
            try {
                client.ping();
            }
            catch { /* ignore */ }
        }
    }, WS_HEARTBEAT_MS);
    heartbeat.unref();
    // The WebApp page is served from this relay itself, so a browser's
    // Origin on the upgrade is the relay's own origin (or a loopback
    // origin in local tests). Anything else is a page from another site
    // trying to drive the browser — refused. A missing Origin (non-browser
    // clients, e.g. tests) is allowed: the session token still gates them.
    function wsOriginAllowed(req) {
        const origin = req.headers.origin || "";
        if (!origin)
            return true;
        let u;
        try {
            u = new URL(origin);
        }
        catch {
            return false;
        }
        if (isLoopbackAddr(u.hostname))
            return true;
        if (RELAY_PUBLIC_URL) {
            try {
                if (u.origin === new URL(RELAY_PUBLIC_URL).origin)
                    return true;
            }
            catch { /* ignore */ }
        }
        const reqHost = String(req.headers.host || "").split(":")[0].toLowerCase();
        return u.hostname.toLowerCase() === reqHost;
    }
    wss.on("connection", async (ws, req) => {
        if (!wsOriginAllowed(req)) {
            ws.close(4403, "bad origin");
            return;
        }
        // Plain ws is only ever allowed from loopback (local tests) or
        // behind a TLS-terminating proxy (nginx/Cloudflare, which sets
        // X-Forwarded-Proto: https). Anything else is refused.
        const wsSecure = req.socket.encrypted === true
            || req.headers["x-forwarded-proto"] === "https";
        if (!wsSecure && !isLoopbackAddr(req.socket.remoteAddress)) {
            ws.close(4403, "plain ws not allowed");
            return;
        }
        ws.isAlive = true;
        ws.on("pong", () => { ws.isAlive = true; });
        const url = new URL(req.url, "http://localhost");
        const sid = url.searchParams.get("s") || "";
        const token = url.searchParams.get("t") || "";
        const ip = getClientIp(req);
        if (authLimiter.isLocked(`ws:${ip}`) || authLimiter.isLocked(`ws-sid:${sid}`)) {
            ws.close(4429, "too many attempts");
            return;
        }
        const session = sessions.get(sid);
        if (!session) {
            authLimiter.recordFailure(`ws:${ip}`);
            log(`ws auth failed (unknown session) from ${ip}`);
            ws.close(4401, "bad session or token");
            return;
        }
        if (isTokenExpired(session, TOKEN_TTL_MS)) {
            // An expired token is not an attack: do not count it as a failure.
            // The owner reopens from the bot, which issues a fresh token.
            ws.close(4401, "token expired");
            return;
        }
        if (!safeEqual(token, session.token)) {
            authLimiter.recordFailure(`ws:${ip}`);
            authLimiter.recordFailure(`ws-sid:${sid}`);
            log(`ws auth failed ${sid} from ${ip}`);
            ws.close(4401, "bad session or token");
            return;
        }
        session.lastSeen = Date.now();
        ws.sessionId = sid; // heartbeat re-checks this socket's token expiry
        // Register the socket handlers BEFORE any await (and before the
        // viewer joins): a disconnect during the screencast start must
        // still run the close handler, or the viewer leaks in `viewers`
        // forever (row 26). The message handler is registered here too, so
        // an `init` sent at once is never lost.
        ws.on("message", async (raw) => {
            let msg;
            try {
                msg = JSON.parse(raw.toString());
            }
            catch {
                return;
            }
            session.lastSeen = Date.now();
            if (INITDATA_REQUIRED && ws.pendingInit) {
                if (msg.type === "init" && typeof msg.initData === "string") {
                    const v = verifyInitData(msg.initData, INITDATA_SECRET, INITDATA_OWNER_ID);
                    if (v.ok) {
                        ws.pendingInit = false;
                        clearTimeout(ws.initTimer);
                        log(`viewer verified ${sid} user ${v.user.id}`);
                        session.viewers.add(ws);
                        log(`viewer connected ${sid}`);
                        // Re-entry must paint fast: state and the first frame go
                        // out at once; the screencast start and the page-info
                        // refresh (remote tabs: real round trips) finish behind
                        // them and broadcast when done.
                        if (ws.readyState === WebSocket.OPEN)
                            ws.send(JSON.stringify(stateMessage(session)));
                        try {
                            const tab = activeTab(session);
                            if (tab) {
                                void sendFirstFrame(tab, [ws]);
                                await startScreencast(tab);
                                watchScreencast(session, tab);
                            }
                            await refreshActive(session);
                            broadcastState(session);
                        }
                        catch (err) {
                            log(`screencast start failed ${sid}: ${err.message || err}`);
                        }
                    }
                    else if (v.ok === false) {
                        log(`ws initData failed (${v.reason}) ${sid}`);
                        ws.close(4401, "bad initData");
                    }
                }
                return; // ignore everything else until the WebApp is verified
            }
            try {
                if (msg.type === "ping") {
                    // App-level liveness probe (re-entry after minimize): the
                    // WebApp cannot see protocol pings, so it asks and the
                    // relay answers at once; no answer = half-open socket.
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: "pong" }));
                    }
                    return;
                }
                if (msg.type === "control"
                    && (msg.control === "muse" || msg.control === "user")) {
                    // The bottom button is a toggle: "back to Muse" or "back to
                    // manual control". Either side sets it explicitly; anything
                    // else is ignored.
                    session.control = msg.control;
                    broadcastState(session);
                    log(`control -> ${msg.control} ${sid}`);
                    return;
                }
                if (msg.type === "close-browser") {
                    // The owner closed the browser from the WebApp menu: shut
                    // the session down. The skill's stored session is NOT
                    // cleared here — the next /openmebrowser shows the
                    // expired-session hint and /browser opens fresh.
                    await closeSession(session);
                    return;
                }
                // Any input takes control for the user and pauses Muse's commands.
                if (msg.type === "mouse" || msg.type === "wheel"
                    || msg.type === "key" || msg.type === "text"
                    || msg.type === "edit" || msg.type === "composition"
                    || msg.type === "touch" || msg.type === "action"
                    || msg.type === "navigate" || msg.type === "tab-new"
                    || msg.type === "tab-activate" || msg.type === "tab-close"
                    || msg.type === "zoom" || msg.type === "pinchZoom") {
                    if (session.control !== "user") {
                        session.control = "user";
                        broadcastState(session);
                        log(`control -> user ${sid}`);
                    }
                    // Any input also marks the session active and resumes a stream
                    // paused for idleness, so the next frame follows the finger.
                    // Keyboard input and a tap's release also flush the ack
                    // pacer, so their result frame is captured at once.
                    void noteViewerInput(session, {
                        flushAck: msg.type === "key" || msg.type === "text"
                            || msg.type === "edit" || msg.type === "composition"
                            || msg.type === "zoom" || msg.type === "pinchZoom"
                            || (msg.type === "touch" && msg.kind === "touchEnd"),
                        // Row 78: zoom IS motion. Keeping full-size frames
                        // through slider/pinch zoom was a measured lag source;
                        // light frames follow the gesture and the settled
                        // full-viewport screenshot restores sharpness after.
                        motion: (msg.type === "touch" && msg.kind === "touchMove")
                            || msg.type === "wheel" || msg.type === "zoom"
                            || msg.type === "pinchZoom",
                    }).catch(() => { });
                }
                // Input payloads are validated before they reach CDP: unknown
                // mouse kinds and out-of-range values are dropped, coordinates
                // are clamped to the 1280x900 viewport (pointer mapping can
                // round a pixel past the edge), text is capped.
                //
                // Coordinates arrive in the 1280x900 frame space, but CDP
                // input coordinates are CSS (layout-viewport) pixels: at page
                // scale S the layout viewport is 1280/S x 900/S, so every
                // input coordinate is divided by S before it reaches Chrome —
                // otherwise a tap at the frame centre lands at the viewport's
                // bottom-right corner (row 56). At scale 1 the division is a
                // no-op, so normal-zoom behaviour does not change. The relay
                // is the only thing that sets the scale (zoom slider, live
                // pinch zoom, pinch correction), so lastPageScale tracks it;
                // it starts at 1 and is reset on navigation. The division
                // always uses the scale in force when the message arrives —
                // the scale can change during a pinch now (the live zoom
                // sets it), but a pinch move's two points are always divided
                // by the same scale, so the finger-distance ratio Chrome
                // uses for the zoom is unchanged and the correction still
                // works.
                const pageScale = (() => {
                    const s = session.lastPageScale;
                    return Number.isFinite(s) && s > 0 ? s : 1;
                })();
                // A frame-space coordinate -> a CSS coordinate: divide by the
                // page scale, round to an integer (the client sends integers),
                // clamp to the viewport.
                const cssCoord = (v, max) => {
                    const n = Number(v);
                    if (!Number.isFinite(n))
                        return 0;
                    return Math.max(0, Math.min(max, Math.round(n / pageScale)));
                };
                const cssOptCoord = (v, dflt, max) => {
                    const n = Number(v);
                    return Number.isFinite(n)
                        ? Math.max(0, Math.min(max, Math.round(n / pageScale))) : dflt;
                };
                // All driving input goes to the active tab.
                const tab = activeTab(session);
                if (!tab)
                    return;
                const vp = tabViewport(tab); // row 80: measured, not assumed
                if (msg.type === "mouse") {
                    const { kind, button } = msg;
                    if (kind !== "mousePressed" && kind !== "mouseReleased"
                        && kind !== "mouseMoved")
                        return;
                    const b = button || "left";
                    if (b !== "left" && b !== "middle" && b !== "right" && b !== "none")
                        return;
                    const mouseParams = {
                        type: kind, x: cssCoord(msg.x, vp.width), y: cssCoord(msg.y, vp.height),
                        button: b,
                        clickCount: kind === "mousePressed" || kind === "mouseReleased" ? 1 : 0,
                    };
                    if (kind === "mouseMoved") {
                        // High-frequency moves must not queue behind a slow CDP
                        // round trip (remote Chrome especially): the send writes
                        // to the socket synchronously, in order, so not awaiting
                        // it cannot reorder the moves — it only stops one slow
                        // reply from serialising the whole gesture. Press and
                        // release stay awaited.
                        tab.cdp.send("Input.dispatchMouseEvent", mouseParams).catch(() => { });
                    }
                    else {
                        await tab.cdp.send("Input.dispatchMouseEvent", mouseParams);
                        if (kind === "mouseReleased") {
                            void maybeShowKeyboard(session, { immediate: true });
                            setTimeout(() => { maybeShowKeyboard(session); }, 150)
                                .unref();
                        }
                    }
                }
                else if (msg.type === "touch") {
                    // Touch from a phone: a mouse drag does not scroll a page on
                    // a touch screen, so forward the touches themselves. At most
                    // 5 simultaneous points; each point needs a finite integer id
                    // and finite coordinates, clamped to the 1280x900 viewport.
                    // touchEnd/touchCancel carry NO points (the CDP contract is
                    // touchPoints: [] — a point there is a protocol violation,
                    // and an empty end also ends every finger at once). Points
                    // a client sends with an end/cancel are ignored, not
                    // rejected, so an older cached WebApp keeps working.
                    const kind = msg.kind;
                    if (kind !== "touchStart" && kind !== "touchMove"
                        && kind !== "touchEnd" && kind !== "touchCancel")
                        return;
                    const points = Array.isArray(msg.points) ? msg.points : null;
                    let touchPoints = [];
                    if (kind === "touchStart" || kind === "touchMove") {
                        if (!points || points.length === 0 || points.length > 5)
                            return;
                        for (const p of points) {
                            if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)
                                || !Number.isInteger(p.id))
                                return;
                            touchPoints.push({
                                x: cssCoord(p.x, vp.width),
                                y: cssCoord(p.y, vp.height),
                                id: p.id,
                            });
                        }
                    }
                    else {
                        if (points && points.length > 5)
                            return;
                        touchPoints = [];
                    }
                    // Pinch zoom is 1:1: the points are divided by the current
                    // page scale (both by the same scale, so the finger-distance
                    // ratio — and the zoom — is unchanged) and otherwise go to
                    // Chrome exactly as the client sent them — no damping, no
                    // per-event cap. The zoom factor Chrome computes from the
                    // finger-distance ratio then follows the user's own speed,
                    // however fast or slow the pinch is. (The 12% damping cap
                    // from row 39 was removed: it lagged the zoom behind the
                    // fingers and then jumped to catch up.) The client sends no
                    // touchMove during a pinch at all — the zoom is applied
                    // live via setPageScaleFactor (see pinchZoom), and on
                    // release the correction sets the exact final scale — so
                    // there is no replay gesture to double-apply. An older
                    // cached client may still send one corrected move on
                    // release; it is divided the same way and the correction
                    // still sets the exact scale. Chrome's pinch scale
                    // accumulates per move event (live probe 2026-12-08:
                    // 200->300 in 1 move = 1.30, in 10 moves = 3.01), which
                    // is why no touchMove is sent during a pinch at all.
                    //
                    // Pinch bookkeeping happens HERE, in this synchronous prefix
                    // — not after the dispatch below: the ws message handler is
                    // not serialised, so a second touch event in the same burst
                    // must see the record already claimed, taken or cleared.
                    // The baseline scale for the correction is read before the
                    // start dispatch: the start is awaited, and the pipelined
                    // move that follows would overtake a read fired after it —
                    // the baseline would come back as the post-move scale and
                    // the correction would zoom twice (the giant zoom in the
                    // 2026-12-09 video). Only a pinch with no record reads one:
                    // the release sequence re-starts the SAME pinch (touchEnd,
                    // touchStart, one move, touchEnd), and a fresh read there
                    // would race the pipelined move the same way — the original
                    // baseline (read when the second finger first went down) is
                    // kept instead.
                    let pinchToCorrect = null;
                    if (kind === "touchStart" && touchPoints.length === 2) {
                        if (!session.pinch) {
                            // A pinch starts: claim the record now, with the
                            // baseline read above. The read is awaited (with a
                            // timeout) by the correction, not here.
                            session.pinch = {
                                baseline: readPageScale(tab),
                                // Row 66: the fallback is the confirmed scale (a scale
                                // a read actually returned), not the optimistic
                                // lastPageScale — the pinch target must be relative to
                                // a scale Chrome really has.
                                fallback: session.confirmedScale
                                    || session.lastPageScale || 1,
                                // Row 65: the fingers' midpoint at the pinch start
                                // (the release correction anchors there); the live
                                // pinchZoom messages keep it current. FRAME coords
                                // (the client's own points, before the scale
                                // division) — the correction passes them to
                                // gestureZoom as a frame point, and pinchZoom stores
                                // frame coords too, so the record must be frame
                                // throughout. Storing the divided CDP points here
                                // double-divides in the correction (row 69).
                                midX: (points[0].x + points[1].x) / 2,
                                midY: (points[0].y + points[1].y) / 2,
                                // Row 69: the two live fingers (CSS coords + ids), so
                                // a live pinchZoom can move THESE points instead of
                                // starting a new pinch — Chrome sees one continuous
                                // two-finger gesture. startDistance is the finger
                                // distance at the pinch start (CSS px); a pinchZoom
                                // ratio is relative to it.
                                points: [
                                    { x: touchPoints[0].x, y: touchPoints[0].y, id: touchPoints[0].id },
                                    { x: touchPoints[1].x, y: touchPoints[1].y, id: touchPoints[1].id },
                                ],
                                startDistance: Math.hypot(touchPoints[1].x - touchPoints[0].x, touchPoints[1].y - touchPoints[0].y),
                            };
                        }
                        // else: the release's touchStart re-starts the SAME pinch
                        // — it keeps its original baseline.
                    }
                    else if (kind === "touchStart" && touchPoints.length === 1) {
                        // A lone finger is a new gesture (or the re-start after a
                        // pinch release): any pinch record left over from an
                        // earlier gesture — e.g. a pinch that barely moved and
                        // never sent a ratio — is stale and must not be reused
                        // by the next pinch.
                        session.pinch = null;
                    }
                    else if (kind === "touchEnd") {
                        // A pinch release carries the target ratio: take the
                        // record NOW, so the re-start that follows cannot clear
                        // it first, and correct the scale once the end lands
                        // (see below). A plain end is the FIRST end of the
                        // release sequence, and the record stays for the
                        // release's own correction.
                        const ratio = Number(msg.pinchRatio);
                        if (session.pinch && Number.isFinite(ratio) && ratio > 0) {
                            pinchToCorrect = {
                                pinch: session.pinch, ratio,
                                userSeq: session.zoomUserSeq || 0,
                            };
                            session.pinch = null;
                        }
                    }
                    else if (kind === "touchCancel") {
                        session.pinch = null;
                    }
                    if (kind === "touchMove") {
                        // Same pipelining as mouseMoved above: a fast move stream
                        // must not queue behind a slow CDP round trip. Lifecycle
                        // events (start/end/cancel) stay awaited, so the touch
                        // state Chrome sees can never overtake them.
                        tab.cdp.send("Input.dispatchTouchEvent", {
                            type: kind, touchPoints,
                        }).catch(() => { });
                    }
                    else {
                        // Row 70 (bug 2): a pinch release (this touchEnd carries
                        // a pinchRatio) is forwarded as touchCancel, not
                        // touchEnd. A touchEnd after barely-moved fingers is a
                        // TAP in Chrome — a pinch that barely moved would tap
                        // whatever sits under the lifting finger. touchCancel
                        // ends the sequence without ever producing a tap, and
                        // the zoom the pinch applied stays (the correction below
                        // still runs — it is triggered by the message, not by
                        // the forwarded type). A plain touchEnd (a real tap, no
                        // pinchRatio) is forwarded unchanged, so tapping still
                        // works.
                        const forwardKind = (kind === "touchEnd" && pinchToCorrect)
                            ? "touchCancel" : kind;
                        await tab.cdp.send("Input.dispatchTouchEvent", {
                            type: forwardKind, touchPoints,
                        });
                    }
                    if (kind === "touchEnd") {
                        // A tap may have focused a text field: sync the keyboard
                        // mirror from the page at once (show-only, so a focus
                        // that has not settled yet cannot flicker the keyboard
                        // shut), then again after 150ms to settle show/hide and
                        // catch fields a click handler focuses late.
                        void maybeShowKeyboard(session, { immediate: true });
                        setTimeout(() => { maybeShowKeyboard(session); }, 150).unref();
                        // A pinch release carries the target ratio: correct the
                        // scale Chrome reached to the scale the fingers asked
                        // for (see correctPinchScale).
                        if (pinchToCorrect) {
                            void noteViewerInput(session, { motion: true, flushAck: true }).catch(() => { });
                            void correctPinchScale(session, tab, pinchToCorrect.pinch, pinchToCorrect.ratio, pinchToCorrect.userSeq)
                                .then(() => {
                                // The corrected page may be fully static (no
                                // repaint, no screencast frames): send one fresh
                                // frame so the view does not sit frozen on the
                                // pre-correction frame.
                                if (!session.closed)
                                    sendFirstFrame(tab, session.viewers);
                                // The scale changed: broadcast state so the zoom
                                // slider moves to the new scale (two-way sync).
                                if (!session.closed)
                                    broadcastState(session);
                            })
                                .catch(() => { });
                        }
                    }
                }
                else if (msg.type === "pinchZoom") {
                    // Live pinch zoom (round 4 stage 2, rows 57-58): during a
                    // pinch the client sends the current finger-distance ratio
                    // (throttled to ~30/sec) instead of a CSS preview. The
                    // relay zooms with a REAL two-finger touch pinch (row 69):
                    // Chrome's own pinch scales around the fingers' midpoint
                    // and pans the visual viewport, so the midpoint stays fixed
                    // on both axes on any page — the old setPageScaleFactor +
                    // scrollBy could not fix the anchor where the page cannot
                    // scroll (horizontally almost never; either axis on a
                    // short page), and the synthesised pinch gesture cannot
                    // zoom out at all on real Chrome (row 69). The live scale
                    // is the pinch-start scale times the ratio, so the page
                    // follows the fingers. No touchMove is sent during a pinch
                    // (Chrome's pinch scale accumulates per move event), so
                    // this gesture IS the live feedback — and the CSS
                    // shrink-preview is gone (row 57).
                    // The pinch record (claimed at the two-finger touchStart)
                    // holds the start scale; without a record there is no pinch
                    // in progress and the message is ignored. The gesture is
                    // coalesced inside gestureZoom (one in flight, the latest
                    // target pending), so a fast drag does not queue gestures
                    // behind a slow remote Chrome. The anchor is the fingers'
                    // midpoint (frame coords, sent by the client — row 60); an
                    // older client sends no midpoint, so fall back to the
                    // viewport centre. The midpoint is kept on the pinch
                    // record so the release correction anchors there too.
                    //
                    // The start scale is the record's BASELINE — the live scale
                    // read when the second finger went down — not the fallback
                    // (row 69 race): the fallback is the confirmed scale, which
                    // can still be stale at touchStart (a zoom's async scale
                    // read has not landed yet, so confirmedScale is the
                    // pre-zoom value and the target comes out wrong — e.g. a
                    // pinch-out from scale 3 computed from a stale 1, landing
                    // at 1.0 instead of 1.5 and never converging because the
                    // minimum-distance clamp then pins every correction to the
                    // same distance). The baseline promise is created once at
                    // touchStart and cached, so awaiting it here is cheap after
                    // the first message; it falls back to the fallback only if
                    // the read never resolves.
                    const ratio = Number(msg.ratio);
                    if (!session.pinch || !Number.isFinite(ratio) || ratio <= 0)
                        return;
                    const baseline = await Promise.race([
                        session.pinch.baseline,
                        sleep(500).then(() => null),
                    ]);
                    const from = (baseline !== null && baseline !== undefined
                        && Number.isFinite(baseline) && baseline > 0)
                        ? baseline : session.pinch.fallback;
                    if (!Number.isFinite(from) || from <= 0)
                        return;
                    const target = Math.max(1, from * ratio);
                    const mx = Number(msg.midX);
                    const my = Number(msg.midY);
                    const ax = Number.isFinite(mx) ? mx : vp.width / 2;
                    const ay = Number.isFinite(my) ? my : vp.height / 2;
                    session.pinch.midX = ax;
                    session.pinch.midY = ay;
                    void gestureZoom(session, tab, target, ax, ay);
                }
                else if (msg.type === "zoom") {
                    // The zoom slider (0-100, logarithmic, cap 3): zoom with a
                    // synthesised pinch gesture centred on the viewport centre
                    // (row 65) — Chrome's own pinch keeps the centre fixed on
                    // both axes on any page. The old setPageScaleFactor +
                    // scrollBy anchored at the scroll offset and could not fix
                    // the anchor where the page cannot scroll (horizontally
                    // almost never; either axis on a short page), so the zoom
                    // went top-left / middle-left. Out-of-range values are
                    // clamped, not rejected, so a drag past the track's end
                    // still lands on the cap. Fire-and-forget (row 59): the
                    // gesture is coalesced inside gestureZoom (one in flight,
                    // the latest target pending), so a fast drag does not queue
                    // gestures behind a slow remote Chrome — the screencast
                    // delivers the frames and the state broadcast keeps the
                    // slider in sync.
                    const v = Number(msg.value);
                    if (!Number.isFinite(v))
                        return;
                    const clampedV = Math.max(0, Math.min(100, v));
                    const scale = Math.pow(3, clampedV / 100);
                    void gestureZoom(session, tab, scale, vp.width / 2, vp.height / 2);
                }
                else if (msg.type === "wheel") {
                    const deltaX = Number(msg.deltaX) || 0;
                    const deltaY = Number(msg.deltaY) || 0;
                    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)
                        || Math.abs(deltaX) > 10000 || Math.abs(deltaY) > 10000)
                        return;
                    await tab.cdp.send("Input.dispatchMouseEvent", {
                        type: "mouseWheel",
                        x: cssOptCoord(msg.x, Math.round(vp.width / 2 / pageScale), vp.width),
                        y: cssOptCoord(msg.y, Math.round(vp.height / 2 / pageScale), vp.height),
                        deltaX, deltaY,
                    });
                }
                else if (msg.type === "key") {
                    const key = String(msg.key || "");
                    if (!key || key.length > 30)
                        return;
                    const code = String(msg.code || key);
                    if (!code || code.length > 40)
                        return;
                    const vk = KEY_CODES[key];
                    const params = { type: "keyDown", key, code };
                    if (vk) {
                        params.windowsVirtualKeyCode = vk;
                        params.nativeVirtualKeyCode = vk;
                    }
                    if (key.length === 1)
                        params.text = key;
                    await enqueueKeyboard(session, async () => {
                        await tab.cdp.send("Input.dispatchKeyEvent", params);
                        await tab.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
                    });
                }
                else if (msg.type === "text") {
                    const text = String(msg.text || "");
                    if (text && text.length <= 10000) {
                        await enqueueKeyboard(session, () => tab.cdp.send("Input.insertText", { text }));
                    }
                }
                else if (msg.type === "edit") {
                    // Row 75: atomic range edit from the seeded mirror,
                    // serialised with every other keyboard message (row 77).
                    await enqueueKeyboard(session, () => applyKeyboardEdit(session, tab, msg));
                }
                else if (msg.type === "composition") {
                    // Row 77: legacy composition messages, applied as
                    // plain edits (no page IME composition, no highlight).
                    await enqueueKeyboard(session, () => applyComposition(session, tab, msg));
                }
                else if (msg.type === "action") {
                    // Back / forward move through the tab's real history:
                    // Page.goBack / Page.goForward were removed from Chrome 158,
                    // so they only answer "'Page.goBack' wasn't found". Reload
                    // repaints on its own. Best-effort: a failure is logged.
                    const act = msg.action;
                    if (act !== "back" && act !== "forward" && act !== "reload")
                        return;
                    try {
                        let moved = false;
                        if (act === "back")
                            moved = await goHistory(tab, -1);
                        else if (act === "forward")
                            moved = await goHistory(tab, +1);
                        else
                            await tab.cdp.send("Page.reload", { ignoreCache: false });
                        await sleep(400);
                        // Row 67: the refresh is best-effort on its own, so it
                        // cannot skip the state broadcast below.
                        try {
                            await refreshActive(session);
                        }
                        catch { /* best-effort */ }
                        // A restored page may be fully static (bfcache) and emit no
                        // screencast frames — one screenshot so the display updates.
                        if (moved)
                            sendFirstFrame(tab, session.viewers);
                        // Row 67: re-read the restored page's actual scale before
                        // broadcasting — a bfcache restore keeps the old zoom, and
                        // broadcasting the navigation reset (1) would leave the
                        // slider at 0 while the page is still zoomed (f13).
                        await resyncScale(session, tab);
                    }
                    catch (err) {
                        log(`nav action ${act} failed ${session.id}: ${err.message || err}`);
                    }
                }
                else if (msg.type === "navigate") {
                    // Address bar: the text is a URL or search words; the relay
                    // resolves it (see resolveAddress) and guards it like any
                    // other navigation. Best-effort, failures are logged.
                    const target = resolveAddress(msg.url);
                    if (!target)
                        return;
                    try {
                        await assertSafeNavigationUrl(target, SSRF_OPTS);
                    }
                    catch {
                        log(`address bar blocked ${session.id}`);
                        return;
                    }
                    try {
                        await tab.cdp.send("Page.navigate", { url: target });
                        await sleep(800);
                        if (!(await guardFinalUrl(tab))) {
                            log(`address bar blocked after redirect ${session.id}`);
                            syncSessionFromTab(session);
                            return;
                        }
                        await refreshActive(session);
                        broadcastState(session);
                    }
                    catch (err) {
                        log(`address bar navigate failed ${session.id}: ${err.message || err}`);
                    }
                }
                else if (msg.type === "tab-new") {
                    try {
                        await newTab(session);
                    }
                    catch (err) {
                        log(`tab-new failed ${session.id}: ${err.message || err}`);
                    }
                }
                else if (msg.type === "tab-activate") {
                    const tabId = msg.tabId;
                    if (typeof tabId !== "string" || !tabId)
                        return;
                    try {
                        await activateTab(session, tabId);
                    }
                    catch (err) {
                        log(`tab-activate failed ${session.id}: ${err.message || err}`);
                    }
                }
                else if (msg.type === "tab-close") {
                    const tabId = msg.tabId;
                    if (typeof tabId !== "string" || !tabId)
                        return;
                    try {
                        await closeTab(session, tabId);
                    }
                    catch (err) {
                        log(`tab-close failed ${session.id}: ${err.message || err}`);
                    }
                }
            }
            catch { /* a failed input must not kill the socket */ }
        });
        ws.on("close", async () => {
            clearTimeout(ws.initTimer);
            session.viewers.delete(ws);
            log(`viewer disconnected ${sid}`);
            if (session.viewers.size === 0) {
                try {
                    await stopScreencast(activeTab(session));
                }
                catch { /* ignore */ }
            }
        });
        // The viewer joins `viewers` only after initData verification (or
        // at once when initData binding is off): until then it gets neither
        // state nor frames (row 1).
        if (INITDATA_REQUIRED) {
            // The live view starts only after the WebApp proves, with its
            // first message, that Telegram really opened it for the owner.
            ws.pendingInit = true;
            ws.initTimer = setTimeout(() => {
                try {
                    ws.close(4401, "initData timeout");
                }
                catch { /* already closed */ }
            }, 10000);
            ws.send(JSON.stringify({ type: "need-init" }));
        }
        else {
            session.viewers.add(ws);
            log(`viewer connected ${sid}`);
            if (ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify(stateMessage(session)));
            try {
                const tab = activeTab(session);
                if (tab) {
                    void sendFirstFrame(tab, [ws]);
                    await startScreencast(tab);
                    watchScreencast(session, tab);
                }
                await refreshActive(session);
                broadcastState(session);
            }
            catch (err) {
                log(`screencast start failed ${sid}: ${err.message || err}`);
            }
        }
    });
    return wss;
}
