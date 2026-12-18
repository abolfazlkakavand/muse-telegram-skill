// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): screencast pacing/adaptive/stall watch, state broadcast.
// TypeScript source (stage 13); lib/screencast.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import WebSocket from "ws";
import { ADAPT_MIN_CHANGE_MS, SCREENCAST_ADAPTIVE, SCREENCAST_IDLE_FPS, SCREENCAST_MAX_FPS, SCREENCAST_MAX_HEIGHT, SCREENCAST_MAX_WIDTH, SCREENCAST_MOTION_HEIGHT, SCREENCAST_MOTION_QUALITY, SCREENCAST_MOTION_SETTLE_MS, SCREENCAST_MOTION_WIDTH, SCREENCAST_QUALITY, SCREENCAST_STALL_MS } from "./config.js";
import { log } from "./util.js";
import { activeTab, stateMessage } from "./tabs.js";
// Row 74 ack pacing: Chrome generates the next screencast frame
// only after the previous one is acked (maxFramesInFlight 1 in
// startScreencast). Acking immediately let a repainting page drive
// encode at display rate — live 2026-12-11: 32.9fps and ~15.8Mbit/s
// of base64 frames on a page the owner was only reading, on a
// 2GB/2-vCPU server. Pacing acks caps generation at
// SCREENCAST_MAX_FPS while interacting (input in the last 2s) and
// SCREENCAST_IDLE_FPS while reading; the frame in hand is always
// forwarded immediately, so pacing adds no display latency, only
// a regular frame interval. 0 fps = uncapped (old behaviour).
export function scheduleFrameAck(session, tab, sessionId) {
    const interacting = Date.now() - (session.lastInputAt || 0) < 2000;
    const fps = interacting ? SCREENCAST_MAX_FPS : SCREENCAST_IDLE_FPS;
    if (!fps) {
        tab.lastFrameAckAt = Date.now();
        tab.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => { });
        return;
    }
    const interval = 1000 / fps;
    const delay = Math.max(0, (tab.lastFrameAckAt || 0) + interval - Date.now());
    tab.pendingFrameAckId = sessionId;
    if (tab.frameAckTimer)
        return;
    tab.frameAckTimer = setTimeout(() => {
        tab.frameAckTimer = null;
        const id = tab.pendingFrameAckId;
        tab.pendingFrameAckId = null;
        tab.lastFrameAckAt = Date.now();
        if (id !== null && id !== undefined) {
            tab.cdp.send("Page.screencastFrameAck", { sessionId: id })
                .catch(() => { });
        }
    }, delay);
    if (typeof tab.frameAckTimer.unref === "function") {
        tab.frameAckTimer.unref();
    }
}
export async function startScreencast(tab) {
    if (tab.screencastOn)
        return;
    // Light performance-first frames (see constants) with ack pacing
    // capping generation. everyNthFrame follows tab.frameSkip: the
    // adaptive rate (see the screencast frame handler) halves it
    // under backlog pressure and steps it back when the viewer
    // drains cleanly; it starts at 1. maxFramesInFlight 1 makes the
    // ack the pacing signal (Chrome's default of 3 would let it
    // run ahead of the pacer).
    const motion = SCREENCAST_ADAPTIVE && tab.castMotion;
    await tab.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: motion ? SCREENCAST_MOTION_QUALITY : SCREENCAST_QUALITY,
        maxWidth: motion ? SCREENCAST_MOTION_WIDTH : SCREENCAST_MAX_WIDTH,
        maxHeight: motion ? SCREENCAST_MOTION_HEIGHT
            : SCREENCAST_MAX_HEIGHT,
        everyNthFrame: tab.frameSkip || 1, maxFramesInFlight: 1,
    });
    tab.screencastOn = true;
    tab.screencastPaused = false; // a running stream is never paused (a new viewer connecting to a paused tab resumes it)
}
// Change the screencast rate for a tab (adaptive rate): restart the
// stream with a new everyNthFrame. Never restarts a paused tab (the
// idle pause owns that state) or a tab with no viewers, and never
// more often than ADAPT_MIN_CHANGE_MS, so it cannot flap.
export async function setFrameSkip(session, tab, skip) {
    if (!tab || !tab.screencastOn || tab.screencastPaused)
        return;
    if (session.viewers.size === 0)
        return;
    if (Date.now() - (session.lastRateChangeAt || 0) < ADAPT_MIN_CHANGE_MS)
        return;
    if ((tab.frameSkip || 1) === skip)
        return;
    tab.frameSkip = skip;
    session.lastRateChangeAt = Date.now();
    log(`frame rate ${skip === 1 ? "full" : "halved"} ${session.id}`);
    try {
        await stopScreencast(tab);
        await startScreencast(tab);
    }
    catch { /* a failed restart retries on the next input */ }
}
export async function stopScreencast(tab) {
    if (!tab || !tab.screencastOn)
        return;
    // Mark it off BEFORE the CDP call lands: a resume racing this stop
    // must restart the stream, not no-op on the stale "on" flag while
    // the stop completes behind it (CDP calls on one session are
    // ordered, so stop-then-start still ends with the stream on).
    tab.screencastOn = false;
    // Row 74: a paced ack must not fire into a stopped/restarted
    // stream (its sessionId belongs to the old stream).
    if (tab.frameAckTimer) {
        clearTimeout(tab.frameAckTimer);
        tab.frameAckTimer = null;
    }
    tab.pendingFrameAckId = null;
    try {
        await tab.cdp.send("Page.stopScreencast");
    }
    catch { /* ignore */ }
}
// The stream was paused for idleness and the viewer did something (or
// the page navigated): restart it, with a fresh one-shot stall watch.
// A failed start leaves the paused flag set, so the next input retries.
export async function resumeScreencast(session) {
    const tab = activeTab(session);
    if (!tab || !tab.screencastPaused)
        return;
    tab.screencastRestarted = false;
    try {
        await startScreencast(tab);
        watchScreencast(session, tab);
    }
    catch { /* next input retries */ }
}
// Any viewer input marks the session active and resumes a paused
// stream. Called for exactly the input message types (touch, mouse,
// key, text, wheel, action, navigate, tab-*).
export async function noteViewerInput(session, opts = {}) {
    session.lastInputAt = Date.now();
    if (opts.flushAck)
        flushFrameAck(session);
    await resumeScreencast(session);
    if (opts.motion && SCREENCAST_ADAPTIVE) {
        const tab = activeTab(session);
        if (tab) {
            void setCastMotion(session, tab, true);
            if (session.castSettleTimer) {
                clearTimeout(session.castSettleTimer);
            }
            session.castSettleTimer = setTimeout(() => {
                session.castSettleTimer = null;
                const t = activeTab(session);
                if (t && !session.closed) {
                    void setCastMotion(session, t, false).then(() => {
                        // The settled page may be static: one sharp frame.
                        if (!session.closed)
                            sendFirstFrame(t, session.viewers);
                    });
                }
            }, SCREENCAST_MOTION_SETTLE_MS);
            if (typeof session.castSettleTimer.unref === "function") {
                session.castSettleTimer.unref();
            }
        }
    }
}
// Row 77: step the screencast resolution down in motion, back
// up when settled (see the constants). Restarting the stream
// is the only way to change maxWidth; transitions are
// hysteresis-guarded by the settle timer, so a scroll burst
// costs one restart in and one out, not one per move.
async function setCastMotion(session, tab, on) {
    if (!tab || !tab.screencastOn || tab.screencastPaused)
        return;
    if (session.viewers.size === 0)
        return;
    if (!!tab.castMotion === on)
        return;
    tab.castMotion = on;
    // If an operator configured identical base/motion frames, a
    // restart would only create a gap; keep the running stream.
    if (SCREENCAST_MOTION_WIDTH === SCREENCAST_MAX_WIDTH
        && SCREENCAST_MOTION_HEIGHT === SCREENCAST_MAX_HEIGHT
        && SCREENCAST_MOTION_QUALITY === SCREENCAST_QUALITY)
        return;
    try {
        await stopScreencast(tab);
        await startScreencast(tab);
    }
    catch { /* a failed restart retries on the next input */ }
}
// Row 75: keyboard/tap input should not wait for the pacing
// timer. Ack pacing holds the NEXT frame's generation until the
// interval passes, so a keystroke landing just after a frame
// waited up to a full interval before Chrome even captured its
// result — part of the typing delay the owner reported. On such
// input, ack a pending frame at once (never more often than
// every 50ms — row 77: 33ms let fast typing force ~30 frame
// generations/sec at full size) and let the pacer re-arm from
// there. Touch-move
// streams do NOT flush: they are already paced, and flushing
// them would unpace scroll generation and raise encode load.
function flushFrameAck(session) {
    const tab = activeTab(session);
    if (!tab || !tab.frameAckTimer)
        return;
    if (Date.now() - (tab.lastFrameAckAt || 0) < 50)
        return;
    clearTimeout(tab.frameAckTimer);
    tab.frameAckTimer = null;
    const id = tab.pendingFrameAckId;
    tab.pendingFrameAckId = null;
    tab.lastFrameAckAt = Date.now();
    if (id !== null && id !== undefined) {
        tab.cdp.send("Page.screencastFrameAck", { sessionId: id })
            .catch(() => { });
    }
}
// First-frame fallback: Page.startScreencast on a fully static page
// emits ZERO frames, so a viewer that connects (or switches) to it
// sees black until something repaints — a restart is the same call
// on the same static page, so it cannot help either. Send one
// screenshot as a frame so the page shows instantly. Fire-and-forget:
// it never blocks the state message and never breaks the connect.
// It deliberately does NOT update lastFrameAt: the screenshot is not
// a screencast frame, and the stall watchdog must still fire if the
// stream itself is dead.
export async function sendFirstFrame(tab, viewers) {
    try {
        const shot = await tab.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: SCREENCAST_QUALITY });
        if (!shot || !shot.data)
            return;
        const frame = JSON.stringify({ type: "frame", data: shot.data });
        for (const ws of viewers) {
            if (ws.readyState === WebSocket.OPEN)
                ws.send(frame);
        }
    }
    catch (err) {
        log(`first frame failed: ${err.message || err}`);
    }
}
// Watch a running screencast: if no frame arrives within the stall
// window after a viewer connects, restart it once so the viewer is
// not left on a black screen forever. A frame that arrived after the
// watch started means the stream is alive and no restart happens.
// A tab that stopped being active is never restarted.
export function watchScreencast(session, tab) {
    if (!tab.screencastOn || tab.screencastRestarted)
        return;
    const startedAt = Date.now();
    setTimeout(async () => {
        if (session.viewers.size === 0 || !tab.screencastOn
            || tab.screencastRestarted)
            return;
        if (tab.id !== session.activeTabId)
            return;
        if (tab.lastFrameAt && tab.lastFrameAt >= startedAt)
            return;
        tab.screencastRestarted = true;
        log(`screencast stalled ${session.id} — restarting`);
        try {
            await stopScreencast(tab);
            await startScreencast(tab);
        }
        catch (err) {
            log(`screencast restart failed ${session.id}: ${err.message || err}`);
        }
    }, SCREENCAST_STALL_MS).unref();
}
export function broadcastState(session) {
    const state = JSON.stringify(stateMessage(session));
    for (const viewer of session.viewers) {
        if (viewer.readyState === WebSocket.OPEN)
            viewer.send(state);
    }
}
