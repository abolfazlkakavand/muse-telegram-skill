// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): tabs: create/attach/finish/activate/close, target discovery, navigation.
// TypeScript source (stage 13); lib/tabs.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import WebSocket from "ws";
import { assertSafeNavigationUrl } from "./ssrf.js";
import { ADAPT_CLEAN_MS, ADAPT_DROP_THRESHOLD, ADAPT_DROP_WINDOW_MS, ADAPT_HIGH_SKIP, CHROME_PORT, FRAME_BACKLOG_BYTES, VIEWPORT_HEIGHT, VIEWPORT_WIDTH, tabViewport } from "./config.js";
import { log, sleep } from "./util.js";
import { SSRF_OPTS } from "./runtime-state.js";
import { guardPageWebSocket, handleFetchPaused } from "./guard.js";
import { chromeVersion } from "./chrome.js";
import { Cdp, cdpHttp } from "./cdp.js";
import { closeSession } from "./session.js";
import { applyStealth, probeBrowser } from "./stealth.js";
import { broadcastState, resumeScreencast, scheduleFrameAck, sendFirstFrame, setFrameSkip, startScreencast, stopScreencast, watchScreencast } from "./screencast.js";
import { refreshActive, refreshPageInfo } from "./page.js";
import { resyncScale } from "./zoom.js";
// One tab of a session: a Chrome target plus its own CDP connection.
// Local Chrome only; remote sessions use addRemoteTab below.
async function addTab(session, url) {
    if (url) {
        try {
            await assertSafeNavigationUrl(url, SSRF_OPTS);
        }
        catch (err) {
            err.status = 403;
            throw err;
        }
    }
    let target;
    try {
        // Chrome 158 ignores the URL in the /json/new PUT body (it wants
        // the URL as a query parameter) yet answers 200 with a blank tab,
        // so create the tab blank and navigate with CDP below instead.
        target = await cdpHttp("PUT", "/json/new", { url: "about:blank" });
    }
    catch {
        target = await cdpHttp("PUT", "/json/new");
    }
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.connect();
    return finishTab(session, target.id, cdp, url);
}
// A tab the PAGE opened itself (target=_blank / window.open —
// what ads do): attach it over its own DevTools socket, found
// through /json/list. The tab is already open at its URL, so it is
// never navigated — finishTab with no URL only wires it up.
async function attachLocalPageTab(session, targetId) {
    const list = await cdpHttp("GET", "/json/list");
    const target = (Array.isArray(list) ? list : [])
        .find((t) => t && t.id === targetId);
    if (!target || !target.webSocketDebuggerUrl) {
        throw new Error("page target not listed");
    }
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.connect();
    return finishTab(session, targetId, cdp, null);
}
// The same, on a REMOTE Chrome: attach through the browser-level
// socket as a flattened session (see addRemoteTab). The target is
// already open at its URL, so it is never navigated.
async function attachRemotePageTab(session, targetId) {
    const browserCdp = session.remote.browserCdp;
    const { sessionId } = await browserCdp.send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = browserCdp.attachSession(sessionId);
    const tab = await finishTab(session, targetId, cdp, null);
    tab.remoteSessionId = sessionId;
    return tab;
}
// One tab on a REMOTE Chrome: create the target through the session's
// browser-level CDP connection and attach to it as a flattened
// session (the target's commands and events flow over the one
// browser socket, tagged with its sessionId). No local Chrome and
// no /json/new are involved.
export async function addRemoteTab(session, url) {
    if (url) {
        try {
            await assertSafeNavigationUrl(url, SSRF_OPTS);
        }
        catch (err) {
            err.status = 403;
            throw err;
        }
    }
    const browserCdp = session.remote.browserCdp;
    const { targetId } = await browserCdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browserCdp.send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = browserCdp.attachSession(sessionId);
    const tab = await finishTab(session, targetId, cdp, url);
    tab.remoteSessionId = sessionId;
    return tab;
}
// The tab to add, local or remote — the rest of the driving code
// never needs to know which one it is.
export async function addTabForSession(session, url) {
    return session.remote ? addRemoteTab(session, url) : addTab(session, url);
}
// Row 73: geometry coherence. Emulation.setDeviceMetricsOverride
// forces outerWidth == innerWidth and outerHeight == innerHeight
// (live 2026-12-11: 1280/1280, 900/900) — no real desktop window
// has zero browser chrome, so the override itself is a tell even
// in headed mode. For a LOCAL headed tab, first try to size the
// real window so the viewport is exactly 1280x900 naturally:
// measure, resize by the inner-size delta via the browser-level
// Browser.setWindowBounds, re-measure (bounded). Accept only an
// exact 1280x900 inner with a plausible chrome height and a
// screen that contains the window; anything else falls back to
// the metrics override, so the 1280x900 input/zoom mapping can
// never break. Remote tabs keep the override (their window is
// not ours to size, and Notte opens at its own size).
function geometryIsNatural(g) {
    return !!g
        && g.innerWidth === 1280 && g.innerHeight === 900
        && g.outerWidth >= 1280 && g.outerWidth <= 1296
        && g.outerHeight >= 940 && g.outerHeight <= 1040
        && g.screenWidth >= g.outerWidth
        && g.screenHeight >= g.outerHeight
        && g.devicePixelRatio === 1;
}
async function calibrateLocalWindow(cdp, targetId, probe) {
    if (geometryIsNatural(probe))
        return true;
    // Only a headed-looking window is worth resizing: real browser
    // chrome (outer taller than inner) on a desktop-sized screen.
    // Headless (outer == inner, 800x600 screen) goes straight to
    // the override, exactly as before.
    if (!probe
        || !(probe.outerHeight >= probe.innerHeight + 20)
        || !(probe.screenWidth >= 1320 && probe.screenHeight >= 1000)) {
        return false;
    }
    let browserCdp = null;
    try {
        const info = await chromeVersion();
        const wsUrl = info && info.webSocketDebuggerUrl;
        if (!wsUrl)
            return false;
        browserCdp = new Cdp(wsUrl);
        await browserCdp.connect();
        const { windowId } = await browserCdp.send("Browser.getWindowForTarget", { targetId });
        let g = probe;
        for (let i = 0; i < 3; i++) {
            await browserCdp.send("Browser.setWindowBounds", {
                windowId,
                bounds: {
                    left: 0, top: 0,
                    width: g.outerWidth + (1280 - g.innerWidth),
                    height: g.outerHeight + (900 - g.innerHeight),
                    windowState: "normal",
                },
            });
            await sleep(120);
            g = await probeBrowser(cdp);
            if (geometryIsNatural(g))
                return true;
            if (!g)
                return false;
        }
        return false;
    }
    catch {
        return false;
    }
    finally {
        if (browserCdp)
            browserCdp.close();
    }
}
// Wire a fresh target up as a tab: enable the domains, apply
// stealth, turn on Fetch interception, register the screencast and
// navigation handlers, and navigate to the requested URL. The cdp
// is a per-target socket (local) or a flattened child of the
// browser socket (remote) — both speak the same send/on surface.
async function finishTab(session, targetId, cdp, url) {
    const pageEnable = cdp.send("Page.enable");
    // Row 73: NO Runtime.enable. It is a known CDP automation tell
    // (live 2026-12-11: deviceandbrowserinfo isAutomatedWithCDP
    // true in headed mode, everything else passing): enabling the
    // Runtime domain makes Chromium serialize console arguments,
    // which detector scripts observe via Error.stack getters /
    // Proxy traps. Nothing here listens for Runtime events, and
    // Runtime.evaluate works without the domain enabled — so the
    // domain is simply never enabled, on local or remote tabs.
    const probe = await probeBrowser(cdp);
    await pageEnable;
    try {
        await applyStealth(cdp, { remote: !!session.remote, probe });
    }
    catch (err) {
        // Best-effort only: a stealth failure must never break the session.
        log(`stealth setup failed: ${err.message || err}`);
    }
    const naturalGeometry = !session.remote
        && await calibrateLocalWindow(cdp, targetId, probe);
    // Every tab browses at exactly 1280x900: the local Chrome is launched
    // with --window-size=1280,900, but a remote (Notte) Chrome opens at
    // its own size (observed 1365x681) and the whole input path assumes
    // 1280x900 — the frame aspect then differs from 1280:900 and taps
    // land off-target (row 80: y was scaled by 900/681, so lower taps
    // landed far below the finger or outside the viewport entirely).
    // Forcing the metrics here makes every frame the same aspect and
    // the touch mapping exact. Best-effort like stealth: a failure must
    // never break session creation — the measured viewport below then
    // drives the mapping instead, so taps stay exact either way.
    // Row 73: skipped when the real window already gives an exact,
    // natural 1280x900 viewport (local calibrateLocalWindow, or a
    // Notte session started with viewport_width/height 1280/900) —
    // the override's geometry change is itself a tell.
    // Row 80 ROOT CAUSE: Notte REJECTS the override when
    // screenWidth/screenHeight ride along ("Native desktop viewport:
    // ... custom display and device emulation are unsupported", live
    // 2026-12-12) — so the remote override must NOT carry them; plain
    // width/height is accepted, keeps the natural outer size
    // (1296x995) and the real 1920x1080 screen. Local tabs keep the
    // screen size (row 72: headless reported an 800x600 screen smaller
    // than its own window; row 78: 1366x1024 matches the Xvfb screen).
    const alreadyViewport = !!probe
        && probe.innerWidth === VIEWPORT_WIDTH
        && probe.innerHeight === VIEWPORT_HEIGHT;
    if (!naturalGeometry && !alreadyViewport)
        try {
            await cdp.send("Emulation.setDeviceMetricsOverride", {
                width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT,
                deviceScaleFactor: 1, mobile: false,
                ...(session.remote ? {} : { screenWidth: 1366, screenHeight: 1024 }),
            });
        }
        catch (err) {
            log(`viewport override failed: ${err.message || err}`);
        }
    // Row 80: VERIFY, never assume. Re-probe the real viewport after
    // the override (or the skip) and carry the measured size on the
    // tab: stateMessage reports it to the WebApp and every input path
    // maps through tabViewport(), so even a refused override leaves
    // touch exact instead of silently wrong.
    const measured = (alreadyViewport || naturalGeometry)
        ? probe : await probeBrowser(cdp);
    const viewportWidth = measured && Number.isFinite(measured.innerWidth)
        && measured.innerWidth > 0 ? measured.innerWidth : VIEWPORT_WIDTH;
    const viewportHeight = measured && Number.isFinite(measured.innerHeight)
        && measured.innerHeight > 0 ? measured.innerHeight : VIEWPORT_HEIGHT;
    if (viewportWidth !== VIEWPORT_WIDTH
        || viewportHeight !== VIEWPORT_HEIGHT) {
        log(`tab viewport is ${viewportWidth}x${viewportHeight}, `
            + `not ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT} — mapping through it`);
    }
    // Intercept every in-page request too: the navigation guard only
    // covers top-level navigations, but a page's own fetch()/XHR to a
    // private address would otherwise go unchecked. Fetch.enable pauses
    // each request until the relay answers; allowed requests are
    // continued unmodified, blocked ones fail. Fail-closed: if
    // Fetch.enable throws, addTab throws and no session is created —
    // a tab that cannot be guarded must not browse.
    // Row 74: only http(s) can reach the network, so only http(s)
    // is paused. The old "*" pattern also paused every data:/blob:
    // request just to continue it unchecked — pure latency on
    // media-heavy pages. The guard itself is unchanged: every
    // http(s) request still pauses and is checked.
    await cdp.send("Fetch.enable", {
        patterns: [
            { urlPattern: "http://*", requestStage: "Request" },
            { urlPattern: "https://*", requestStage: "Request" },
            { urlPattern: "ws://*", requestStage: "Request" },
            { urlPattern: "wss://*", requestStage: "Request" },
        ],
    });
    cdp.on("Fetch.requestPaused", (params) => {
        void handleFetchPaused(cdp, params);
    });
    // WebSocket guard (v3.9.27): Fetch may not pause handshakes, so
    // also (1) tell Chrome itself to block local/private URL patterns
    // before connecting, and (2) watch Network.webSocketCreated and
    // pull the tab to about:blank if a page socket targets a blocked
    // host/address (definitive verdict only — a transient DNS failure
    // does not kill a legitimate page). Best-effort: a remote Chrome
    // that refuses Network.setBlockedURLs still has the Fetch guard.
    try {
        await cdp.send("Network.enable", {
            maxTotalBufferSize: 0, maxResourceBufferSize: 0,
            maxPostDataSize: 0,
        });
        const localPatterns = [];
        for (const scheme of ["http", "https", "ws", "wss"]) {
            for (const host of ["localhost", "*.localhost", "ip6-localhost",
                "ip6-loopback", "*.local", "*.internal",
                "127.*", "10.*", "192.168.*", "169.254.*",
                "[::1]", "[fe80::*]", "[fc*::*]", "[fd*::*]"]) {
                localPatterns.push(`${scheme}://${host}/*`);
            }
            for (let i = 16; i <= 31; i++) {
                localPatterns.push(`${scheme}://172.${i}.*/*`);
            }
        }
        await cdp.send("Network.setBlockedURLs", { urls: localPatterns });
    }
    catch (err) {
        log(`websocket blocked-urls guard unavailable: ${err.message || err}`);
    }
    cdp.on("Network.webSocketCreated", (params) => {
        void guardPageWebSocket(cdp, params && params.url);
    });
    const tab = {
        id: targetId,
        cdp,
        url: url || "about:blank",
        title: "",
        screencastOn: false,
        screencastRestarted: false,
        frameSkip: 1, // everyNthFrame in force for this tab (adaptive rate)
        lastFrameAckAt: 0, // row 74 ack pacing (see scheduleFrameAck)
        frameAckTimer: null,
        pendingFrameAckId: null,
        lastFrameAt: 0,
        canGoBack: false,
        canGoForward: false,
        viewportWidth,
        viewportHeight,
    };
    // Row 3, narrowed: a tab socket dropping used to mean Chrome died
    // and tore the session down — but a page can close a tab it opened
    // (window.close), which drops that one socket while Chrome stays
    // alive. handleLocalTabSocketClose tells the two apart (see there);
    // closeTab clears this before closing a tab on purpose, so closing
    // one tab never kills the session. Remote tabs have no socket of
    // their own (flattened sessions ride the browser socket), so the
    // browser socket's own onClose is their row-3 signal.
    if (!session.remote) {
        cdp.onClose = () => { void handleLocalTabSocketClose(session, tab); };
    }
    // The screencast frame handler is registered per tab and only
    // forwards frames from the ACTIVE tab (an inactive tab's screencast
    // is stopped on switch; any stray frame is dropped here).
    cdp.on("Page.screencastFrame", async (params) => {
        if (tab.id !== session.activeTabId)
            return;
        tab.lastFrameAt = Date.now();
        // Row 74: forward first, ack on the pacing schedule. The ack
        // is what lets Chrome generate the next frame
        // (maxFramesInFlight 1), so pacing acks caps encode rate
        // without delaying the frame already in hand.
        scheduleFrameAck(session, tab, params.sessionId);
        const frame = JSON.stringify({ type: "frame", data: params.data });
        let dropped = 0;
        for (const viewer of session.viewers) {
            if (viewer.readyState !== WebSocket.OPEN)
                continue;
            // A slow viewer (phone on 4G) cannot drain frames as fast as
            // Chrome paints them; forwarding every frame queues stale ones
            // behind it and the page visibly lags the finger. If this
            // viewer's socket already holds more than a few frames, drop
            // this one — a newer frame follows right behind it.
            if (viewer.bufferedAmount > FRAME_BACKLOG_BYTES) {
                dropped++;
                continue;
            }
            viewer.send(frame);
        }
        // Adaptive frame rate: dropping alone only throws away frames
        // Chrome already encoded — the bytes were spent upstream. After
        // enough drops in a short window, halve the rate Chrome
        // generates (everyNthFrame 2), so fewer bytes flow at all and
        // the frames that do arrive stay evenly spaced instead of
        // bursting. A clean stretch steps it back to full rate.
        if (dropped > 0) {
            const now = Date.now();
            if (now - (session.frameDropWindowStart || 0) > ADAPT_DROP_WINDOW_MS) {
                session.frameDrops = 0;
                session.frameDropWindowStart = now;
            }
            session.frameDrops += dropped;
            session.lastFrameDropAt = now;
            if (session.frameDrops >= ADAPT_DROP_THRESHOLD) {
                session.frameDrops = 0;
                void setFrameSkip(session, tab, ADAPT_HIGH_SKIP);
            }
        }
        else if ((tab.frameSkip || 1) > 1 && session.lastFrameDropAt
            && Date.now() - session.lastFrameDropAt > ADAPT_CLEAN_MS) {
            void setFrameSkip(session, tab, 1);
        }
    });
    // A link tapped on the page navigates Chrome directly — the relay
    // hears nothing through its own navigate action. Without this, the
    // address bar keeps showing the old URL and the back button stays
    // greyed out until a refresh forces a state update. On a main-frame
    // navigation, refresh the page info + history and broadcast state.
    // (Page.enable is already on, so this event arrives.)
    cdp.on("Page.frameNavigated", (params) => {
        const frame = (params && params.frame) || {};
        if (frame.parentId)
            return; // subframes (ads, embeds) are not navigation
        if (tab.id !== session.activeTabId)
            return;
        // A new page loads at scale 1: the pinch baseline (and any
        // remembered scale) is stale from here on. Row 66: the confirmed
        // scale resets too, so the next gesture's factor is relative to
        // 1, not to a scale the old page had. A QUEUED zoom target is
        // stale too (row 69): a drag's trailing zoom can still be
        // pending when the navigation lands, and if it fires afterwards
        // it re-zooms the NEW page to the OLD page's target — the
        // slider then shows 0 while the page sits zoomed (the e2e
        // navigation flake). Drop the pending target here; the
        // in-flight gesture is NOT cancelled (it clears itself via
        // try/finally and reads the new page's scale when it lands).
        // Row 67: the reset is only a starting guess — a back/forward
        // restore (bfcache) keeps the page's old zoom, so the real scale
        // is re-read below (resyncScale) instead of assuming 1, and the
        // slider is told the true value.
        session.lastPageScale = 1;
        session.confirmedScale = 1;
        session.pinch = null;
        session.navSeq = (session.navSeq || 0) + 1;
        if (session.zoomGesture)
            session.zoomGesture.pending = null;
        // A new page is a fresh stream: no frame has arrived for it
        // yet, so the stall watchdog must not treat the old page's
        // last frame as this page's (and the one-shot watch re-arms
        // for the new page, so a static new page still gets its one
        // restart if no frame arrives).
        tab.lastFrameAt = 0;
        tab.screencastRestarted = false;
        watchScreencast(session, tab);
        void (async () => {
            // A navigation while paused (redirect, form result) must show
            // the new page: resume the stream, and send one screenshot, so
            // the view updates even if the new page is fully static and the
            // resumed screencast emits no frames of its own.
            // Row 67: each step is best-effort on its own, so a throwing
            // refresh can no longer skip the state broadcast and strand
            // the slider at the old page's value (the video's f11: the
            // page reset to scale 1 but the slider still showed 23).
            // resyncScale re-reads the real scale and always broadcasts.
            const wasPaused = tab.screencastPaused;
            try {
                await resumeScreencast(session);
            }
            catch { /* best-effort */ }
            try {
                await refreshActive(session);
            }
            catch { /* best-effort */ }
            await resyncScale(session, tab);
            if (wasPaused) {
                try {
                    await sendFirstFrame(tab, session.viewers);
                }
                catch { /* best-effort */ }
            }
        })().catch(() => { });
    });
    session.tabs.push(tab);
    if (session.activeTabId === null) {
        session.activeTabId = tab.id;
        syncSessionFromTab(session);
    }
    if (url) {
        // The tab above is blank by construction: drive the requested URL
        // with CDP and verify the tab really landed there. A failed
        // navigation leaves the tab blank but usable; a dead CDP throws
        // and the caller decides whether that is fatal.
        if (!(await navigateAndVerify(tab, url))) {
            // Never log the URL itself: it can carry a sensitive query string,
            // and the header policy is "logs carry only the method, the
            // session id, and the time". The tab id is enough to find it.
            log(`tab ${tab.id} still blank after navigation`);
        }
    }
    return tab;
}
export function activeTab(session) {
    return session.tabs.find((t) => t.id === session.activeTabId) || null;
}
function findTab(session, tabId) {
    return session.tabs.find((t) => t.id === tabId) || null;
}
// Keep the session's mirrored fields on the active tab.
export function syncSessionFromTab(session) {
    const tab = activeTab(session);
    if (!tab)
        return;
    session.targetId = tab.id;
    session.cdp = tab.cdp;
    session.url = tab.url;
    session.title = tab.title;
    session.botCheck = !!tab.botCheck;
}
export function tabList(session) {
    return session.tabs.map((t) => ({
        id: t.id, url: t.url, title: t.title,
        botCheck: !!t.botCheck,
        active: t.id === session.activeTabId,
    }));
}
export function stateMessage(session) {
    const tab = activeTab(session);
    return {
        type: "state", control: session.control,
        url: session.url, title: session.title,
        botCheck: !!session.botCheck,
        tabs: tabList(session),
        canGoBack: !!(tab && tab.canGoBack),
        canGoForward: !!(tab && tab.canGoForward),
        // The page's current zoom, so the WebApp's zoom slider stays in
        // sync with a pinch (and with a reset on navigation, which sets
        // it back to 1). Best-effort: the last scale the relay set or
        // read, not a live read (stateMessage is synchronous).
        pageScale: session.lastPageScale || 1,
        // Row 80: the active tab's REAL viewport, so the WebApp maps
        // touches through the measured size, not an assumed 1280x900.
        viewportWidth: tabViewport(tab).width,
        viewportHeight: tabViewport(tab).height,
    };
}
// Open a new tab on Google and switch to it.
export async function newTab(session) {
    const tab = await addTabForSession(session, "https://www.google.com");
    await activateTab(session, tab.id);
    return tab;
}
export async function activateTab(session, tabId) {
    const tab = findTab(session, tabId);
    if (!tab) {
        const err = new Error("tab_not_found");
        err.status = 404;
        throw err;
    }
    if (tab.id === session.activeTabId) {
        syncSessionFromTab(session);
        return tab;
    }
    const old = activeTab(session);
    if (old) {
        try {
            await stopScreencast(old);
        }
        catch { /* ignore */ }
    }
    session.activeTabId = tab.id;
    tab.screencastRestarted = false;
    tab.lastFrameAt = 0;
    syncSessionFromTab(session);
    await refreshPageInfo(tab);
    syncSessionFromTab(session);
    if (session.viewers.size > 0) {
        try {
            await startScreencast(tab);
            watchScreencast(session, tab);
        }
        catch (err) {
            log(`screencast start failed ${session.id}: ${err.message || err}`);
        }
        // One screenshot-frame to every viewer: the new tab's page may
        // be fully static, in which case the screencast emits nothing.
        sendFirstFrame(tab, session.viewers);
    }
    broadcastState(session);
    return tab;
}
export async function closeTab(session, tabId) {
    const idx = session.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
        const err = new Error("tab_not_found");
        err.status = 404;
        throw err;
    }
    const tab = session.tabs[idx];
    if (session.remote) {
        await closeRemoteTab(session, tab);
    }
    else {
        // Disarm the row-3 teardown first: this close is on purpose
        // (the user closed one tab), so it must not kill the session.
        tab.cdp.onClose = null;
        try {
            tab.cdp.close();
        }
        catch { /* ignore */ }
        try {
            await cdpHttp("GET", `/json/close/${tab.id}`);
        }
        catch { /* ignore */ }
    }
    // The target is closed now; the record is dropped the same way a
    // page-destroyed tab is (see removeTabFromSession).
    await removeTabFromSession(session, tabId);
}
// Detach and close one remote target. The remote (Notte) session
// itself is NEVER stopped here: its lifecycle belongs to the caller
// (the skill), which closes it through the Notte API — the relay
// only ever gives its own targets back.
export async function closeRemoteTab(session, tab) {
    const browserCdp = session.remote && session.remote.browserCdp;
    if (!browserCdp)
        return;
    try {
        await browserCdp.send("Target.detachFromTarget", { sessionId: tab.remoteSessionId });
    }
    catch { /* target already gone */ }
    try {
        await browserCdp.send("Target.closeTarget", { targetId: tab.id });
    }
    catch { /* target already gone */ }
    browserCdp.detachSession(tab.remoteSessionId);
    // Mark it: removeTabFromSession (called next by closeTab) must not
    // detach the same flattened session a second time.
    tab.remoteDetached = true;
}
// ---------------------------------------------------------------------------
// Tabs the page opens itself (Target discovery)
// ---------------------------------------------------------------------------
// Watch for tabs the PAGE opens itself (target=_blank / window.open
// — what ads do). Local Chrome: open the browser-level DevTools
// socket from /json/version and discover there. Remote Chrome: the
// session already holds the browser socket. Best-effort: discovery
// is a convenience — a failure only means page-opened tabs are not
// tracked, never a broken session.
export async function startTargetDiscovery(session) {
    try {
        let browserCdp;
        if (session.remote) {
            browserCdp = session.remote.browserCdp;
        }
        else {
            const version = await cdpHttp("GET", "/json/version");
            const wsUrl = version && version.webSocketDebuggerUrl;
            if (!wsUrl)
                throw new Error("no browser debugger url");
            browserCdp = new Cdp(wsUrl);
            await browserCdp.connect();
            session.browserCdp = browserCdp;
            // Row 3 for the browser socket itself: it only ever drops
            // when Chrome dies (loopback), so its close tears the session
            // down. A single dead tab never reaches here — the tab sockets
            // check this socket first (see handleLocalTabSocketClose).
            browserCdp.onClose = () => {
                if (!session.closed) {
                    log(`local Chrome disconnected, closing session ${session.id}`);
                    void closeSession(session);
                }
            };
        }
        browserCdp.on("Target.targetCreated", (params) => {
            void handleTargetCreated(session, params);
        });
        browserCdp.on("Target.targetDestroyed", (params) => {
            void handleTargetDestroyed(session, params);
        });
        await browserCdp.send("Target.setDiscoverTargets", { discover: true });
    }
    catch (err) {
        log(`target discovery unavailable ${session.id}: ${err.message || err}`);
    }
}
// A new page target appeared. Only page targets opened by one of
// THIS session's own tabs are claimed — the local Chrome is shared,
// and a target with no opener (or another session's opener) is not
// ours. (A noopener link carries no openerId and cannot be
// attributed, so it is left alone.)
async function handleTargetCreated(session, params) {
    if (session.closed)
        return;
    const info = (params && params.targetInfo) || {};
    if (info.type !== "page" || !info.targetId)
        return;
    if (!info.openerId || !findTab(session, info.openerId))
        return;
    if (findTab(session, info.targetId))
        return; // already attached
    await attachPageCreatedTab(session, info.targetId, info.url);
}
// Attach a page-created tab, start its screencast and make it
// active, so the phone shows the new tab at once and input goes to
// it — not to the old tab Chrome backgrounded. The tab is already
// open at its URL (the page opened it): it is never navigated, its
// info is refreshed from the page, and the tab list is broadcast.
async function attachPageCreatedTab(session, targetId, url) {
    if (session.closed || findTab(session, targetId))
        return;
    let tab;
    try {
        tab = session.remote
            ? await attachRemotePageTab(session, targetId)
            : await attachLocalPageTab(session, targetId);
    }
    catch (err) {
        log(`page tab attach failed ${session.id}: ${err.message || err}`);
        return;
    }
    await activateTab(session, tab.id);
}
// A page-created tab was destroyed (the page closed it, or the user
// closed it in the browser): drop it from the session and fall back
// to another tab — never kill the session for it (the row-3 teardown
// is for a dead Chrome, not a dead tab).
function handleTargetDestroyed(session, params) {
    if (session.closed)
        return;
    const targetId = params && params.targetId;
    if (!targetId || !findTab(session, targetId))
        return;
    void removeTabFromSession(session, targetId);
}
// Drop a tab from the session WITHOUT closing its target (the target
// is already gone). If it was the active tab, fall back to a
// neighbour — or a fresh Google tab when it was the last one — and
// broadcast the new tab list. The tab's own socket is disarmed first
// so its close cannot tear the session down afterwards.
async function removeTabFromSession(session, tabId) {
    const idx = session.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1)
        return;
    const tab = session.tabs[idx];
    const wasActive = tab.id === session.activeTabId;
    if (wasActive) {
        try {
            await stopScreencast(tab);
        }
        catch { /* ignore */ }
    }
    // The target is gone, but its socket may still be half-open:
    // disarm the row-3 teardown and close it. A remote tab's flattened
    // session is detached the same way — unless closeTab already did
    // it (see closeRemoteTab's remoteDetached mark): detaching twice
    // would double-count the detach.
    try {
        tab.cdp.onClose = null;
    }
    catch { /* ignore */ }
    if (!session.remote) {
        try {
            tab.cdp.close();
        }
        catch { /* ignore */ }
    }
    else if (tab.remoteSessionId && !tab.remoteDetached) {
        const browserCdp = session.remote && session.remote.browserCdp;
        if (browserCdp) {
            try {
                await browserCdp.send("Target.detachFromTarget", { sessionId: tab.remoteSessionId });
            }
            catch { /* already detached */ }
            browserCdp.detachSession(tab.remoteSessionId);
        }
    }
    session.tabs.splice(idx, 1);
    if (!wasActive) {
        broadcastState(session);
        return;
    }
    // Never leave zero tabs: the last one gone opens a fresh Google
    // tab instead.
    if (session.tabs.length === 0) {
        session.activeTabId = null;
        const fresh = await addTabForSession(session, "https://www.google.com");
        session.activeTabId = fresh.id;
        syncSessionFromTab(session);
        if (session.viewers.size > 0) {
            try {
                await startScreencast(fresh);
                watchScreencast(session, fresh);
            }
            catch (err) {
                log(`screencast start failed ${session.id}: ${err.message || err}`);
            }
        }
        broadcastState(session);
        return;
    }
    const next = session.tabs[Math.min(idx, session.tabs.length - 1)];
    await activateTab(session, next.id);
}
// A local tab's socket closed. That used to always mean Chrome died
// — but a page can close a tab it opened (window.close), which drops
// that one socket while Chrome stays alive. Wait a beat for the
// browser socket's own close (Chrome really dying drops every
// socket), then check Chrome is still answering: alive means just
// this tab is gone (drop it, fall back), dead means the session goes
// with it (row 3).
async function handleLocalTabSocketClose(session, tab) {
    if (session.closed)
        return;
    await sleep(200);
    if (session.closed)
        return;
    if (await chromeAlive(session)) {
        log(`tab socket closed, Chrome alive — dropping tab ${tab.id}`);
        await removeTabFromSession(session, tab.id);
        return;
    }
    log(`local Chrome disconnected, closing session ${session.id}`);
    await closeSession(session);
}
// Is Chrome still alive for this session? The browser-level socket
// being open proves it; for a local Chrome whose discovery socket
// never connected, the DevTools HTTP endpoint answers instead. A
// remote Chrome has no HTTP endpoint, so a closed browser socket
// there means dead.
async function chromeAlive(session) {
    const browser = session.remote
        ? session.remote.browserCdp : session.browserCdp;
    if (browser && browser.ws && browser.ws.readyState === WebSocket.OPEN) {
        return true;
    }
    if (session.remote)
        return false;
    try {
        const res = await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`, { signal: AbortSignal.timeout(500) });
        return res.ok;
    }
    catch {
        return false;
    }
}
// Navigate with CDP and check the tab really landed somewhere other
// than about:blank. Returns false when the tab is still blank after
// one retry (a slow first paint can leave it blank); the caller logs
// that instead of failing, so the tab stays usable. Works on any page
// object with {cdp, url}.
async function navigateAndVerify(page, url) {
    // Poll for the landing instead of a fixed 800ms sleep: a fast page
    // (and every remote/Notte tab, where each fixed wait is felt) is
    // verified as soon as it lands; a slow one still gets the same
    // 800ms window, then one retry with the same window.
    for (let attempt = 0; attempt < 2; attempt++) {
        await page.cdp.send("Page.navigate", { url });
        const deadline = Date.now() + 800;
        for (;;) {
            await refreshPageInfo(page);
            if (page.url && page.url !== "about:blank")
                return true;
            if (Date.now() >= deadline)
                break;
            await sleep(100);
        }
    }
    return Boolean(page.url && page.url !== "about:blank");
}
// The address bar: a bare word is a Google search, anything that
// looks like an address is opened as a URL. Pasted links often carry
// junk in front — a stray "/" from the keyboard, or invisible marks
// from a copied RTL message — so strip those first. Without the
// strip, a real link falls through to a search (or a broken
// "https:///" URL) and the user gets a search page instead of the site.
export function resolveAddress(text) {
    let t = String(text || "")
        .replace(/^[\s\u200B-\u200F\u202A-\u202E\uFEFF/]+/, "")
        .replace(/[\s\u200B-\u200F\u202A-\u202E\uFEFF]+$/, "");
    if (!t)
        return null;
    // "https:/example.com" (one slash) is a pasted-link typo, not a search.
    t = t.replace(/^https?:\/(?!\/)/i, (m) => `${m}/`);
    if (/^https?:\/\//i.test(t))
        return t;
    if (!/\s/.test(t) && t.includes("."))
        return `https://${t}`;
    return `https://www.google.com/search?q=${encodeURIComponent(t)}`;
}
