// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay: live browser on the owner's own server (Muse Telegram skill).
//
// What it does:
//   - Spawns (or attaches to) Google Chrome on localhost and
//     drives it over CDP (Chrome DevTools Protocol) — or drives a
//     REMOTE Chrome over a caller-supplied browser-level CDP WebSocket
//     (a Notte cloud browser: POST /sessions with cdp_url). Remote
//     mode uses one browser socket with flattened Target sessions
//     (see Cdp.attachSession); the remote browser itself is never
//     stopped by the relay — its lifecycle belongs to the caller.
//   - HTTP API for Muse: create a session, navigate, click, type, key,
//     scroll, screenshot, take/return control, close. Authenticated with
//     RELAY_SECRET (Bearer). The Telegram bot token NEVER goes on this
//     server: Muse authenticates with the relay secret, and the WebApp
//     authenticates with a per-session token the relay itself issued.
//   - WebSocket for the Telegram WebApp: live JPEG frames
//     (Page.startScreencast) plus mouse/keyboard input back to the page.
//   - Serves the WebApp page itself (public/), so nginx only has to proxy
//     one origin over TLS.
//   - Serves the mini-app dashboard ("panel", capability stage 6) on
//     the same origin/port under /panel: a static Persian page plus
//     POST /panel/data. The skill pushes a minimized status snapshot
//     (POST /panel/snapshot, Bearer RELAY_SECRET) and registers the
//     paired owner id + a short-lived panel-token hash; the page must
//     present that token and Telegram initData for the owner, with
//     Telegram's HMAC signature verified against
//     TELEGRAM_INITDATA_SECRET_HEX (mandatory for /panel since
//     v3.9.27 — without it the panel fails closed, the browser keeps
//     working). See lib/panel.js for the full auth design. No new
//     port, no conflict with /app, /health, the API or /ws.
//
// Security rules (do not weaken them):
//   - Chrome's DevTools port listens on 127.0.0.1 only, never publicly:
//     CDP is full control of the browser (cookies, logged-in sessions).
//   - The relay itself listens on 127.0.0.1 by default and is reached
//     through an nginx reverse proxy with a valid TLS certificate.
//     Direct TLS on a public port (RELAY_TLS_CERT/KEY, e.g. 8443) is a
//     fallback only.
//   - Never log page content, typed text, URLs, or tokens. Logs carry
//     only the method, the session id, and the time.
//   - Sessions survive the WebApp closing (the Chrome target stays
//     alive; reopening with the same session id + token reconnects).
//     A relay restart loses in-memory sessions; Chrome is left running
//     so a restart re-attaches to it instead of killing the browser.
//
// Environment:
//   RELAY_SECRET     required, long random (openssl rand -hex 32)
//   RELAY_HOST       default 127.0.0.1
//   RELAY_PORT       default 3000
//   RELAY_PUBLIC_URL optional, e.g. https://browser.example.com (used to
//                    build the WebApp URL returned when a session is made)
//   CHROME_BIN       default google-chrome
//   CHROME_PORT      default 9222 (localhost only)
//   CHROME_PROFILE   default ./chrome-profile (logins persist here)
//   CHROME_EXTERNAL  "1": Chrome is owned by a separate systemd
//                    service/user (muse-chrome.service). The relay
//                    only attaches to its localhost CDP port and
//                    NEVER spawns a fallback Chrome as the relay
//                    user — that fallback would bypass the egress
//                    firewall. Session creation waits briefly for
//                    the external service to come back, then fails
//                    honestly with chrome_unavailable.
//   CHROME_HEADED    default on: Chrome runs HEADED under a virtual
//                    display (Xvfb, spawned by the relay) so it looks
//                    like a normal desktop browser — Google sign-in
//                    refuses headless/automated browsers ("This
//                    browser or app may not be secure"). Needs the
//                    `xvfb` package on the server; without it the
//                    relay logs a warning and falls back to headless
//                    so the browser keeps working. CHROME_HEADED=0
//                    forces the old headless mode. If DISPLAY is
//                    already set, that display is used as-is.
//   CHROME_XVFB_BIN  default Xvfb
//   CHROME_DISPLAY   default :99 (the virtual display to spawn)
//   CHROME_ANGLE     headed ANGLE backend: default (omit the flag;
//                    performance-first row 78), or gl / gl-egl /
//                    vulkan only for an explicit WebGL A/B
//   RELAY_FETCH_DEBUG  "1" logs SSRF fetch-check hostname +
//                    duration + outcome only (no path/query)
//   CHROME_TIMEZONE  IANA zone reported to pages. It MUST match
//                    the server/IP location (e.g. America/New_York
//                    for a US-East/Ohio server), not the owner's
//                    home zone: live 2026-12-11 detectors flagged
//                    browser UTC vs IP America/New_York (delta
//                    18000) as proxy/VPN evidence. Unset defaults
//                    to TZ if set, else America/New_York — change
//                    it when the server is elsewhere.
//                    CHROME_TIMEZONE=off disables the override and
//                    leaves Chrome on the server's own zone.
//   RELAY_TLS_CERT / RELAY_TLS_KEY  optional direct-TLS fallback
//   SESSION_TTL_MS   default 86400000 (24h of inactivity)
//   TOKEN_TTL_MS     default 7200000 (2h; a token is checked at every
//                    (re)connect, refresh-token issues a fresh one)
//   AUTH_MAX_FAILURES / AUTH_WINDOW_MS / AUTH_LOCK_MS
//                    failed-auth lockout: defaults 5 failures in 5 min
//                    lock the IP out for 15 min (HTTP 429 / WS 4429)
//   TELEGRAM_INITDATA_SECRET_HEX  hex of HMAC-SHA256(key =
//                    "WebAppData", msg = bot token); turns on initData
//                    validation for the WebApp socket and is REQUIRED
//                    for /panel data/refresh (fail-closed without it;
//                    the browser relay still runs). The token itself
//                    NEVER goes on this server. The old name
//                    TELEGRAM_BOT_TOKEN_SHA256 held SHA256(bot token),
//                    which is the login-widget scheme and does NOT
//                    verify a Mini App initData — it is refused now.
//   TELEGRAM_OWNER_ID  optional: Telegram user id the initData must
//                    belong to (empty = any genuine Telegram account)
//   NOTTE_KEEPALIVE_MS default 60000: remote (Notte) sessions only —
//                    from session creation until close, a trivial
//                    Runtime.evaluate is sent every interval so
//                    Notte's idle timer does not close the session:
//                    before the first viewer connects (the owner
//                    may take minutes to open the WebApp) and while
//                    the user is only reading. Bounded by the
//                    session's own max duration, so no extra cost.
//   REMOTE_READY_MS  default 10000: remote (Notte) sessions only —
//                    after the tab is wired up, POST /sessions waits
//                    this long at most for the tab to be ready to
//                    show a page (document complete), polling every
//                    REMOTE_READY_POLL_MS (default 150). Notte hands
//                    the session back before its Chrome is ready, so
//                    without this the bot says "open" at once and the
//                    owner stares at a black WebApp (row 54). A slow
//                    boot never becomes an error: on timeout the
//                    session is returned anyway and the WebApp shows
//                    its "starting" state until the first frame.
//                    The wait stays well under the skill's 15s
//                    relay timeout, so the create call cannot
//                    time out and retry (row 25).
//   SCREENCAST_QUALITY / SCREENCAST_MAX_WIDTH / SCREENCAST_MAX_HEIGHT
//                    live-frame JPEG quality and size (defaults
//                    60, 896x630 — row 78 readable base).
//   SCREENCAST_MOTION_WIDTH / SCREENCAST_MOTION_HEIGHT /
//   SCREENCAST_MOTION_QUALITY
//                    frame size/quality while scrolling, dragging
//                    or zooming (defaults 640x450 q50; the settled
//                    screenshot remains full-viewport). 
//                    SCREENCAST_ADAPTIVE=0 disables stepping.
//   SCREENCAST_MAX_FPS / SCREENCAST_IDLE_FPS
//                    frame-generation caps while interacting /
//                    while only reading (defaults 18 / 8; 0 =
//                    uncapped). Ack pacing enforces them so a
//                    repainting page cannot make Chrome encode at
//                    display rate on a small server.
//   EGRESS_FIREWALL_ACTIVE  "1" when the operator applied the Chrome
//                    egress firewall (hooks/browser-egress-firewall.sh);
//                    reported on /health so doctor can warn honestly
//                    when it is not applied. The relay never changes
//                    firewall rules itself.
//   ALLOW_LOCAL_CDP_URL  test-only: "1" lets a remote session use a
//                    loopback ws:// CDP URL (the fake remote Chrome
//                    in the tests). Never set in production: a
//                    remote cdp_url must be wss:// to a public host.
// ---------------------------------------------------------------------------
// Module map (language-exec stage 11 split; stage 13 TypeScript)
// ---------------------------------------------------------------------------
// Sources live in src/ (this file is src/server.ts); server.js,
// lib/*.js and public/*.js are the prebuilt output of
// scripts/build-ts.mjs, checksummed in ARTIFACT.sha256. The
// owner's server installs no compiler. Edit src/**, never the
// generated JS.
//   src/lib/config.ts         environment, constants, auth limiter, version
//   src/lib/util.ts           sleep/log/safeEqual/client-IP/loopback helpers
//   src/lib/runtime-state.ts  panel state, downloads wiring, SSRF opts,
//                             final-URL guard
//   src/lib/guard.ts          in-page fetch/WebSocket SSRF guards
//   src/lib/chrome.ts         Chrome/Xvfb supervision
//   src/lib/cdp.ts            minimal CDP client + remote CDP URL validation
//   src/lib/stealth.ts        best-effort anti-bot stealth
//   src/lib/session.ts        sessions: create/remote/keepalive/close + timers
//   src/lib/tabs.ts           tabs, target discovery, navigation
//   src/lib/screencast.ts     frame pacing/adaptive/stall watch, state broadcast
//   src/lib/page.ts           page info/history refresh
//   src/lib/zoom.ts           page scale, pinch/slider gesture zoom
//   src/lib/keyboard.ts       keyboard mirror/edit/composition
//   src/lib/http.ts           HTTP API, static/panel serving, server factory
//   src/lib/ws.ts             WebApp WebSocket: heartbeat, origin, viewer input
//   src/lib/types.ts          shared session/tab/viewer/CDP shapes (type-only)
//   src/lib/auth.ts, initdata.ts, panel.ts, downloads.ts, ssrf.ts
//                             stage-12 strict-TypeScript modules
// This file is only the entry point: wiring, listen, graceful shutdown.
// Entry and environment are unchanged: `node server.js`.
import { RELAY_HOST, RELAY_PORT, TLS_CERT, TLS_KEY } from "./lib/config.js";
import { LOOPBACK_HOSTS, log, sleep } from "./lib/util.js";
import { chromeProc, xvfbProc } from "./lib/chrome.js";
import { closeSession, sessions, startSessionTimers } from "./lib/session.js";
import { createHttpServer } from "./lib/http.js";
import { attachWebSocket } from "./lib/ws.js";
startSessionTimers();
const server = createHttpServer();
const wss = attachWebSocket(server);
void wss;
// WSS only in public use: plain HTTP on a public interface would carry
// the relay secret and session tokens in the clear. Either bind
// loopback (nginx/Cloudflare terminates TLS in front) or configure
// direct TLS — anything else refuses to start.
if (!LOOPBACK_HOSTS.has(RELAY_HOST.toLowerCase()) && !(TLS_CERT && TLS_KEY)) {
    console.error("Refusing to serve plain HTTP on a public interface:"
        + " set RELAY_HOST=127.0.0.1 or configure RELAY_TLS_CERT/RELAY_TLS_KEY.");
    process.exit(1);
}
server.listen(RELAY_PORT, RELAY_HOST, () => {
    log(`relay listening on ${RELAY_HOST}:${RELAY_PORT}`
        + (TLS_CERT ? " (direct TLS)" : " (plain http — put nginx with TLS in front)"));
});
// Row 24: a restart used to drop sessions without telling anyone —
// the process exited while viewers still showed a live browser.
// Shut down gracefully instead: stop accepting, close every session
// (viewers get "browser-closed"), stop Chrome, then exit. The close
// is raced against a short timeout so a stuck CDP call cannot hang
// the shutdown; a second signal exits at once.
let shuttingDown = false;
async function gracefulShutdown(signal) {
    if (shuttingDown)
        return;
    shuttingDown = true;
    log(`relay shutting down (${signal})`);
    try {
        server.close();
    }
    catch { /* ignore */ }
    const closing = [...sessions.values()].map((s) => closeSession(s).catch(() => { }));
    await Promise.race([Promise.all(closing), sleep(2000)]);
    if (chromeProc) {
        try {
            chromeProc.kill("SIGTERM");
        }
        catch { /* ignore */ }
    }
    if (xvfbProc) {
        try {
            xvfbProc.kill("SIGTERM");
        }
        catch { /* ignore */ }
    }
    process.exit(0);
}
process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });
