// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): sessions: create/remote/keepalive/close + timers.
// TypeScript source (stage 13); lib/session.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import crypto from "node:crypto";
import WebSocket from "ws";
import { assertSafeNavigationUrl } from "./ssrf.js";
import { pinnedLookupFor } from "./ssrf.js";
import { NOTTE_KEEPALIVE_MS, REMOTE_READY_CALL_MS, REMOTE_READY_MS, REMOTE_READY_POLL_MS, SCREENCAST_IDLE_MS, SCREENCAST_STALL_MS, SESSION_TTL_MS } from "./config.js";
import { log, sleep } from "./util.js";
import { SSRF_OPTS, guardFinalUrl } from "./runtime-state.js";
import { ensureChrome } from "./chrome.js";
import { Cdp, assertSafeCdpUrl, cdpHttp } from "./cdp.js";
import { activeTab, addRemoteTab, addTabForSession, closeRemoteTab, startTargetDiscovery } from "./tabs.js";
import { sendFirstFrame, startScreencast, stopScreencast } from "./screencast.js";
import { startScaleReconciler, stopScaleReconciler } from "./zoom.js";
// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
export const sessions = new Map(); // id -> session
export function newToken() {
    return crypto.randomBytes(24).toString("base64url");
}
export async function createSession(url, opts = {}) {
    if (opts.cdpUrl !== undefined && opts.cdpUrl !== null) {
        return createRemoteSession(url, opts.cdpUrl);
    }
    if (url) {
        try {
            await assertSafeNavigationUrl(url, SSRF_OPTS);
        }
        catch (err) {
            err.status = 403;
            throw err;
        }
    }
    if (!await ensureChrome()) {
        const err = new Error("chrome_unavailable");
        err.status = 503;
        throw err;
    }
    const id = crypto.randomUUID();
    const session = {
        id,
        token: newToken(),
        tokenIssuedAt: Date.now(),
        tabs: [],
        activeTabId: null,
        // The fields below mirror the ACTIVE tab, so the driving code
        // keeps working unchanged (session.cdp is the active tab's CDP).
        targetId: null,
        cdp: null,
        control: "muse",
        createdAt: Date.now(),
        lastSeen: Date.now(),
        lastInputAt: Date.now(), // last viewer input (touch/key/scroll/...) — the idle pause keys off this, not lastSeen (HTTP reads also bump lastSeen)
        viewers: new Set(),
        url: url || "about:blank",
        title: "",
        remote: null, // local Chrome; a remote session carries { cdpUrl, browserCdp }
        browserCdp: null, // local Chrome only: the browser-level socket
        // for Target discovery (see startTargetDiscovery); remote
        // sessions use session.remote.browserCdp instead.
        keepaliveTimer: null, // remote sessions only (see startRemoteKeepalive)
        scaleReconciler: null, // row 67: periodic scale reconciliation (see startScaleReconciler)
        closed: false, // set by closeSession; guards the onClose teardown (row 3)
        // Pinch zoom: the page scale at the start of the current pinch
        // (the correction's baseline) and the scale last known good.
        // A new page loads at scale 1 (see frameNavigated).
        lastPageScale: 1,
        // Row 66: the scale a read actually confirmed (see gestureZoom).
        // lastPageScale is set optimistically to the zoom target while a
        // gesture is in flight; confirmedScale is only ever a value
        // readPageScale returned, so the gesture factor, the "already
        // there" check and the touch division never trust a guess.
        confirmedScale: 1,
        pinch: null,
        // Adaptive frame rate: drops counted in the current window, and
        // when the last drop and the last rate change happened.
        frameDrops: 0,
        frameDropWindowStart: 0,
        lastFrameDropAt: 0,
        lastRateChangeAt: 0,
    };
    sessions.set(id, session);
    let tab;
    try {
        tab = await addTabForSession(session, url);
    }
    catch (err) {
        await closeSession(session);
        throw err;
    }
    // Tabs the page opens itself (target=_blank ads) are tracked from
    // here on (see startTargetDiscovery). Fire-and-forget: discovery
    // failing must never break session creation.
    void startTargetDiscovery(session);
    if (!(await guardFinalUrl(tab))) {
        await closeSession(session);
        const err = new Error("blocked address");
        err.status = 403;
        throw err;
    }
    log(`session created ${id}`);
    startScaleReconciler(session);
    return session;
}
// A session on a REMOTE Chrome (a Notte cloud browser): the caller
// supplies the browser-level CDP WebSocket URL, the relay connects
// to it, creates one target on it and drives that target as a
// flattened session — no local Chrome is spawned and no /json/new
// tab is created. The remote browser itself is never stopped here:
// closing the session only detaches and closes its targets, and
// the Notte session's lifecycle belongs to the caller (the skill).
// Row 54: Notte hands the session back before its Chrome is ready to
// show a page — the bot says "open" at once and the owner stares at a
// black WebApp while Chrome boots. Poll the tab until its document is
// complete and it is past about:blank, so POST /sessions only returns
// once the browser can actually show the page. Bounded (default 10s):
// a slow boot is not an error — the session is returned anyway and
// the WebApp's "starting" state covers the rest. Returns true when
// the tab proved ready, false on timeout (logged, not fatal).
async function waitForRemoteTabReady(tab, session) {
    const deadline = Date.now() + REMOTE_READY_MS;
    while (Date.now() < deadline) {
        if (session.closed)
            return false;
        try {
            const res = await Promise.race([
                tab.cdp.send("Runtime.evaluate", {
                    expression: "({readyState: document.readyState, href: location.href})",
                    returnByValue: true,
                }),
                sleep(REMOTE_READY_CALL_MS).then(() => {
                    throw new Error("readiness probe timed out");
                }),
            ]);
            const v = res && res.result && res.result.value;
            if (v && v.readyState === "complete" && v.href
                && v.href !== "about:blank") {
                return true;
            }
        }
        catch { /* not ready yet: keep polling until the deadline */ }
        await sleep(REMOTE_READY_POLL_MS);
    }
    log(`remote tab not ready after ${REMOTE_READY_MS}ms ${session.id}`);
    return false;
}
async function createRemoteSession(url, cdpUrl) {
    // Validate the remote endpoint before touching anything else: a
    // bad cdp_url fails fast with 400 and never reaches the browser.
    // The check also returns the addresses it accepted, so the
    // connection below is pinned to them (row 9) and a second DNS
    // resolution cannot re-route it.
    let checked;
    try {
        checked = await assertSafeCdpUrl(cdpUrl);
    }
    catch (err) {
        err.status = 400;
        throw err;
    }
    if (url) {
        try {
            await assertSafeNavigationUrl(url, SSRF_OPTS);
        }
        catch (err) {
            err.status = 403;
            throw err;
        }
    }
    const id = crypto.randomUUID();
    const session = {
        id,
        token: newToken(),
        tokenIssuedAt: Date.now(),
        tabs: [],
        activeTabId: null,
        targetId: null,
        cdp: null,
        control: "muse",
        createdAt: Date.now(),
        lastSeen: Date.now(),
        lastInputAt: Date.now(),
        viewers: new Set(),
        url: url || "about:blank",
        title: "",
        remote: { cdpUrl, browserCdp: null },
        keepaliveTimer: null,
        scaleReconciler: null, // row 67: periodic scale reconciliation (see startScaleReconciler)
        closed: false, // set by closeSession; guards the onClose teardown (row 3)
        // Pinch zoom (see the local session literal).
        lastPageScale: 1,
        confirmedScale: 1, // row 66: scale a read actually confirmed
        pinch: null,
        // Adaptive frame rate (see the local session literal).
        frameDrops: 0,
        frameDropWindowStart: 0,
        lastFrameDropAt: 0,
        lastRateChangeAt: 0,
    };
    sessions.set(id, session);
    try {
        const browserCdp = new Cdp(cdpUrl, null, {
            lookup: pinnedLookupFor(checked.url.hostname, checked.addrs),
        });
        await browserCdp.connect();
        session.remote.browserCdp = browserCdp;
        // Row 3: if the remote browser's socket drops, the session is
        // dead — tear it down (notify the viewer, stop the keepalive,
        // clean up) instead of leaving a zombie the keepalive spins on.
        browserCdp.onClose = () => {
            if (!session.closed) {
                log(`remote browser disconnected, closing session ${id}`);
                void closeSession(session);
            }
        };
        const tab = await addRemoteTab(session, url);
        // Row 54: wait, bounded, until the tab can show a page — the
        // session is only "open" once Chrome is ready, not when Notte
        // first hands it back. A timeout is logged, not fatal.
        await waitForRemoteTabReady(tab, session);
        // Tabs the page opens itself (target=_blank ads) are tracked
        // from here on (see startTargetDiscovery). Fire-and-forget:
        // discovery failing must never break session creation.
        void startTargetDiscovery(session);
        if (!(await guardFinalUrl(tab))) {
            await closeSession(session);
            const err = new Error("blocked address");
            err.status = 403;
            throw err;
        }
        startRemoteKeepalive(session);
        startScaleReconciler(session);
        log(`remote session created ${id}`);
        return session;
    }
    catch (err) {
        await closeSession(session);
        throw err;
    }
}
// Remote (Notte) sessions die on Notte's idle timer: the relay's
// idle screencast pause means no CDP traffic at all while the user
// is only reading — and between session creation and the first
// viewer connecting there is no traffic at all, so a live Notte
// session used to die before the owner even opened the WebApp
// (black page). Send one trivial evaluate per interval from
// creation until the session closes, viewer or not, so the session
// stays alive. Bounded by the session's own max duration (Notte
// closes it then regardless), so no extra cost: the Notte proxy fee
// is flat per session. Local sessions need none of this: local
// Chrome has no idle timer. The timer is cleared in closeSession.
function startRemoteKeepalive(session) {
    if (session.keepaliveTimer)
        return;
    session.keepaliveTimer = setInterval(() => {
        const tab = activeTab(session);
        if (!tab)
            return;
        tab.cdp.send("Runtime.evaluate", {
            expression: "1", returnByValue: true,
        }).catch(() => { });
    }, NOTTE_KEEPALIVE_MS);
    session.keepaliveTimer.unref();
}
export async function closeSession(session) {
    // Idempotent: the row-3 onClose teardown and an explicit close can
    // race each other, and both must end in the same single teardown.
    if (session.closed)
        return;
    session.closed = true;
    // Tell every viewer first, so an open WebApp shows "closed"
    // instead of reconnecting forever to a dead session.
    const note = JSON.stringify({ type: "browser-closed" });
    for (const viewer of [...session.viewers]) {
        try {
            if (viewer.readyState === WebSocket.OPEN)
                viewer.send(note);
        }
        catch { /* ignore */ }
        try {
            viewer.close();
        }
        catch { /* ignore */ }
    }
    session.viewers.clear();
    if (session.keepaliveTimer) {
        clearInterval(session.keepaliveTimer);
        session.keepaliveTimer = null;
    }
    if (session.castSettleTimer) {
        clearTimeout(session.castSettleTimer);
        session.castSettleTimer = null;
    }
    stopScaleReconciler(session);
    for (const tab of [...session.tabs]) {
        try {
            await stopScreencast(tab);
        }
        catch { /* ignore */ }
        if (session.remote) {
            await closeRemoteTab(session, tab);
        }
        else {
            try {
                tab.cdp.close();
            }
            catch { /* ignore */ }
            try {
                await cdpHttp("GET", `/json/close/${tab.id}`);
            }
            catch { /* ignore */ }
        }
    }
    session.tabs = [];
    session.activeTabId = null;
    if (session.remote && session.remote.browserCdp) {
        // The browser socket goes away; the remote (Notte) session does
        // not — the caller closes that through the Notte API.
        try {
            session.remote.browserCdp.close();
        }
        catch { /* ignore */ }
        session.remote.browserCdp = null;
    }
    if (session.browserCdp) {
        // Local Chrome only: the Target-discovery socket (see
        // startTargetDiscovery). Disarm its row-3 teardown first: this
        // close is on purpose.
        const browserCdp = session.browserCdp;
        session.browserCdp = null;
        browserCdp.onClose = null;
        try {
            browserCdp.close();
        }
        catch { /* ignore */ }
    }
    sessions.delete(session.id);
    log(`session closed ${session.id}`);
}
// Session housekeeping timers (started by server.js).
export function startSessionTimers() {
    // Expire sessions idle for longer than SESSION_TTL_MS.
    setInterval(() => {
        const cutoff = Date.now() - SESSION_TTL_MS;
        for (const session of [...sessions.values()]) {
            if (session.viewers.size === 0 && session.lastSeen < cutoff) {
                closeSession(session).catch(() => { });
            }
        }
    }, 10 * 60 * 1000).unref();
    // Pause the frame stream when the viewer has done nothing for the
    // idle window (see SCREENCAST_IDLE_MS). A paused tab's stall watch
    // sees screencastOn off and returns, so it never restarts a pause.
    setInterval(() => {
        const now = Date.now();
        for (const session of [...sessions.values()]) {
            if (session.viewers.size === 0)
                continue;
            const tab = activeTab(session);
            if (!tab || !tab.screencastOn || tab.screencastPaused)
                continue;
            if (now - (session.lastInputAt || 0) > SCREENCAST_IDLE_MS) {
                tab.screencastPaused = true;
                stopScreencast(tab).catch(() => { });
            }
        }
    }, 1000).unref();
    // A stream that was working and then stops emitting frames — the
    // viewer sits on a stale frame while the session is alive (the
    // freeze the owner reported). The one-shot watch (watchScreencast)
    // only covers the connect, so re-check here, every second: a tab
    // whose stream is on, not paused, that emitted at least one frame
    // and then went quiet for the stall window gets one restart plus a
    // fresh screenshot. Two guards keep it from churning on a static
    // page: it only fires when the user did something AFTER the last
    // frame arrived (the view should have updated but didn't — a
    // static page the user is not touching needs no restart), and at
    // most once per three stall windows. A page that never emitted
    // (fully static) is not restarted here — the one-shot watch already
    // covers its connect. A paused tab is skipped (the idle pause owns
    // that state), and a tab with no viewers is skipped.
    setInterval(() => {
        const now = Date.now();
        for (const session of [...sessions.values()]) {
            if (session.viewers.size === 0)
                continue;
            const tab = activeTab(session);
            if (!tab || !tab.screencastOn || tab.screencastPaused)
                continue;
            if (!tab.lastFrameAt)
                continue; // never emitted: static page
            if (now - tab.lastFrameAt <= SCREENCAST_STALL_MS)
                continue;
            // The user did something after the last frame: the view should
            // have updated. Without input after the frame, the page is
            // just static and the last frame is still correct.
            if ((session.lastInputAt || 0) <= tab.lastFrameAt)
                continue;
            if (now - (tab.stallRestartAt || 0) < SCREENCAST_STALL_MS * 3)
                continue;
            tab.stallRestartAt = now;
            log(`screencast stalled ${session.id} — restarting`);
            void (async () => {
                try {
                    await stopScreencast(tab);
                    await startScreencast(tab);
                    // The restarted stream may still emit nothing (static
                    // page): one screenshot so the view shows the current page.
                    sendFirstFrame(tab, session.viewers);
                }
                catch (err) {
                    log(`screencast restart failed ${session.id}: ${err.message || err}`);
                }
            })();
        }
    }, 1000).unref();
}
