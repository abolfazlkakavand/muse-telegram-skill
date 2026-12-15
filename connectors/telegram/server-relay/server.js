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

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import zlib from "node:zlib";
import WebSocket, { WebSocketServer } from "ws";
import { createAuthLimiter, isTokenExpired } from "./lib/auth.js";
import { verifyInitData } from "./lib/initdata.js";
import { blankPanel, applyPanelPush, authorizePanel,
  requestPanelRefresh, panelRefreshStatus } from "./lib/panel.js";
import { createDownloads } from "./lib/downloads.js";
import { assertSafeNavigationUrl, isBlockedIp, resolveHost, pinnedLookupFor } from "./lib/ssrf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Release version. Bump together with VERSION in ../bin/telegram.py for
// every release; tests assert that they match. "-dev" = newer than the
// last published release.
const RELAY_VERSION = "3.9.46";

const RELAY_HOST = process.env.RELAY_HOST || "127.0.0.1";
const RELAY_PORT = Number(process.env.RELAY_PORT || 3000);
const RELAY_SECRET = process.env.RELAY_SECRET || "";
const RELAY_PUBLIC_URL = (process.env.RELAY_PUBLIC_URL || "").replace(/\/$/, "");
const CHROME_BIN = process.env.CHROME_BIN || "google-chrome";
const CHROME_PORT = Number(process.env.CHROME_PORT || 9222);
const CHROME_PROFILE = process.env.CHROME_PROFILE
  || path.join(__dirname, "chrome-profile");
const CHROME_EXTERNAL = process.env.CHROME_EXTERNAL === "1";
const CHROME_EXTERNAL_WAIT_MS = Math.max(0,
  Number(process.env.CHROME_EXTERNAL_WAIT_MS || 15000) || 0);
// Row 72: headed by default (see the env docs at the top). Headless
// Chrome is what Google sign-in refuses; a headed Chrome under Xvfb
// presents like a normal desktop browser. The fallback to headless
// when no display can be started keeps a server without the xvfb
// package working exactly as before.
const CHROME_HEADED = process.env.CHROME_HEADED !== "0";
// Row 78: performance over the WebGL experiment. Live WebGL stayed
// unavailable even with --use-angle=gl + Mesa llvmpipe, while the
// owner reported the headed/Mesa stack heavy and laggy. Default is
// therefore stock headed Chrome: no ANGLE flag and no Mesa env pin.
// CHROME_ANGLE=gl/gl-egl/vulkan remains an explicit one-variable
// WebGL A/B (and only then are the Mesa pins injected below).
// Allowlisted so a typo cannot inject arbitrary flags.
const CHROME_ANGLE_RAW = (process.env.CHROME_ANGLE || "default").trim().toLowerCase();
const CHROME_ANGLE = ["gl", "gl-egl", "vulkan", "default"].includes(CHROME_ANGLE_RAW)
  ? CHROME_ANGLE_RAW : "default";
// Row 76: opt-in Fetch-interception timing. Logs hostname,
// duration and outcome ONLY — never path/query/headers/cookies —
// so a slow page can be attributed to the SSRF check vs Chrome
// itself without leaking what was browsed.
const RELAY_FETCH_DEBUG = process.env.RELAY_FETCH_DEBUG === "1";
const CHROME_XVFB_BIN = process.env.CHROME_XVFB_BIN || "Xvfb";
const CHROME_DISPLAY = process.env.CHROME_DISPLAY || ":99";
// Row 73: timezone must cohere with the IP location. The old
// optional/unset behaviour left pages on UTC while the server IP
// geolocated to America/New_York — detectors flagged exactly that
// mismatch. Default to the US-East zone (this relay's reference
// deployment); installers elsewhere set CHROME_TIMEZONE to their
// server's zone (see docs/server-browser-setup.md). "off" is the
// explicit escape hatch. Applied to LOCAL tabs only: a remote
// (Notte) browser's proxy country can differ per session, so
// forcing the local server's zone onto it would create the same
// mismatch there.
const CHROME_TIMEZONE_RAW = (process.env.CHROME_TIMEZONE || "").trim();
const CHROME_TIMEZONE = CHROME_TIMEZONE_RAW.toLowerCase() === "off"
  ? ""
  : (CHROME_TIMEZONE_RAW || (process.env.TZ || "").trim()
     || "America/New_York");
const TLS_CERT = process.env.RELAY_TLS_CERT || "";
const TLS_KEY = process.env.RELAY_TLS_KEY || "";
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 24 * 60 * 60 * 1000);
// Frame tuning, row 78 performance-first. The owner explicitly
// flipped priority after rows 75-77: lower quality, remove lag and
// server pressure. Live separate-session measurement 2026-12-11 on
// his 2-vCPU relay (Wikipedia): scroll at the row-77 motion size
// 896x630 q65 delivered 11.2fps, ~75KB/frame, p95 gap 320ms; slider
// zoom at full 1024x720 q65 delivered 9.4fps in / ~6fps out with
// 80-86KB frames. That is encode/raster saturation, not a pacing
// cap problem. Defaults therefore use 896x630 q60 settled (the readability floor) and
// 640x450 q50 in motion (scroll/drag/zoom): motion pixels fall 49%
// vs 896x630 and 61% vs 1024x720 before the quality cut. Pacing
// rises to 18fps interacting because each frame is much cheaper;
// idle stays low at 8fps and the stream still pauses when reading
// a static page. The one-shot settled screenshot remains
// full-viewport, so stopped text is sharper than the live stream.
// Every value stays env-tunable for a stronger server.
function envIntClamped(name, fallback, min, max) {
  const v = Number(process.env[name]);
  if (!Number.isFinite(v) || process.env[name] === undefined
      || process.env[name] === "") return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}
const SCREENCAST_QUALITY = envIntClamped("SCREENCAST_QUALITY", 60, 1, 95);
// Row 80: ONE viewport for both browsers — the own-server Chrome
// and a remote (Notte) Chrome both browse at 1280x900, so the frame
// aspect, the displayed size and the touch mapping are identical.
// A tab whose real viewport still differs (override refused) keeps
// its MEASURED size on tab.viewportWidth/Height and every input
// path maps through that instead of assuming 1280x900.
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 900;
function tabViewport(tab) {
  const w = tab && tab.viewportWidth;
  const h = tab && tab.viewportHeight;
  return {
    width: Number.isFinite(w) && w > 0 ? w : VIEWPORT_WIDTH,
    height: Number.isFinite(h) && h > 0 ? h : VIEWPORT_HEIGHT,
  };
}
const SCREENCAST_MAX_WIDTH = envIntClamped("SCREENCAST_MAX_WIDTH", 896, 320, 1280);
const SCREENCAST_MAX_HEIGHT = envIntClamped("SCREENCAST_MAX_HEIGHT", 630, 180, 900);
const SCREENCAST_MAX_FPS = envIntClamped("SCREENCAST_MAX_FPS", 18, 0, 60);
const SCREENCAST_IDLE_FPS = envIntClamped("SCREENCAST_IDLE_FPS", 8, 0, 60);
// Row 77 adaptive resolution, row 78 sizes: light frames only
// while the page is moving; base size returns after the settle
// timer and a full-viewport settled screenshot follows.
const SCREENCAST_MOTION_WIDTH =
  envIntClamped("SCREENCAST_MOTION_WIDTH", 640, 320, 1280);
const SCREENCAST_MOTION_HEIGHT =
  envIntClamped("SCREENCAST_MOTION_HEIGHT", 450, 180, 900);
const SCREENCAST_MOTION_QUALITY =
  envIntClamped("SCREENCAST_MOTION_QUALITY", 50, 1, 95);
const SCREENCAST_ADAPTIVE = process.env.SCREENCAST_ADAPTIVE !== "0";
const SCREENCAST_MOTION_SETTLE_MS =
  envIntClamped("SCREENCAST_MOTION_SETTLE_MS", 600, 200, 5000);
// A viewer that connects while the screencast is on but receives no
// frame within this long is looking at a stuck stream (Chrome stopped
// painting or the CDP session died): the screencast is restarted once.
const SCREENCAST_STALL_MS = Number(process.env.SCREENCAST_STALL_MS || 5000);
// Bytes a viewer may have queued before the relay drops a frame for
// it instead of queueing a stale one behind it (see the screencast
// handler). Row 78: 128KB is roughly 3-4 light motion frames
// (base64) instead of a deep stale queue; dropping sooner keeps
// the page following the finger on a slow connection.
const FRAME_BACKLOG_BYTES = Number(process.env.FRAME_BACKLOG_BYTES || 131072);
// Adaptive frame rate: when a viewer cannot drain the stream, the
// relay used to only drop whole frames for it — bursts of nothing,
// then a burst of stale frames. Instead, after enough drops in a
// short window the screencast itself is halved (everyNthFrame 2), so
// Chrome generates fewer frames and the frames that do arrive stay
// evenly spaced; once the viewer drains cleanly for a while it steps
// back to full rate. The step up is fast, the step down is slow, so
// it cannot flap. The frame size/quality above are untouched —
// only the generation rate halves under backlog pressure.
const ADAPT_DROP_THRESHOLD = 8;
const ADAPT_DROP_WINDOW_MS = 1000;
const ADAPT_CLEAN_MS = 3000;
const ADAPT_MIN_CHANGE_MS = 1000;
const ADAPT_HIGH_SKIP = 2;
// How long the viewer may do nothing before the frame stream pauses:
// a live page (video, spinner, test progress) repaints continuously,
// and every frame is a download to the phone — measured live
// 2026-12-08 at ~300 KB/s, 8.7 fps, on an idle page. The page itself
// keeps running; any touch, key, scroll or navigation resumes the
// stream at once, so reading costs ~0 and interacting stays live.
const SCREENCAST_IDLE_MS = Number(process.env.SCREENCAST_IDLE_MS || 3000);
// A session token is short-lived: it is checked at every (re)connect and
// a fresh one is issued on refresh-token. Two hours comfortably covers a
// live browsing session; an expired token means reopening from the bot.
const TOKEN_TTL_MS = Number(process.env.TOKEN_TTL_MS || 2 * 60 * 60 * 1000);
// Remote (Notte) keepalive interval, see startRemoteKeepalive.
const NOTTE_KEEPALIVE_MS = Number(process.env.NOTTE_KEEPALIVE_MS || 60000);
// Row 54: how long POST /sessions waits, at most, for a remote tab
// to be ready to show a page (see waitForRemoteTabReady).
const REMOTE_READY_MS = Number(process.env.REMOTE_READY_MS || 10000);
const REMOTE_READY_POLL_MS = Number(process.env.REMOTE_READY_POLL_MS || 150);
// One readiness probe may not hang the wait: a Chrome that accepts
// the socket but never answers would otherwise eat the whole budget
// in a single 15s CDP call.
const REMOTE_READY_CALL_MS = 2000;
const AUTH_MAX_FAILURES = Number(process.env.AUTH_MAX_FAILURES || 5);
const AUTH_WINDOW_MS = Number(process.env.AUTH_WINDOW_MS || 5 * 60 * 1000);
const AUTH_LOCK_MS = Number(process.env.AUTH_LOCK_MS || 15 * 60 * 1000);
const authLimiter = createAuthLimiter({
  maxFailures: AUTH_MAX_FAILURES,
  windowMs: AUTH_WINDOW_MS,
  lockMs: AUTH_LOCK_MS,
});

// Optional Telegram initData binding for the WebApp socket (see
// lib/initdata.js). Only the HMAC-SHA256("WebAppData", bot token)
// value goes on this server — never the token itself. When set, the
// WebApp must prove with its first message that Telegram really
// opened it, for the owner's account; without these vars the
// per-session token alone authenticates the socket (the previous
// behaviour).
const INITDATA_SECRET = (process.env.TELEGRAM_INITDATA_SECRET_HEX || "").trim();
const INITDATA_OWNER_ID = (process.env.TELEGRAM_OWNER_ID || "").trim();
const INITDATA_REQUIRED = INITDATA_SECRET.length > 0;
if (process.env.TELEGRAM_BOT_TOKEN_SHA256) {
  // The old variable held SHA256(bot token): the login-widget scheme,
  // which never verified a Mini App initData. Refuse to start with
  // it set — silently ignoring it would leave the operator believing
  // the check is on while it is not.
  console.error("TELEGRAM_BOT_TOKEN_SHA256 is no longer used: it held"
    + " SHA256(bot token), which does not verify a Mini App initData."
    + " Set TELEGRAM_INITDATA_SECRET_HEX to the hex of"
    + " HMAC-SHA256(key=\"WebAppData\", msg=bot token) instead"
    + " (see docs/server-browser-setup.md section 11).");
  process.exit(1);
}
if (INITDATA_REQUIRED && !/^[0-9a-fA-F]{64}$/.test(INITDATA_SECRET)) {
  console.error("TELEGRAM_INITDATA_SECRET_HEX must be the 64-hex"
    + " HMAC-SHA256(key=\"WebAppData\", msg=bot token).");
  process.exit(1);
}

// Mini-app dashboard state (stage 6): the last snapshot the skill
// pushed, the registered owner id and the live panel-token hash.
// Memory only — a relay restart clears it and the next skill push
// (on /panel, or the watchman's periodic refresh) restores it.
const panelState = blankPanel();
// Browser downloads: GUID-named spool, caps + TTL prune (lib/downloads.js).
// DOWNLOAD_DIR enables it; behavior is set on a dedicated browser CDP
// socket so closing a viewer session never detaches it.
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || "";
const downloads = createDownloads({ dir: DOWNLOAD_DIR || undefined });
let downloadCdp = null;
async function ensureDownloadBehavior() {
  if (!DOWNLOAD_DIR || downloadCdp) return !!downloadCdp;
  try {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true, mode: 0o700 });
    const v = await (await fetch(
      `http://127.0.0.1:${CHROME_PORT}/json/version`)).json();
    const cdp = new Cdp(v.webSocketDebuggerUrl);
    await cdp.connect();
    cdp.on("Browser.downloadWillBegin", (e) =>
      downloads.willBegin(e.guid, e.suggestedFilename));
    cdp.on("Browser.downloadProgress", (e) => {
      downloads.progress(e.guid, e.receivedBytes, e.totalBytes,
        e.state, e.filePath);
      if (downloads.overCap(e.guid)) {
        cdp.send("Browser.cancelDownload", { guid: e.guid }).catch(() => {});
      }
    });
    cdp.onClose = () => { downloadCdp = null; };
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName", downloadPath: DOWNLOAD_DIR,
      eventsEnabled: true });
    downloadCdp = cdp;
    return true;
  } catch { return false; }
}

// The browser must never be sent to the relay's own host (its own
// services live there). Hostnames that fail the SSRF check below are
// refused with 403; see lib/ssrf.js.
let RELAY_HOSTNAME = "";
try {
  if (RELAY_PUBLIC_URL) RELAY_HOSTNAME = new URL(RELAY_PUBLIC_URL).hostname;
} catch { /* invalid public URL: navigation guard still applies */ }
const SSRF_OPTS = { blockedHosts: RELAY_HOSTNAME ? [RELAY_HOSTNAME] : [] };

// After navigation, a public page may have redirected into the private
// range. Check where the browser actually landed; if it is blocked,
// pull it back to about:blank. Returns true when the landing URL is OK.
// Works on any page object with {cdp, url} — a tab, or (via the
// session's mirrored fields) the session itself.
async function guardFinalUrl(page) {
  await refreshPageInfo(page);
  const url = page.url || "";
  if (!url.startsWith("http://") && !url.startsWith("https://")) return true;
  try {
    await assertSafeNavigationUrl(url, SSRF_OPTS);
    return true;
  } catch {
    try {
      await page.cdp.send("Page.navigate", { url: "about:blank" });
    } catch { /* ignore */ }
    page.url = "about:blank";
    return false;
  }
}

// TLS hardening (direct-TLS fallback): TLS 1.2 minimum, TLS 1.3
// preferred (Node negotiates the highest both sides support). Cipher
// list is Mozilla's intermediate profile: only AEAD ciphers with
// forward secrecy. Node's default minimum is already TLS 1.2; the
// explicit setting makes the floor a deliberate choice, not an
// accident of the runtime version.
const TLS_CIPHERS = [
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "DHE-RSA-AES128-GCM-SHA256",
  "DHE-RSA-AES256-GCM-SHA384",
].join(":");

if (!RELAY_SECRET || RELAY_SECRET.length < 16) {
  console.error("RELAY_SECRET is required (at least 16 characters).");
  console.error("Generate one with: openssl rand -hex 32");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const log = (msg) => console.log(`[${now()}] ${msg}`);

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Forwarded headers (CF-Connecting-IP, X-Forwarded-For) are only
// believed when a proxy you control is in front: set TRUST_PROXY=1
// when nginx or Cloudflare terminates in front of the relay. The
// relay is directly exposed (0.0.0.0 + direct TLS, no nginx — see
// docs/server-browser-setup.md), so by default they are ignored:
// anyone on the internet can forge them, and a forged header used to
// pick the lockout key, so an attacker could lock the owner out with
// the correct secret (row 12). The direct socket address is the key
// unless TRUST_PROXY says a proxy is in front.
const TRUST_PROXY = process.env.TRUST_PROXY === "1"
  || process.env.TRUST_PROXY === "true";

// The client IP for auth logging and rate limiting. Without a trusted
// proxy in front this is the direct socket address — the only value
// the client cannot forge.
function getClientIp(req) {
  if (TRUST_PROXY) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf) return cf.split(",")[0].trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

// How long the in-page SSRF check may take before the paused request
// is failed rather than left hanging: a slow resolver must not stall
// the page forever.
const FETCH_CHECK_TIMEOUT_MS = 5000;

// One paused in-page request: apply the same IP/DNS check as the
// navigation guard, then continue or fail it. Every path answers the
// pause — a request left unanswered would hang the page — and nothing
// here logs a URL (logs carry only ids and the time). Non-network
// requests (data:, blob:, ...) flow through unchecked. Page
// WebSocket handshakes (ws:/wss:) are checked the same way when
// Chrome pauses them here, and additionally guarded per tab with
// Network.setBlockedURLs + Network.webSocketCreated (see addTab),
// because Fetch interception of handshakes is not guaranteed.
async function handleFetchPaused(cdp, params) {
  const requestId = params && params.requestId;
  if (!requestId) return;
  const fail = async () => {
    try {
      await cdp.send("Fetch.failRequest", {
        requestId, errorReason: "BlockedByClient",
      });
    } catch { /* tab gone: nothing left to fail */ }
  };
  const cont = async () => {
    try {
      await cdp.send("Fetch.continueRequest", { requestId });
    } catch { /* tab gone: nothing left to continue */ }
  };
  try {
    const url = (params.request && params.request.url) || "";
    if (!url.startsWith("http://") && !url.startsWith("https://")
        && !url.startsWith("ws://") && !url.startsWith("wss://")) {
      await cont();
      return;
    }
    // Row 64 follow-up: a transient DNS failure must not block a
    // legitimate page. The AWS signup Continue step (navigating to
    // us-east-1.signin.aws) was still failing here even though the
    // navigate endpoint (which awaits the check with no timeout)
    // allowed the same hostname — the relay's DNS lookup is
    // intermittent/slow, and a single glitch failed the document
    // with BlockedByClient. A real browser does no per-request DNS
    // guard. So only a DEFINITIVE blocked verdict fails the
    // request ("blocked" code: the hostname or a resolved address
    // is on the blocklist). A transient failure — "unresolvable"
    // (DNS could not resolve the hostname) or the 5 s race timing
    // out — lets the request through: Chrome uses the same system
    // DNS, so if we cannot resolve the hostname, Chrome cannot
    // connect to a private address via it either; if DNS is merely
    // slow, Chrome resolves it in its own time instead of the page
    // dying with ERR_BLOCKED_BY_CLIENT. A hostname that DOES
    // resolve to a private/metadata address is still blocked.
    const fetchStartedAt = RELAY_FETCH_DEBUG ? Date.now() : 0;
    const verdict = await Promise.race([
      assertSafeNavigationUrl(url, { ...SSRF_OPTS, allowWebSocket: true }).then(
        () => ({ allowed: true }),
        (err) => ({
          allowed: false,
          unresolvable: !!(err && err.code === "unresolvable"),
        }),
      ),
      sleep(FETCH_CHECK_TIMEOUT_MS).then(() => ({
        allowed: false, unresolvable: true, timedOut: true,
      })),
    ]);
    if (RELAY_FETCH_DEBUG) {
      let host = "?";
      try { host = new URL(url).hostname; } catch { /* keep ? */ }
      const outcome = verdict.allowed ? "allowed"
        : verdict.timedOut ? "timeout-continued"
        : verdict.unresolvable ? "unresolvable-continued" : "blocked";
      log(`fetch-check host=${host} ms=${Date.now() - fetchStartedAt} ${outcome}`);
    }
    if (verdict.allowed || verdict.unresolvable) await cont();
    else await fail();
  } catch {
    await fail();
  }
}

// A page opened a WebSocket: apply the SSRF check to its URL. Only a
// definitive "blocked" verdict acts (pull the tab to about:blank,
// which tears the socket down); unresolvable/transient verdicts are
// left alone so a flaky DNS cannot kill a legitimate page. The URL
// itself is never logged — host only.
async function guardPageWebSocket(cdp, url) {
  if (!url || (!url.startsWith("ws://") && !url.startsWith("wss://"))) return;
  try {
    await assertSafeNavigationUrl(url, { ...SSRF_OPTS, allowWebSocket: true });
  } catch (err) {
    if (!err || err.code !== "blocked") return;
    let host = "?";
    try { host = new URL(url).hostname; } catch { /* keep ? */ }
    log(`blocked page websocket to ${host}`);
    try {
      await cdp.send("Page.navigate", { url: "about:blank" });
    } catch { /* tab gone */ }
  }
}

// ---------------------------------------------------------------------------
// Chrome supervision
// ---------------------------------------------------------------------------

let chromeProc = null;
let xvfbProc = null;
// "headed" | "headless" once THIS relay launched Chrome; "unknown"
// when it re-attached to a Chrome someone else started (a relay
// restart that left Chrome running). Reported on /health so the
// owner can confirm the headed mode actually took after a pull.
let chromeMode = "unknown";
// Row 74: true only when THIS relay spawned Chrome with TZ in its
// environment. Then the per-tab Emulation.setTimezoneOverride is
// redundant CDP surface and is skipped; a re-attached Chrome
// (relay restart) may predate the env, so it still gets the
// override. Reset whenever Chrome exits or is re-attached.
let chromeLaunchedWithTimezone = false;

async function chromeVersion() {
  try {
    const res = await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`,
      { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// Row 72: make sure a display exists for headed Chrome. An existing
// DISPLAY (desktop session, xvfb-run wrapper) is used as-is;
// otherwise the relay spawns its own Xvfb. Row 78: 1366x1024
// (a plausible desktop resolution) instead of 1680x1050 — still
// larger than the 1280x987 window (headless reported an 800x600
// screen smaller than its own window, a plain automation tell),
// with 21% fewer framebuffer pixels for Xvfb/compositing. Returns the
// DISPLAY value, or null when no display could be started (no xvfb
// package, display taken, ...) — the caller then falls back to
// headless instead of failing session creation.
async function ensureDisplay() {
  if (process.env.DISPLAY) return process.env.DISPLAY;
  if (xvfbProc) return CHROME_DISPLAY;
  const num = CHROME_DISPLAY.replace(/^:/, "").split(".")[0];
  const socket = `/tmp/.X11-unix/X${num}`;
  let failed = false;
  try {
    xvfbProc = spawn(CHROME_XVFB_BIN,
      [CHROME_DISPLAY, "-screen", "0", "1366x1024x24", "-nolisten", "tcp"],
      { stdio: "ignore" });
  } catch {
    return null;
  }
  xvfbProc.on("error", () => { failed = true; xvfbProc = null; });
  xvfbProc.on("exit", () => { failed = true; xvfbProc = null; });
  for (let i = 0; i < 30; i++) {
    if (failed) return null;
    if (fs.existsSync(socket)) return CHROME_DISPLAY;
    await sleep(100);
  }
  log("Xvfb did not create its display socket in time");
  if (xvfbProc) { try { xvfbProc.kill("SIGTERM"); } catch { /* ignore */ } }
  xvfbProc = null;
  return null;
}

async function ensureChrome() {
  if (await chromeVersion()) {
    // Re-attached to a Chrome this relay did not spawn: its launch
    // flags/environment are unknown (see chromeLaunchedWithTimezone).
    chromeLaunchedWithTimezone = false;
    if (CHROME_EXTERNAL) chromeMode = "external";
    return true;
  }
  if (CHROME_EXTERNAL) {
    // Hardened deployment: Chrome belongs to muse-chrome.service
    // running as the dedicated firewall user. Wait for systemd to
    // restart it, but never spawn Chrome as the relay user: that
    // process would sit outside the egress rules and silently undo
    // the firewall. Failing the session is the honest outcome.
    const deadline = Date.now() + CHROME_EXTERNAL_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(Math.min(300, Math.max(1, deadline - Date.now())));
      if (await chromeVersion()) {
        chromeLaunchedWithTimezone = false;
        chromeMode = "external";
        return true;
      }
    }
    log("external Chrome service did not answer on CDP; not spawning a fallback");
    return false;
  }
  // --no-sandbox is only needed when Chrome runs as root: Chrome
  // refuses to start as root with the sandbox on. The relay service
  // runs as a normal user (ubuntu), so the sandbox stays on there
  // (row 8). CHROME_NO_SANDBOX=1 forces it on, =0 forces it off
  // (tests) — same test-only pattern as ALLOW_LOCAL_CDP_URL=1.
  const noSandbox = process.env.CHROME_NO_SANDBOX !== undefined
    ? process.env.CHROME_NO_SANDBOX === "1"
    : (typeof process.getuid === "function" && process.getuid() === 0);
  // Row 72: headed unless CHROME_HEADED=0 or no display is available.
  const display = CHROME_HEADED ? await ensureDisplay() : null;
  const headed = !!display;
  if (CHROME_HEADED && !headed) {
    log("no display available (is the xvfb package installed?) —"
      + " falling back to headless Chrome; Google sign-in will"
      + " likely refuse it");
  }
  const args = [
    ...(headed ? [] : ["--headless=new"]),
    `--remote-debugging-port=${CHROME_PORT}`,
    ...(noSandbox ? ["--no-sandbox"] : []),
    "--disable-dev-shm-usage",
    `--user-data-dir=${CHROME_PROFILE}`,
    "--window-size=1280,900",
    ...(headed
      ? ["--window-position=0,0", "--no-first-run",
         "--no-default-browser-check", "--hide-crash-restore-bubble",
         // Row 78: no ANGLE/Mesa graphics stack by default. It
         // never produced WebGL live and the owner ordered the
         // pressure removed. An explicit CHROME_ANGLE A/B still
         // adds exactly that backend; never unsafe-swiftshader.
         ...(CHROME_ANGLE === "default" ? [] : [`--use-angle=${CHROME_ANGLE}`]),
         // Keep page compositing off any GL/llvmpipe path: on a
         // GPU-less 2-vCPU server software compositing is the
         // cheaper predictable path for 2D pages and scrolling.
         "--disable-gpu-compositing"]
      : ["--hide-scrollbars"]),
    // Row 74: cap raster threads so Chrome + Mesa + JPEG encode do
    // not oversubscribe a 2-vCPU server (thread thrash reads as
    // frame drops). Two threads still raster in parallel.
    "--num-raster-threads=2",
    // Row 76: AutomationControlled only in the headless fallback.
    // Headed Chrome already reports navigator.webdriver === false
    // (live detector 2026-12-11: hasWebdriverTrue false, isBot
    // false) — --remote-debugging-port alone does not set it — so
    // in headed mode the flag was a gratuitous extra change from
    // a stock Chrome launch, exactly the kind of deviation this
    // browser should not carry. Headless keeps it: there it is
    // what stops webdriver reporting true.
    ...(headed ? [] : ["--disable-blink-features=AutomationControlled"]),
    "about:blank",
  ];
  let spawnError = null;
  try {
    chromeProc = spawn(CHROME_BIN, args, {
      stdio: "ignore",
      // Row 73: TZ in Chrome's own environment, so the process
      // timezone itself matches the IP location (Intl, Date,
      // workers, downloads) instead of only the per-tab
      // Emulation.setTimezoneOverride. The override is still sent
      // per local tab: it covers a Chrome the relay re-attached
      // to (spawned before this env existed). CHROME_TIMEZONE=off
      // leaves the inherited environment untouched.
      env: {
        ...process.env,
        ...(headed ? { DISPLAY: display } : {}),
        ...(CHROME_TIMEZONE ? { TZ: CHROME_TIMEZONE } : {}),
        // Row 78: Mesa pins only for an explicit CHROME_ANGLE
        // WebGL A/B. By default neither pin is injected. When
        // that A/B is chosen, Mesa must be pinned to its software
        // driver or ANGLE's GL surface finds no usable GLX
        // config under Xvfb. LIBGL_ALWAYS_SOFTWARE=1 is the
        // documented pin for GPU-less servers; LP_NUM_THREADS
        // caps llvmpipe's worker threads at the server's core
        // count so a WebGL page cannot starve the relay/encode.
        // Operator-set values win.
        ...(headed && CHROME_ANGLE !== "default"
            && process.env.LIBGL_ALWAYS_SOFTWARE === undefined
          ? { LIBGL_ALWAYS_SOFTWARE: "1" } : {}),
        ...(headed && CHROME_ANGLE !== "default"
            && process.env.LP_NUM_THREADS === undefined
          ? { LP_NUM_THREADS: "2" } : {}),
      },
    });
  } catch (err) {
    log(`chrome spawn failed: ${err.code || err.message}`);
    return false;
  }
  chromeMode = headed ? "headed" : "headless";
  chromeLaunchedWithTimezone = !!CHROME_TIMEZONE;
  log(`chrome launching ${chromeMode}`
    + (headed ? ` (DISPLAY=${display})` : ""));
  chromeProc.on("error", (err) => { spawnError = err; chromeProc = null; });
  chromeProc.on("exit", () => {
    chromeProc = null;
    chromeMode = "unknown";
    chromeLaunchedWithTimezone = false;
    // Row 3, belt-and-braces: if Chrome died, every local session
    // is dead too — the per-tab onClose above normally catches this
    // first, but a socket that never fires its close still leaves a
    // zombie behind. Closing here covers that case.
    for (const session of [...sessions.values()]) {
      if (!session.remote && !session.closed) {
        log(`local Chrome exited, closing session ${session.id}`);
        void closeSession(session);
      }
    }
  });
  for (let i = 0; i < 40; i++) {
    if (await chromeVersion()) return true;
    if (spawnError) {
      log(`chrome spawn failed: ${spawnError.code || spawnError.message}`);
      return false;
    }
    await sleep(500);
  }
  log("chrome did not answer on the DevTools port in time");
  return false;
}

// ---------------------------------------------------------------------------
// Minimal CDP client (raw WebSocket, no extra dependency)
// ---------------------------------------------------------------------------

class Cdp {
  // wsUrl: a target-level WebSocket URL (local Chrome) or a
  // browser-level one (remote Chrome, see attachSession).
  // sessionId: when set, this Cdp drives ONE flattened target session
  // multiplexed over the parent's browser socket: every send carries
  // the sessionId, and incoming messages tagged with it are routed
  // to this child. A child never owns a socket — close() on it is a
  // no-op; the parent's socket is closed by the parent only.
  // opts.lookup: a dns.lookup-compatible function pinning the
  // connection to the addresses the SSRF guard already checked
  // (row 9) — the WebSocket must not re-resolve the hostname.
  // onClose: called once when the underlying socket closes (row 3);
  // the session owner sets it to tear the session down.
  constructor(wsUrl, sessionId = null, opts = {}) {
    this.wsUrl = wsUrl;
    this.sessionId = sessionId;
    this.lookup = opts.lookup || null;
    this.onClose = null;
    this.ws = null;
    this.parent = null;
    this.children = new Map(); // sessionId -> child Cdp
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl, {
        maxPayload: 16 * 1024 * 1024,
        ...(this.lookup ? { lookup: this.lookup } : {}),
      });
      const timer = setTimeout(() => reject(new Error("cdp connect timeout")), 10000);
      this.ws.on("open", () => { clearTimeout(timer); resolve(); });
      this.ws.on("error", (err) => { clearTimeout(timer); reject(err); });
      this.ws.on("message", (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        // Flattened mode tags every message for a target with its
        // sessionId (replies and events alike). Route it to that
        // target's child; a message with no sessionId belongs to
        // this (browser-level or local-target) connection. A
        // sessionId with no child is a detached session: drop it —
        // its events must never reach another tab's handlers.
        const owner = msg.sessionId
          ? this.children.get(msg.sessionId) : this;
        if (!owner) return;
        owner._dispatch(msg);
      });
      this.ws.on("close", () => {
        const fail = (cdp) => {
          for (const { reject: rej } of cdp.pending.values()) {
            rej(new Error("cdp closed"));
          }
          cdp.pending.clear();
        };
        fail(this);
        for (const child of this.children.values()) fail(child);
        // Row 3: the browser (or Chrome) went away — the session
        // owner tears the session down (notify the viewer, stop the
        // keepalive, clean up). Called once; the owner clears it
        // when it closes the socket itself.
        const cb = this.onClose;
        this.onClose = null;
        if (cb) { try { cb(); } catch { /* teardown must not throw */ } }
      });
    });
  }

  // One message's handling: resolve/reject a pending send by id, or
  // dispatch an event to this connection's handlers.
  _dispatch(msg) {
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve: res, reject: rej } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message || "cdp error"));
      else res(msg.result || {});
    } else if (msg.method) {
      for (const fn of this.eventHandlers.get(msg.method) || []) {
        try { fn(msg.params || {}); } catch { /* ignore handler errors */ }
      }
    }
  }

  // Attach a flattened target session multiplexed over this socket.
  // The child shares this connection's id counter, so ids stay
  // unique across the socket while each child's pending map stays
  // its own (a reply is routed back by its sessionId).
  attachSession(sessionId) {
    const child = new Cdp(this.wsUrl, sessionId);
    child.parent = this;
    this.children.set(sessionId, child);
    return child;
  }

  // Forget a flattened session: later messages tagged with it are
  // dropped instead of reaching a dead tab's handlers.
  detachSession(sessionId) {
    const child = this.children.get(sessionId);
    if (!child) return;
    this.children.delete(sessionId);
    for (const { reject: rej } of child.pending.values()) {
      rej(new Error("cdp session detached"));
    }
    child.pending.clear();
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      // A child sends through the parent's socket, with its
      // sessionId on the message; the parent's own sends carry none.
      const owner = this.parent || this;
      if (!owner.ws || owner.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("cdp not connected"));
        return;
      }
      const id = owner.nextId++;
      this.pending.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (this.sessionId) msg.sessionId = this.sessionId;
      owner.ws.send(JSON.stringify(msg));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`cdp timeout: ${method}`));
        }
      }, 15000);
    });
  }

  close() {
    if (this.parent) return; // multiplexed: the socket is the parent's
    try { this.ws && this.ws.close(); } catch { /* already closed */ }
  }
}

async function cdpHttp(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${CHROME_PORT}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`chrome ${method} ${path}: HTTP ${res.status}`);
  return res.json();
}

// A remote browser is driven over its browser-level CDP WebSocket,
// and CDP is full control of the browser (cookies, logged-in
// sessions) — so the URL is held to the same bar as a navigation
// target, plus a scheme rule: it must be wss:// to a public host.
// A cdp_url pointing at localhost or a private address would connect
// A resolved address is loopback when it is 127/8 or ::1 (incl. the
// ::ffff:127.x mapped form). Used only for the ALLOW_LOCAL_CDP_URL
// test exception in assertSafeCdpUrl below.
function isLoopbackIp(addr) {
  if (net.isIP(addr) === 4) return addr.split(".")[0] === "127";
  if (net.isIP(addr) === 6) {
    const lower = addr.toLowerCase();
    return lower === "::1" || lower.startsWith("::ffff:127.");
  }
  return false;
}

// the relay to an internal DevTools endpoint, and plain ws:// would
// carry the session in the clear. ALLOW_LOCAL_CDP_URL=1 lifts the
// check for tests only (the fake remote Chrome runs on loopback over
// plain ws://) — never set it in production.
//
// Returns { url, addrs }: the checked endpoint, plus the addresses
// the check accepted, so the connection can be pinned to them
// (row 9) — the caller passes them to pinnedLookupFor, and the
// WebSocket cannot be re-routed by a second DNS resolution.
async function assertSafeCdpUrl(urlString) {
  if (typeof urlString !== "string" || !urlString
      || urlString.length > 2048) {
    throw new Error("bad cdp_url");
  }
  let u;
  try { u = new URL(urlString); } catch { throw new Error("bad cdp_url"); }
  const allowLocal = process.env.ALLOW_LOCAL_CDP_URL === "1";
  if (u.protocol !== "wss:" && u.protocol !== "ws:") {
    throw new Error("cdp_url must be wss://");
  }
  if (u.protocol === "ws:" && !allowLocal) {
    throw new Error("cdp_url must be wss://");
  }
  const rawHost = u.hostname.toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1) : rawHost;
  if (allowLocal && isLoopbackAddr(host)) return { url: u, addrs: [host] };
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("blocked host");
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error("blocked address");
    return { url: u, addrs: [host] };
  }
  let addrs;
  try {
    addrs = await resolveHost(host);
  } catch {
    throw new Error("cannot resolve host");
  }
  if (!addrs || addrs.length === 0) throw new Error("cannot resolve host");
  // Every resolved address must be safe — except that, with the
  // test-only local exception, a loopback address is usable (the
  // fake remote Chrome runs on loopback). A non-loopback blocked
  // address still rejects the whole URL.
  const usable = [];
  for (const a of addrs) {
    if (isBlockedIp(a.address)) {
      if (allowLocal && isLoopbackIp(a.address)) usable.push(a.address);
      else throw new Error("blocked address");
    } else {
      usable.push(a.address);
    }
  }
  if (usable.length === 0) throw new Error("blocked address");
  return { url: u, addrs: usable };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const sessions = new Map(); // id -> session

function newToken() {
  return crypto.randomBytes(24).toString("base64url");
}

// ---------------------------------------------------------------------------
// Best-effort anti-bot stealth
// ---------------------------------------------------------------------------
// Google captchas datacenter IPs and headless Chrome. Hiding the
// automation signals only lowers the odds — it never promises no
// captcha, and a failure here must never break session creation.
const FALLBACK_CHROME_VERSION = "158.0.0.0";

function chromeVersionParts(version) {
  const m = String(version || "").match(/(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return { major: "158", full: FALLBACK_CHROME_VERSION };
  return {
    major: m[1],
    full: `${m[1]}.${m[2]}.${m[3] || "0"}.${m[4] || "0"}`,
  };
}

function desktopUserAgent(version) {
  const { full } = chromeVersionParts(version);
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${full} Safari/537.36`;
}

// Row 55: a real desktop Chrome's plugin set. Headless Chrome ships
// zero plugins; an empty navigator.plugins is a headless tell, so
// present the desktop set (PDF viewer + Native Client) with the
// PluginArray / Plugin / MimeType shape a page expects (length, item,
// namedItem, indexed access, enabledPlugin back-links).
// Row 72: only when the real set is empty. Headed Chrome ships the
// real PluginArray, and replacing it with plain objects is itself a
// tell (live 2026-12-11: bot.sannysoft.com failed exactly
// "Plugins is of type PluginArray" while everything else passed).
const STEALTH_PLUGINS_SOURCE = `(() => {
  if (navigator.plugins && navigator.plugins.length > 0) return;
  function mime(type, suffixes, description) {
    return { type, suffixes, description, enabledPlugin: null };
  }
  function plugin(name, filename, description, mimes) {
    const p = { name, filename, description, length: mimes.length };
    mimes.forEach((m, i) => { p[i] = m; m.enabledPlugin = p; });
    p.item = function (i) { return this[i] != null ? this[i] : null; };
    p.namedItem = function (t) {
      for (let i = 0; i < this.length; i++) {
        if (this[i].type === t) return this[i];
      }
      return null;
    };
    return p;
  }
  function pluginArray(plugins) {
    const a = { length: plugins.length, refresh: function () {} };
    plugins.forEach((p, i) => { a[i] = p; });
    a.item = function (i) { return this[i] != null ? this[i] : null; };
    a.namedItem = function (n) {
      for (let i = 0; i < this.length; i++) {
        if (this[i].name === n) return this[i];
      }
      return null;
    };
    return a;
  }
  const pdf = (type) => mime(type, "pdf", "Portable Document Format");
  const plugins = pluginArray([
    plugin("Chrome PDF Viewer", "internal-pdf-viewer",
      "Portable Document Format", [pdf("application/pdf")]),
    plugin("Chromium PDF Viewer", "internal-pdf-viewer",
      "Portable Document Format", [pdf("application/pdf")]),
    plugin("Microsoft Edge PDF Viewer", "internal-pdf-viewer",
      "Portable Document Format", [pdf("application/pdf")]),
    plugin("PDF Viewer", "mhjfbmdgcfjbbpaeojofohoefgiehjai",
      "Portable Document Format", [pdf("application/pdf")]),
    plugin("Native Client", "internal-nacl-plugin", "", [
      mime("application/x-nacl", "", "Native Client Executable"),
      mime("application/x-pnacl", "", "Portable Native Client Executable"),
    ]),
  ]);
  Object.defineProperty(Object.getPrototypeOf(navigator), "plugins",
    { get: () => plugins, configurable: true });
})();`;

// Row 55: headless Chrome's GPU is SwiftShader — a dead giveaway in
// the WebGL unmasked renderer. Only the two UNMASKED_* params are
// spoofed (to a Linux/Mesa Intel renderer, consistent with the Linux
// desktop UA above); every other getParameter call passes through to
// the real implementation, so pages that use WebGL keep working.
const STEALTH_WEBGL_SOURCE = `(() => {
  const RENDERER = "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)";
  const VENDOR = "Google Inc. (Intel)";
  // Row 72: spoof only a software renderer (SwiftShader/llvmpipe —
  // headless, or headed under Xvfb with no GPU). A real GPU renderer
  // is left alone: the override wrapper itself is non-native and
  // detectable, so it must not exist where it is not needed. The
  // check is lazy (first getParameter call) because creating a
  // WebGL context just to probe would itself be visible.
  let software = null;
  ["WebGLRenderingContext", "WebGL2RenderingContext"].forEach((name) => {
    const Ctx = typeof globalThis !== "undefined" ? globalThis[name] : null;
    if (!Ctx || !Ctx.prototype
        || typeof Ctx.prototype.getParameter !== "function") return;
    const orig = Ctx.prototype.getParameter;
    Object.defineProperty(Ctx.prototype, "getParameter", {
      value: function (p) {
        if (p === 37445 || p === 37446) {
          if (software === null) {
            const real = String(orig.call(this, 37445) || "");
            software = /swiftshader|llvmpipe|software|basic render/i
              .test(real);
          }
          if (software) return p === 37445 ? RENDERER : VENDOR;
        }
        return orig.call(this, p);
      },
      configurable: true,
      writable: true,
    });
  });
})();`;

// Row 73: probe a fresh tab BEFORE lying to it. Headed Chrome
// (row 72) already presents a real desktop UA (no HeadlessChrome),
// webdriver === false, the real PluginArray and the real
// window.chrome — live 2026-12-11 sannysoft passed all of those.
// Every override/script sent anyway is a detectable lie of its
// own: non-native getters, a wrapped WebGL getParameter, and a
// client-hints inconsistency the UA override itself introduced
// (brands Not-A.Brand 99 vs fullVersionList 24.0.0.0). So: probe
// first, and only fall back to the row-55 stealth when the tab
// actually looks headless/automated. The probe is one
// Runtime.evaluate on about:blank — no Runtime.enable (see
// finishTab), nothing a page can observe afterwards.
const BROWSER_PROBE_SOURCE = `/* museBrowserProbe */ (() => ({
  userAgent: navigator.userAgent,
  webdriver: navigator.webdriver,
  plugins: navigator.plugins ? navigator.plugins.length : 0,
  chromeRuntime: !!(window.chrome && window.chrome.runtime),
  languages: Array.from(navigator.languages || []),
  innerWidth, innerHeight, outerWidth, outerHeight,
  screenWidth: screen.width, screenHeight: screen.height,
  availWidth: screen.availWidth, availHeight: screen.availHeight,
  devicePixelRatio,
}))()`;

async function probeBrowser(cdp) {
  try {
    const r = await cdp.send("Runtime.evaluate", {
      expression: BROWSER_PROBE_SOURCE, returnByValue: true,
    });
    const v = r && r.result && r.result.value;
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function looksLikeRealDesktop(probe) {
  return !!probe
    && typeof probe.userAgent === "string"
    && !/HeadlessChrome/i.test(probe.userAgent)
    && probe.webdriver === false
    && Number(probe.plugins) > 0
    && probe.chromeRuntime === true;
}

async function applyStealth(cdp, { remote = false, probe = null } = {}) {
  // Row 73: timezone first, and on local tabs even when the
  // browser is otherwise real — headed mode fixed the headless
  // tells but pages still saw UTC against an America/New_York IP.
  // Emulation.setTimezoneOverride drives Intl/Date in the page;
  // TZ in Chrome's spawn env (ensureChrome) covers the process
  // side. Remote tabs are skipped (their proxy country varies).
  // Row 74: when this relay spawned Chrome with TZ already in its
  // environment, the override is redundant CDP surface (an
  // emulation tell a detector can probe) and is skipped; a
  // re-attached Chrome still gets it. A bad zone name must not
  // take the rest of stealth down.
  if (!remote && CHROME_TIMEZONE && !chromeLaunchedWithTimezone) {
    try {
      await cdp.send("Emulation.setTimezoneOverride",
        { timezoneId: CHROME_TIMEZONE });
    } catch (err) {
      log(`timezone override failed: ${err.message || err}`);
    }
  }
  if (looksLikeRealDesktop(probe)) {
    // Real headed Chrome: the truth is already correct. Sending
    // the UA override or any injected script would only add
    // detectable fakes, so send nothing.
    return;
  }
  const info = remote ? null : await chromeVersion();
  const browser = info && typeof info.Browser === "string" ? info.Browser : "";
  const { major, full } = chromeVersionParts(browser);
  // Independent CDP sends: issue them together instead of one
  // round trip at a time (a remote/Notte tab pays full latency
  // per await — this chain was a felt part of its late open).
  await Promise.all([
    cdp.send("Emulation.setUserAgentOverride", {
      userAgent: desktopUserAgent(browser),
      // Row 55: navigator.userAgentData (Client Hints) is a separate
      // surface from the UA string — without metadata it still reports
      // the real headless browser's brands. Keep it consistent with
      // the desktop UA above (same major version, Linux, not mobile).
      // Row 73: brands and fullVersionList must agree with each
      // other too (live: Not-A.Brand 99 vs 24.0.0.0).
      userAgentMetadata: {
        brands: [
          { brand: "Chromium", version: major },
          { brand: "Google Chrome", version: major },
          { brand: "Not-A.Brand", version: "24" },
        ],
        fullVersionList: [
          { brand: "Chromium", version: full },
          { brand: "Google Chrome", version: full },
          { brand: "Not-A.Brand", version: "24.0.0.0" },
        ],
        fullVersion: full,
        platform: "Linux",
        platformVersion: "6.8.0",
        architecture: "x86",
        bitness: "64",
        model: "",
        mobile: false,
      },
    }),
  // Row 55: the hides below are defined on Navigator.prototype —
  // where the real getters live — not as own properties on navigator.
  // An own-property defineProperty hide is itself detectable (a
  // detector checks Object.getOwnPropertyDescriptor(navigator,
  // "webdriver")); on the prototype there is no own property to find,
  // exactly like real Chrome.
  // Row 73: each hide is a conditional no-op when the real value
  // is already correct, so a partially-real browser (real
  // webdriver/languages, headless UA) keeps its native getters.
    cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "if (navigator.webdriver !== false) Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', { get: () => false, configurable: true });",
    }),
  // window.chrome as a data property (a value), like real Chrome —
  // not an accessor getter — with the top-level members a desktop
  // Chrome has (runtime, app, webstore), not just runtime.
  // Row 72: only when missing. Headed Chrome has the real object;
  // overwriting it with a plain-object fake is a tell of its own.
    cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "if (!(window.chrome && window.chrome.runtime)) Object.defineProperty(window, 'chrome', { value: { runtime: {}, app: { isInstalled: false }, webstore: {} }, writable: true, configurable: true, enumerable: true });",
    }),
    cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "if (JSON.stringify(Array.from(navigator.languages || [])) !== '[\"en-US\",\"en\"]') Object.defineProperty(Object.getPrototypeOf(navigator), 'languages', { get: () => ['en-US', 'en'], configurable: true });",
    }),
    cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: STEALTH_PLUGINS_SOURCE,
    }),
    cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: STEALTH_WEBGL_SOURCE,
    }),
  ]);
}

async function createSession(url, opts = {}) {
  if (opts.cdpUrl !== undefined && opts.cdpUrl !== null) {
    return createRemoteSession(url, opts.cdpUrl);
  }
  if (url) {
    try {
      await assertSafeNavigationUrl(url, SSRF_OPTS);
    } catch (err) {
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
  } catch (err) {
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
    if (session.closed) return false;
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
    } catch { /* not ready yet: keep polling until the deadline */ }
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
  } catch (err) {
    err.status = 400;
    throw err;
  }
  if (url) {
    try {
      await assertSafeNavigationUrl(url, SSRF_OPTS);
    } catch (err) {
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
  } catch (err) {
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
  if (session.keepaliveTimer) return;
  session.keepaliveTimer = setInterval(() => {
    const tab = activeTab(session);
    if (!tab) return;
    tab.cdp.send("Runtime.evaluate", {
      expression: "1", returnByValue: true,
    }).catch(() => { /* tab gone: the next tick retries */ });
  }, NOTTE_KEEPALIVE_MS);
  session.keepaliveTimer.unref();
}

// One tab of a session: a Chrome target plus its own CDP connection.
// Local Chrome only; remote sessions use addRemoteTab below.
async function addTab(session, url) {
  if (url) {
    try {
      await assertSafeNavigationUrl(url, SSRF_OPTS);
    } catch (err) {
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
  } catch {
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
  const { sessionId } = await browserCdp.send("Target.attachToTarget",
    { targetId, flatten: true });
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
async function addRemoteTab(session, url) {
  if (url) {
    try {
      await assertSafeNavigationUrl(url, SSRF_OPTS);
    } catch (err) {
      err.status = 403;
      throw err;
    }
  }
  const browserCdp = session.remote.browserCdp;
  const { targetId } = await browserCdp.send("Target.createTarget",
    { url: "about:blank" });
  const { sessionId } = await browserCdp.send("Target.attachToTarget",
    { targetId, flatten: true });
  const cdp = browserCdp.attachSession(sessionId);
  const tab = await finishTab(session, targetId, cdp, url);
  tab.remoteSessionId = sessionId;
  return tab;
}

// The tab to add, local or remote — the rest of the driving code
// never needs to know which one it is.
async function addTabForSession(session, url) {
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
  if (geometryIsNatural(probe)) return true;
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
    if (!wsUrl) return false;
    browserCdp = new Cdp(wsUrl);
    await browserCdp.connect();
    const { windowId } = await browserCdp.send(
      "Browser.getWindowForTarget", { targetId });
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
      if (geometryIsNatural(g)) return true;
      if (!g) return false;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (browserCdp) browserCdp.close();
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
  } catch (err) {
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
  if (!naturalGeometry && !alreadyViewport) try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1, mobile: false,
      ...(session.remote ? {} : { screenWidth: 1366, screenHeight: 1024 }),
    });
  } catch (err) {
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
  } catch (err) {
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
    if (tab.id !== session.activeTabId) return;
    tab.lastFrameAt = Date.now();
    // Row 74: forward first, ack on the pacing schedule. The ack
    // is what lets Chrome generate the next frame
    // (maxFramesInFlight 1), so pacing acks caps encode rate
    // without delaying the frame already in hand.
    scheduleFrameAck(session, tab, params.sessionId);
    const frame = JSON.stringify({ type: "frame", data: params.data });
    let dropped = 0;
    for (const viewer of session.viewers) {
      if (viewer.readyState !== WebSocket.OPEN) continue;
      // A slow viewer (phone on 4G) cannot drain frames as fast as
      // Chrome paints them; forwarding every frame queues stale ones
      // behind it and the page visibly lags the finger. If this
      // viewer's socket already holds more than a few frames, drop
      // this one — a newer frame follows right behind it.
      if (viewer.bufferedAmount > FRAME_BACKLOG_BYTES) { dropped++; continue; }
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
    } else if ((tab.frameSkip || 1) > 1 && session.lastFrameDropAt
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
    if (frame.parentId) return; // subframes (ads, embeds) are not navigation
    if (tab.id !== session.activeTabId) return;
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
    if (session.zoomGesture) session.zoomGesture.pending = null;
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
      try { await resumeScreencast(session); } catch { /* best-effort */ }
      try { await refreshActive(session); } catch { /* best-effort */ }
      await resyncScale(session, tab);
      if (wasPaused) {
        try { await sendFirstFrame(tab, session.viewers); } catch { /* best-effort */ }
      }
    })().catch(() => { /* state refresh is best-effort */ });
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

function activeTab(session) {
  return session.tabs.find((t) => t.id === session.activeTabId) || null;
}

function findTab(session, tabId) {
  return session.tabs.find((t) => t.id === tabId) || null;
}

// Keep the session's mirrored fields on the active tab.
function syncSessionFromTab(session) {
  const tab = activeTab(session);
  if (!tab) return;
  session.targetId = tab.id;
  session.cdp = tab.cdp;
  session.url = tab.url;
  session.title = tab.title;
  session.botCheck = !!tab.botCheck;
}

function tabList(session) {
  return session.tabs.map((t) => ({
    id: t.id, url: t.url, title: t.title,
    botCheck: !!t.botCheck,
    active: t.id === session.activeTabId,
  }));
}

function stateMessage(session) {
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
async function newTab(session) {
  const tab = await addTabForSession(session, "https://www.google.com");
  await activateTab(session, tab.id);
  return tab;
}

async function activateTab(session, tabId) {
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
    try { await stopScreencast(old); } catch { /* ignore */ }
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
    } catch (err) {
      log(`screencast start failed ${session.id}: ${err.message || err}`);
    }
    // One screenshot-frame to every viewer: the new tab's page may
    // be fully static, in which case the screencast emits nothing.
    sendFirstFrame(tab, session.viewers);
  }
  broadcastState(session);
  return tab;
}

async function closeTab(session, tabId) {
  const idx = session.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) {
    const err = new Error("tab_not_found");
    err.status = 404;
    throw err;
  }
  const tab = session.tabs[idx];
  if (session.remote) {
    await closeRemoteTab(session, tab);
  } else {
    // Disarm the row-3 teardown first: this close is on purpose
    // (the user closed one tab), so it must not kill the session.
    tab.cdp.onClose = null;
    try { tab.cdp.close(); } catch { /* ignore */ }
    try { await cdpHttp("GET", `/json/close/${tab.id}`); } catch { /* ignore */ }
  }
  // The target is closed now; the record is dropped the same way a
  // page-destroyed tab is (see removeTabFromSession).
  await removeTabFromSession(session, tabId);
}

// Detach and close one remote target. The remote (Notte) session
// itself is NEVER stopped here: its lifecycle belongs to the caller
// (the skill), which closes it through the Notte API — the relay
// only ever gives its own targets back.
async function closeRemoteTab(session, tab) {
  const browserCdp = session.remote && session.remote.browserCdp;
  if (!browserCdp) return;
  try {
    await browserCdp.send("Target.detachFromTarget",
      { sessionId: tab.remoteSessionId });
  } catch { /* target already gone */ }
  try {
    await browserCdp.send("Target.closeTarget", { targetId: tab.id });
  } catch { /* target already gone */ }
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
async function startTargetDiscovery(session) {
  try {
    let browserCdp;
    if (session.remote) {
      browserCdp = session.remote.browserCdp;
    } else {
      const version = await cdpHttp("GET", "/json/version");
      const wsUrl = version && version.webSocketDebuggerUrl;
      if (!wsUrl) throw new Error("no browser debugger url");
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
  } catch (err) {
    log(`target discovery unavailable ${session.id}: ${err.message || err}`);
  }
}

// A new page target appeared. Only page targets opened by one of
// THIS session's own tabs are claimed — the local Chrome is shared,
// and a target with no opener (or another session's opener) is not
// ours. (A noopener link carries no openerId and cannot be
// attributed, so it is left alone.)
async function handleTargetCreated(session, params) {
  if (session.closed) return;
  const info = (params && params.targetInfo) || {};
  if (info.type !== "page" || !info.targetId) return;
  if (!info.openerId || !findTab(session, info.openerId)) return;
  if (findTab(session, info.targetId)) return; // already attached
  await attachPageCreatedTab(session, info.targetId, info.url);
}

// Attach a page-created tab, start its screencast and make it
// active, so the phone shows the new tab at once and input goes to
// it — not to the old tab Chrome backgrounded. The tab is already
// open at its URL (the page opened it): it is never navigated, its
// info is refreshed from the page, and the tab list is broadcast.
async function attachPageCreatedTab(session, targetId, url) {
  if (session.closed || findTab(session, targetId)) return;
  let tab;
  try {
    tab = session.remote
      ? await attachRemotePageTab(session, targetId)
      : await attachLocalPageTab(session, targetId);
  } catch (err) {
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
  if (session.closed) return;
  const targetId = params && params.targetId;
  if (!targetId || !findTab(session, targetId)) return;
  void removeTabFromSession(session, targetId);
}

// Drop a tab from the session WITHOUT closing its target (the target
// is already gone). If it was the active tab, fall back to a
// neighbour — or a fresh Google tab when it was the last one — and
// broadcast the new tab list. The tab's own socket is disarmed first
// so its close cannot tear the session down afterwards.
async function removeTabFromSession(session, tabId) {
  const idx = session.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const tab = session.tabs[idx];
  const wasActive = tab.id === session.activeTabId;
  if (wasActive) {
    try { await stopScreencast(tab); } catch { /* ignore */ }
  }
  // The target is gone, but its socket may still be half-open:
  // disarm the row-3 teardown and close it. A remote tab's flattened
  // session is detached the same way — unless closeTab already did
  // it (see closeRemoteTab's remoteDetached mark): detaching twice
  // would double-count the detach.
  try { tab.cdp.onClose = null; } catch { /* ignore */ }
  if (!session.remote) {
    try { tab.cdp.close(); } catch { /* ignore */ }
  } else if (tab.remoteSessionId && !tab.remoteDetached) {
    const browserCdp = session.remote && session.remote.browserCdp;
    if (browserCdp) {
      try {
        await browserCdp.send("Target.detachFromTarget",
          { sessionId: tab.remoteSessionId });
      } catch { /* already detached */ }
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
      } catch (err) {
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
  if (session.closed) return;
  await sleep(200);
  if (session.closed) return;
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
  if (session.remote) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`,
      { signal: AbortSignal.timeout(500) });
    return res.ok;
  } catch {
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
      if (page.url && page.url !== "about:blank") return true;
      if (Date.now() >= deadline) break;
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
function resolveAddress(text) {
  let t = String(text || "")
    .replace(/^[\s\u200B-\u200F\u202A-\u202E\uFEFF/]+/, "")
    .replace(/[\s\u200B-\u200F\u202A-\u202E\uFEFF]+$/, "");
  if (!t) return null;
  // "https:/example.com" (one slash) is a pasted-link typo, not a search.
  t = t.replace(/^https?:\/(?!\/)/i, (m) => `${m}/`);
  if (/^https?:\/\//i.test(t)) return t;
  if (!/\s/.test(t) && t.includes(".")) return `https://${t}`;
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`;
}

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
function scheduleFrameAck(session, tab, sessionId) {
  const interacting = Date.now() - (session.lastInputAt || 0) < 2000;
  const fps = interacting ? SCREENCAST_MAX_FPS : SCREENCAST_IDLE_FPS;
  if (!fps) {
    tab.lastFrameAckAt = Date.now();
    tab.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    return;
  }
  const interval = 1000 / fps;
  const delay = Math.max(0, (tab.lastFrameAckAt || 0) + interval - Date.now());
  tab.pendingFrameAckId = sessionId;
  if (tab.frameAckTimer) return;
  tab.frameAckTimer = setTimeout(() => {
    tab.frameAckTimer = null;
    const id = tab.pendingFrameAckId;
    tab.pendingFrameAckId = null;
    tab.lastFrameAckAt = Date.now();
    if (id !== null && id !== undefined) {
      tab.cdp.send("Page.screencastFrameAck", { sessionId: id })
        .catch(() => {});
    }
  }, delay);
  if (typeof tab.frameAckTimer.unref === "function") {
    tab.frameAckTimer.unref();
  }
}

async function startScreencast(tab) {
  if (tab.screencastOn) return;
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
async function setFrameSkip(session, tab, skip) {
  if (!tab || !tab.screencastOn || tab.screencastPaused) return;
  if (session.viewers.size === 0) return;
  if (Date.now() - (session.lastRateChangeAt || 0) < ADAPT_MIN_CHANGE_MS) return;
  if ((tab.frameSkip || 1) === skip) return;
  tab.frameSkip = skip;
  session.lastRateChangeAt = Date.now();
  log(`frame rate ${skip === 1 ? "full" : "halved"} ${session.id}`);
  try {
    await stopScreencast(tab);
    await startScreencast(tab);
  } catch { /* a failed restart retries on the next input */ }
}

async function stopScreencast(tab) {
  if (!tab || !tab.screencastOn) return;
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
  try { await tab.cdp.send("Page.stopScreencast"); } catch { /* ignore */ }
}

// The stream was paused for idleness and the viewer did something (or
// the page navigated): restart it, with a fresh one-shot stall watch.
// A failed start leaves the paused flag set, so the next input retries.
async function resumeScreencast(session) {
  const tab = activeTab(session);
  if (!tab || !tab.screencastPaused) return;
  tab.screencastRestarted = false;
  try {
    await startScreencast(tab);
    watchScreencast(session, tab);
  } catch { /* next input retries */ }
}

// Any viewer input marks the session active and resumes a paused
// stream. Called for exactly the input message types (touch, mouse,
// key, text, wheel, action, navigate, tab-*).
async function noteViewerInput(session, opts = {}) {
  session.lastInputAt = Date.now();
  if (opts.flushAck) flushFrameAck(session);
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
            if (!session.closed) sendFirstFrame(t, session.viewers);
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
  if (!tab || !tab.screencastOn || tab.screencastPaused) return;
  if (session.viewers.size === 0) return;
  if (!!tab.castMotion === on) return;
  tab.castMotion = on;
  // If an operator configured identical base/motion frames, a
  // restart would only create a gap; keep the running stream.
  if (SCREENCAST_MOTION_WIDTH === SCREENCAST_MAX_WIDTH
      && SCREENCAST_MOTION_HEIGHT === SCREENCAST_MAX_HEIGHT
      && SCREENCAST_MOTION_QUALITY === SCREENCAST_QUALITY) return;
  try {
    await stopScreencast(tab);
    await startScreencast(tab);
  } catch { /* a failed restart retries on the next input */ }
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
  if (!tab || !tab.frameAckTimer) return;
  if (Date.now() - (tab.lastFrameAckAt || 0) < 50) return;
  clearTimeout(tab.frameAckTimer);
  tab.frameAckTimer = null;
  const id = tab.pendingFrameAckId;
  tab.pendingFrameAckId = null;
  tab.lastFrameAckAt = Date.now();
  if (id !== null && id !== undefined) {
    tab.cdp.send("Page.screencastFrameAck", { sessionId: id })
      .catch(() => {});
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
async function sendFirstFrame(tab, viewers) {
  try {
    const shot = await tab.cdp.send("Page.captureScreenshot",
      { format: "jpeg", quality: SCREENCAST_QUALITY });
    if (!shot || !shot.data) return;
    const frame = JSON.stringify({ type: "frame", data: shot.data });
    for (const ws of viewers) {
      if (ws.readyState === WebSocket.OPEN) ws.send(frame);
    }
  } catch (err) {
    log(`first frame failed: ${err.message || err}`);
  }
}

// Watch a running screencast: if no frame arrives within the stall
// window after a viewer connects, restart it once so the viewer is
// not left on a black screen forever. A frame that arrived after the
// watch started means the stream is alive and no restart happens.
// A tab that stopped being active is never restarted.
function watchScreencast(session, tab) {
  if (!tab.screencastOn || tab.screencastRestarted) return;
  const startedAt = Date.now();
  setTimeout(async () => {
    if (session.viewers.size === 0 || !tab.screencastOn
        || tab.screencastRestarted) return;
    if (tab.id !== session.activeTabId) return;
    if (tab.lastFrameAt && tab.lastFrameAt >= startedAt) return;
    tab.screencastRestarted = true;
    log(`screencast stalled ${session.id} — restarting`);
    try {
      await stopScreencast(tab);
      await startScreencast(tab);
    } catch (err) {
      log(`screencast restart failed ${session.id}: ${err.message || err}`);
    }
  }, SCREENCAST_STALL_MS).unref();
}

function broadcastState(session) {
  const state = JSON.stringify(stateMessage(session));
  for (const viewer of session.viewers) {
    if (viewer.readyState === WebSocket.OPEN) viewer.send(state);
  }
}

async function refreshPageInfo(page) {
  try {
    const res = await page.cdp.send("Runtime.evaluate", {
      expression: "({url: location.href, title: document.title})",
      returnByValue: true,
    });
    const v = res.result && res.result.value;
    if (v) {
      if (typeof v.url === "string") page.url = v.url;
      if (typeof v.title === "string") page.title = v.title;
    }
  } catch { /* page info is best-effort */ }
  // Google's "unusual traffic" page: a shared proxy IP (Notte) gets
  // flagged and Google answers searches with its /sorry/ page. The
  // page itself is the signal — its URL path is /sorry/ (stable) and
  // its heading says the traffic is unusual. This is IP reputation,
  // not the cookie choice: rejecting cookies does not cause it, and
  // no stealth setting removes it. The flag surfaces in the session
  // state so the agent can tell the owner to start a fresh session
  // in another country (a new proxy IP) instead of retrying here.
  const wasBotCheck = !!page.botCheck;
  page.botCheck = isBotCheckPage(page.url, page.title);
  if (page.botCheck && !wasBotCheck) {
    log(`bot-check page detected on tab ${page.id}`);
  }
}

// Google's "unusual traffic" (bot-check) page: the /sorry/ path on a
// Google host is the stable signal; the distinctive title text is a
// second signal in both languages seen live. Anything else is not it.
function isBotCheckPage(url, title) {
  try {
    const u = new URL(String(url || ""));
    if (/google\./i.test(u.hostname)
        && /^\/sorry(\/|$|\?)/i.test(u.pathname)) return true;
  } catch { /* not a URL: fall through to the title check */ }
  return /unusual traffic|ungew.hnlichen Datenverkehr/i
    .test(String(title || ""));
}

// Refresh the active tab's URL/title and mirror them on the session.
async function refreshActive(session) {
  const tab = activeTab(session);
  if (!tab) return;
  await refreshPageInfo(tab);
  await refreshHistory(tab);
  syncSessionFromTab(session);
}

// Real Chrome keeps the initial about:blank tab as a history entry —
// a fresh tab's history is [about:blank], not empty. That entry is
// not a page the user can go back to, so history moves skip blank
// entries in both directions. Returns the index of the nearest
// non-blank entry in the given direction, or -1 when there is none.
function nearestRealEntry(entries, idx, delta) {
  let i = idx + delta;
  while (i >= 0 && i < entries.length
      && entries[i].url === "about:blank") i += delta;
  return (i >= 0 && i < entries.length) ? i : -1;
}

// Chrome 158 removed Page.goBack / Page.goForward entirely — calling
// them answers "'Page.goBack' wasn't found" and the button silently
// does nothing. History moves through Page.getNavigationHistory +
// Page.navigateToHistoryEntry instead. Returns false when there is
// no real entry in that direction (a no-op, not an error).
async function goHistory(tab, delta) {
  const res = await tab.cdp.send("Page.getNavigationHistory");
  const entries = (res && res.entries) || [];
  const idx = typeof res.currentIndex === "number" ? res.currentIndex : -1;
  const target = nearestRealEntry(entries, idx, delta);
  if (target < 0) return false;
  await tab.cdp.send("Page.navigateToHistoryEntry",
    { entryId: entries[target].id });
  return true;
}

// Best-effort: whether the active tab can go back/forward, for the
// state message (the client greys the back button out when it can't).
// A session whose only earlier entry is about:blank reports
// canGoBack false. Flags keep their last value when the check fails.
async function refreshHistory(tab) {
  try {
    const res = await tab.cdp.send("Page.getNavigationHistory");
    const entries = (res && res.entries) || [];
    const idx = typeof res.currentIndex === "number" ? res.currentIndex : -1;
    tab.canGoBack = nearestRealEntry(entries, idx, -1) >= 0;
    tab.canGoForward = nearestRealEntry(entries, idx, +1) >= 0;
  } catch { /* history is best-effort */ }
}

// The page's current zoom, from the page itself. Best-effort:
// any failure returns null and the caller decides what to do
// without it. Only the scale is read — NOT the visual viewport
// offset (pageLeft/pageTop). CDP touch points are CSS pixels
// relative to the VISUAL viewport's corner (protocol: "relative
// to the main frame's viewport in CSS pixels"; Browsentic's
// Android-phone browser: "Points are CSS pixels from the visual
// viewport's corner, never scaled by the pinch zoom"), so a frame
// point (ax, ay) maps to a CDP point (ax/scale, ay/scale) and
// Chrome adds the visual offset itself. Adding pageLeft/pageTop
// (the row-69 first attempt) turns the point into a PAGE
// coordinate: Chrome reads it as visual-viewport-relative, so
// the pinch lands off-screen / clamped whenever the view is
// panned — the "zoom goes top-left" the user reported. The
// offset is therefore deliberately NOT read here.
async function readPageScale(tab) {
  try {
    const res = await tab.cdp.send("Runtime.evaluate", {
      expression: "window.visualViewport ? window.visualViewport.scale : 1",
      returnByValue: true,
    });
    const v = res.result && res.result.value;
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

// Row 67: re-read the page's ACTUAL scale and make the relay's
// tracking + the client's slider agree with it. A fresh page loads
// at 1, but a back/forward restore (bfcache) keeps the page's old
// zoom — assuming 1 after a navigation leaves the slider at 0
// while the page is still zoomed (the video's f13). Always
// broadcasts the state, even when the read fails (the current
// tracking is the best guess then); a failed read on a restore is
// corrected by the next reconciliation pass below.
const SCALE_RECONCILE_MS = Number(process.env.SCALE_RECONCILE_MS || 3000);
const SCALE_READ_TIMEOUT_MS = 2000;

async function resyncScale(session, tab) {
  if (!session || session.closed || !tab) return;
  try {
    const actual = await withTimeout(
      readPageScale(tab), SCALE_READ_TIMEOUT_MS, null);
    if (Number.isFinite(actual) && actual > 0) {
      session.lastPageScale = actual;
      session.confirmedScale = actual;
    }
  } catch { /* keep the current tracking; broadcast anyway */ }
  broadcastState(session);
}

// Periodic scale reconciliation (row 67): the slider and the page
// can drift apart if a zoom message is dropped in transit (the
// relay never sees it, so its tracking is right but the client's
// slider shows a value the page never reached) or if a navigation
// scale read fails. Every few seconds, when a viewer is attached
// and no gesture is in flight, re-read the actual scale and
// broadcast it, so the slider snaps back to the page's true scale
// instead of showing a value the page never reached. Skipped while
// a gesture is in flight so it never fights an active zoom, and
// skipped with no viewers (nothing to sync).
async function reconcileScale(session) {
  if (!session || session.closed) return;
  if (session.viewers.size === 0) return;
  const g = session.zoomGesture;
  if (g && g.inFlight) return;
  const tab = activeTab(session);
  if (!tab) return;
  await resyncScale(session, tab);
}

function startScaleReconciler(session) {
  if (session.scaleReconciler) return;
  session.scaleReconciler = setInterval(() => {
    void reconcileScale(session);
  }, SCALE_RECONCILE_MS);
  if (typeof session.scaleReconciler.unref === "function") {
    session.scaleReconciler.unref();
  }
}

function stopScaleReconciler(session) {
  if (session.scaleReconciler) {
    clearInterval(session.scaleReconciler);
    session.scaleReconciler = null;
  }
}

// After a pinch, set the scale the fingers asked for. The client's
// corrected move is only a gesture for immediate feedback — it can
// never land exactly, because the live probe (2026-12-09, real
// Chrome via Notte) proved the move's scale factor f(r) depends on
// Row 66: bounds on the gesture + the scale it is relative to.
// A zoom must never freeze. The row-65 gestureZoom could strand the
// zoom in two ways, and the user hit both: the slider stuck on 73,
// then a pinch stuck on 100 (max), and at 100 even touch died.
// (1) inFlight could stay true forever: the `session.closed` early
// return after the gesture skipped the clear, and a slow/hung CDP
// call stalled the pipeline while every later zoom (slider AND
// pinch — both go through here) was swallowed into `pending` and
// never applied. The client kept sending (the slider value moved
// to 0) but the page never moved. A new navigation reset it only
// because frameNavigated resets lastPageScale — it never touched
// zoomGesture. (2) The gesture factor drifted the anchor: it was
// computed from lastPageScale, which is set OPTIMISTICALLY to the
// target before the gesture lands. If the gesture undershoots (or
// the landing read fails and the optimistic value is never
// corrected), the next factor is relative to a scale Chrome never
// had, so the error compounds across a drag and the view goes
// crooked — and the `target === from` early return could drop a
// zoom the page still needed, because `from` was the optimistic
// guess. Touch is divided by the same optimistic scale, so at max
// zoom a wrong divisor makes taps land far off ("touch died").
// Fix: the factor is relative to confirmedScale (a scale a read
// actually confirmed); a failed read reverts lastPageScale to it;
// there is no "already there" early return (a stale confirmed scale
// would drop a zoom the page still needs — the freeze shape); the
// in-flight section is in try/finally so inFlight is ALWAYS cleared;
// the gesture and the landing read are bounded by timeouts; a landing
// that misses the target by >2% gets one correction gesture (same
// anchor); a timed-out/failed gesture clears any stuck Chrome touch
// state with an empty touchCancel so touch cannot die with the zoom.
// The ~30/sec fire-and-forget flow is unchanged (one in flight +
// latest pending, no per-move screenshot), so the smoothness the
// user praised stays.
// The pinch gesture is applied by the compositor ASYNCHRONOUSLY —
// real Chrome lands the zoom AFTER the CDP command returns, so a
// scale read immediately after the gesture can return the STALE
// pre-gesture scale. The relay used to trust that first read: it
// set confirmed/lastPageScale to the stale value, broadcast it (the
// client's slider snapped to the WRONG value), and fired a landing
// correction with a factor relative to a scale Chrome never had
// (the first gesture was still landing, so the correction could
// overshoot). The row-67 reconciler eventually corrected the slider,
// but only up to 3s later, and during a drag it skips (a gesture is
// in flight) — so the slider visibly jumped to the wrong value and
// the tracking diverged. Proven by the async-gesture experiment
// (zoom-delay-experiment.test.mjs): with the gesture landing 300ms
// after the CDP reply, a drag to 97 left the page at 2.90 but the
// relay broadcast 1 and the slider showed 0 until the reconciler
// corrected it 2s later.
// Fix: after a gesture, read the scale, and if it is still far from
// the target (it has not moved yet — a stale read — or the gesture
// genuinely undershot), wait one settle beat and re-read once, so
// the tracking, correction and broadcast use the TRUE settled
// scale. The fast path (gesture landed accurately) reads once and
// adds no delay, so smoothness is unchanged.
const GESTURE_SETTLE_MS = Number(process.env.GESTURE_SETTLE_MS || 120);
const GESTURE_TIMEOUT_MS = Number(process.env.GESTURE_TIMEOUT_MS || 5000);
const GESTURE_READ_TIMEOUT_MS = Number(
  process.env.GESTURE_READ_TIMEOUT_MS || 3000);
const GESTURE_CORRECTION_TOLERANCE = 0.02;

// Race a promise against a timeout; on timeout resolve to `fallback`
// (never reject), so a slow/hung CDP call cannot stall the caller.
function withTimeout(promise, ms, fallback) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Row 69: zoom with REAL two-finger touch events, not
// Input.synthesizePinchGesture. Live proof (2026-12-11, real Chrome
// 158 on the owner's relay): the synthetic pinch zooms IN but NEVER
// zooms out — a factor < 1 (even a small step, e.g. 0.92) leaves the
// page scale unchanged on Google AND on example.com, so the slider
// drag back to 5 left the page at 97's zoom and the reconciler could
// only report the (correct) stuck scale, never fix it. Real touch
// events do zoom out: a two-finger pinch-in via dispatchTouchEvent
// took Google 2.90 -> 1.0 and example.com 2.41 -> 1.0, and a
// pinch-out took 2.90 -> 4.0. Chrome's own pinch handling anchors
// at the fingers' midpoint and pans the visual viewport, so the
// anchor stays fixed on both axes — the same reason row 65 chose
// the native pinch in the first place. The relay therefore drives
// every zoom (slider, live finger pinch, release correction) with
// real touch events; the synthetic gesture is not used for zoom.
// The touch points are CSS pixels relative to the VISUAL
// viewport's corner (CDP: "relative to the main frame's viewport
// in CSS pixels"): a frame point (ax, ay) maps to a CDP point
// (ax/scale, ay/scale), and Chrome adds the visual offset itself.
// The visual viewport is 1280/scale x 900/scale CSS px, so the
// points are clamped to that, not to the 1280x900 frame.
const TOUCH_PINCH_START_PX = 400; // max starting finger distance,
// CSS px (row 71: was 200 — see below; the actual start distance
// is also bounded by the room around the anchor).
const TOUCH_PINCH_MIN_PX = 30; // keep the end distance above the
// ~27.5-dip minimum scaling span so Chrome still recognises a pinch.
// 30 (not 40): a pinch at scale 3 has a small visual viewport, so
// halving its distance must not be clamped up — clamping distorts
// the ratio and the zoom lands short of its target (row 69).
// Row 71: the standalone pinch is SEVERAL touchMoves (6) with a
// LARGE starting distance and the fingers' midpoint FIXED in CDP
// coordinates. Live measurement on real Chrome 158 (2026-12-11,
// the owner's relay, Google, d0 = starting finger distance):
// a single short pinch applies only a FRACTION of the requested
// ratio, and small ratios do NOTHING — from scale 1.13 a 0.87
// ratio at d0=200 moved the scale by 0 (1, 4, 8 slow moves and a
// hold all did nothing), and from scale 1.0 a 1.15 ratio at
// d0=200 also did nothing. That dead zone is what stranded the
// row-70 zoom-out at slider 11-13: its converge loop requested
// factors near 1 (0.85, 0.88, ...) that Chrome ignored. Two
// things break the dead zone, both measured live:
// - More moves accumulate: ratio 1.30 at d0=200 landed 1.130
//   (1 move), 1.160 (8), 1.239 (20); ratio 1.93 landed 1.678
//   (1), 2.029 (4), 2.261 (8).
// - A larger starting distance (more finger travel): ratio 1.15
//   landed 1.000 (d0=200), 1.070 (d0=400), 1.120 (d0=600);
//   ratio 0.87 from scale 1.13 landed factor 1.000 (d0=200),
//   0.932 (d0=400, 4 moves), 0.913 (d0=400, 8 moves).
// The midpoint stays FIXED in CDP coordinates (anchor /
// scaleBefore) for every move: Chrome anchors at the fingers'
// midpoint, and a fixed midpoint kept the centre content centred
// in live screenshots (zoom-in to scale 1.82, logo/search/chips
// centred). Recomputing the midpoint per step from the EXPECTED
// scale drifted the anchor live (content shifted, search box
// focused) and in the fake (row 65: 640 -> 639.88) — do not
// re-try it. The remaining undershoot is closed by the
// compensation + converge loop below. The live finger pinch
// stays one move per gestureZoom call (the user's real fingers
// move continuously; he confirmed it works).
const TOUCH_PINCH_MOVES = 6;
const TOUCH_PINCH_STEP_MS = 16;
const TOUCH_PINCH_MAX_PX = 600; // live finger pinch only: cap the
// moved distance so a correction cannot throw the user's fingers
// across the viewport (the standalone pinch is bounded by the
// room around its anchor instead).
const TOUCH_PINCH_IDS = [9001, 9002]; // fresh ids for a relay-made
// pinch, far from the client's finger ids, so a slider zoom never
// collides with a real finger already down.
const ZOOM_NO_PROGRESS_MAX = 2; // bail-out (row 69, perf): if the
// scale does not move at all for this many consecutive attempts at
// the same target, stop retrying it — a zoom that cannot land must
// not spin the gesture + settle + correction loop forever and
// saturate the shared CDP connection (the lag / low-frame-rate the
// user reported). The true scale is broadcast instead, so the
// slider still agrees with the page.
// Row 71: converge loop at the end of a drag (landing) +
// over-request compensation. Even a multi-move, large-distance
// pinch undershoots small factors (live: ratio 1.15 at d0=400
// landed 1.070), so the requested ratio over-asks: the gain is
// largest for small factors (where Chrome's dead zone eats the
// step) and tapers to 1 for large factors (which already land
// at or past the request — live: ratio 1.93 at d0=200, 4 moves
// landed 2.029). For a target of exactly 1.0 (slider 0) the
// ratio is pushed to at most 0.70: the scale clamps at 1, so
// overshooting is safe, and 0.70 reached 1.0 live even from the
// old stall point (scale 1.13, d0=200, 1 move). The converge
// loop then repeats corrections from fresh reads until the
// scale is within tolerance; each correction is pushed at least
// ZOOM_CONVERGE_MIN_PUSH outside 1 so it cannot land in the dead
// zone and creep, and the push halves whenever a correction
// overshoots to the other side, so it converges instead of
// oscillating around an intermediate target. Only at the end of
// a drag (no pending zoom): mid-drag the lightweight path below
// skips it, so a drag stays fast.
const ZOOM_CONVERGE_MAX = 6;
const ZOOM_CONVERGE_MIN_PUSH = 0.08;
const ZOOM_OUT_TO_ONE_RATIO = 0.70;
function pinchRatioFor(factor, target) {
  if (!Number.isFinite(factor) || factor <= 0) return 1;
  if (target <= 1 && factor < 1) {
    return Math.min(factor, ZOOM_OUT_TO_ONE_RATIO);
  }
  const gap = Math.abs(factor - 1);
  // Large zoom-in factors land PAST the request (live: ratio
  // 1.9332, 6 moves, d0=400 landed factor 2.0847), so the gain
  // tapers below 1 there instead of over-asking; zoom-out keeps
  // gain >= 1 (the scale clamps at 1, so overshoot is safe for
  // the common slider-0 case and converge trims the rest).
  const gain = factor > 1 && gap > 0.5
    ? Math.max(0.85, 1 - 0.3 * (gap - 0.5))
    : 1 + 0.5 * Math.max(0, 1 - gap / 0.5);
  const ratio = 1 + (factor - 1) * gain;
  return Math.max(0.4, Math.min(2.8, ratio));
}

async function gestureZoom(session, tab, target, ax, ay, opts = {}) {
  if (!session || session.closed || !tab) return;
  if (!Number.isFinite(target) || target <= 0) return;
  if (!Number.isFinite(ax) || !Number.isFinite(ay)) return;
  if (!session.zoomGesture) {
    session.zoomGesture = { inFlight: false, pending: null };
  }
  const g = session.zoomGesture;
  // Row 71: a pinch-release correction is not a user zoom. It is
  // computed asynchronously after the release (baseline + settle
  // read), so a slider zoom the user sends right after releasing
  // can start first — the correction must then be dropped, not
  // queued behind the slider zoom to undo it when it lands.
  // User zooms bump zoomUserSeq; a correction carries the seq
  // from its release and is dropped if a user zoom came after.
  const correction = !!opts.correction;
  if (!correction) session.zoomUserSeq = (session.zoomUserSeq || 0) + 1;
  const userSeq = correction && Number.isFinite(opts.userSeq)
    ? opts.userSeq : (session.zoomUserSeq || 0);
  if (correction && userSeq !== (session.zoomUserSeq || 0)) return;
  // Capture the latest target first: while a gesture is in flight
  // every zoom (slider or pinch) is kept as pending, even one whose
  // target equals the scale a read last confirmed — the in-flight
  // gesture may still move the scale, so dropping it here could
  // strand the page at the wrong zoom. A correction never
  // overwrites a queued user zoom.
  if (g.inFlight) {
    if (correction && g.pending && !g.pending.correction) return;
    // Row 69: stamp the queued zoom with the navigation generation
    // it belongs to — a drag's trailing zoom queued on the old page
    // must not fire after a navigation and re-zoom the new page.
    g.pending = {
      target, ax, ay, navSeq: session.navSeq || 0, correction, userSeq,
    };
    return;
  }
  // The scale to compute this gesture's factor from: the PREVIOUS
  // optimistic target (lastPageScale), not the last read. During a
  // drag the lightweight path below skips the scale read, so
  // confirmedScale is stale (pre-drag) — a factor relative to it
  // overshoots on zoom-in and undershoots on zoom-out. The
  // optimistic target is the best estimate of where the page is
  // (the multi-move pinch below lands nearly the full ratio, and
  // the end-of-drag converge loop corrects any residual with a
  // real read). Row 66's poisoning (factor relative to a scale
  // Chrome never had) is bounded the same way: a stale optimistic
  // value is corrected at landing, and a failed read reverts the
  // tracking below. There is deliberately NO "already there" early
  // return here: the base can be stale, and returning early on a
  // stale comparison would drop a zoom the page still needs — the
  // row-66 freeze shape. A ratio-1 pinch for a target we are
  // already at is a harmless no-op, so always attempting it is
  // safe.
  g.inFlight = true;
  if (session.zoomReadFailed) {
    // Row 71: the previous gesture's landing read failed, so the
    // tracking scale is stale (the gesture landed but its scale
    // was never confirmed). Re-read the true scale before
    // anchoring this gesture, or the pinch midpoint — computed
    // from the stale scale — drifts the centre. Only after a
    // failure, so the drag path stays read-free normally.
    session.zoomReadFailed = false;
    const fresh = await withTimeout(
      readPageScale(tab), GESTURE_READ_TIMEOUT_MS, null);
    if (Number.isFinite(fresh) && fresh > 0) {
      session.lastPageScale = fresh;
      session.confirmedScale = fresh;
    }
    if (session.closed) { g.inFlight = false; return; }
  }
  const prevScale = Number.isFinite(session.lastPageScale)
    && session.lastPageScale > 0
    ? session.lastPageScale
    : (Number.isFinite(session.confirmedScale)
      && session.confirmedScale > 0 ? session.confirmedScale : 1);
  const confirmed = Number.isFinite(session.confirmedScale)
    && session.confirmedScale > 0
    ? session.confirmedScale : prevScale;
  // Optimistic: keep the slider + coordinate division in sync while
  // the gesture is in flight. Only a display/tracking value — the
  // ratio above uses the previous scale, and a failed read reverts
  // this to the confirmed scale below.
  session.lastPageScale = target;
  let failed = false;
  try {
    // Send one real two-finger pinch with the given ratio (target /
    // scale-before) around the frame point (ax, ay). Two modes:
    // - Live finger pinch (session.pinch holds the two real fingers
    //   from the client's touchStart): move THOSE points (same ids)
    //   to the new distance — no new touchStart/touchEnd, so Chrome
    //   sees one continuous gesture. The points' current positions
    //   are kept on the pinch record and updated after each move.
    // - Standalone (slider zoom, release correction): no fingers
    //   down — a complete pinch: touchStart (fresh ids), moves,
    //   touchCancel.
    // Returns true when the dispatches were sent.
    //
    // COORDINATES (row 69, corrected): CDP touch points are CSS
    // pixels relative to the VISUAL viewport's corner — NOT page
    // coordinates. A frame point (ax, ay) maps to a CDP point
    // (ax/scale, ay/scale); Chrome adds the visual offset itself.
    // So the pinch is centred on (ax/scaleBefore, ay/scaleBefore)
    // with distances in visual-viewport CSS px, and the points are
    // clamped to the VISUAL viewport (1280/scale x 900/scale), not
    // the 1280x900 frame. Adding pageLeft/pageTop (the first row-69
    // attempt) sends a page coordinate that Chrome reads as
    // visual-viewport-relative — off-screen whenever the view is
    // panned, so the pinch anchors at the wrong place (the user's
    // "zoom goes top-left"). The live mode's stored points are
    // already CDP points (the client's touch handler divides by the
    // scale), so the same centred-on-(ax/scale) anchor applies.
    //
    // The anchor scale is PASSED IN (no read inside): the drag
    // path must not pay a CDP round-trip per gesture (row 70 lag).
    // Callers pass the best estimate (prevScale above).
    const sendTouchPinch = async (factor, px, py, scaleBefore,
      ratioOverride) => {
      if (!Number.isFinite(factor) || factor <= 0) return false;
      if (!Number.isFinite(scaleBefore) || scaleBefore <= 0) {
        scaleBefore = prevScale;
      }
      const anchorX = px / scaleBefore;
      const anchorY = py / scaleBefore;
      // The visual viewport in CSS px — the bounds the CDP points
      // must stay inside, so the pinch registers on-screen.
      const vp = tabViewport(tab);
      const vw = vp.width / scaleBefore;
      const vh = vp.height / scaleBefore;
      const live = session.pinch && Array.isArray(session.pinch.points)
        && session.pinch.points.length === 2;
      // Row 71: the standalone pinch over-requests the ratio
      // (pinchRatioFor) because Chrome undershoots small factors
      // into a dead zone; the converge loop passes an explicit
      // ratio when it needs a stronger push. The live finger
      // pinch never over-requests: it moves the user's real
      // fingers, and he confirmed that path works as-is.
      const ratio = live ? factor
        : (Number.isFinite(ratioOverride) && ratioOverride > 0
          ? ratioOverride : pinchRatioFor(factor, target));
      const dispatch = (type, pts) => tab.cdp.send(
        "Input.dispatchTouchEvent", { type, touchPoints: pts });
      try {
        if (live) {
          const pts = session.pinch.points;
          const curD = Math.hypot(
            pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 0;
          if (curD <= 0) return false;
          const wantD = Math.max(TOUCH_PINCH_MIN_PX,
            Math.min(TOUCH_PINCH_MAX_PX, curD * ratio));
          const dx = (pts[1].x - pts[0].x) / curD;
          const dy = (pts[1].y - pts[0].y) / curD;
          const moved = [
            { x: anchorX - dx * wantD / 2, y: anchorY - dy * wantD / 2, id: pts[0].id },
            { x: anchorX + dx * wantD / 2, y: anchorY + dy * wantD / 2, id: pts[1].id },
          ];
          await dispatch("touchMove", moved);
          session.pinch.points = moved;
          return true;
        }
        // Standalone (row 71): a complete pinch — touchStart,
        // TOUCH_PINCH_MOVES touchMoves interpolating the finger
        // distance geometrically, touchCancel — with the midpoint
        // FIXED in CDP coordinates at the anchor (see the
        // constants above for the live measurements: one short
        // move undershoots into a dead zone and stalls the
        // zoom-out; several moves with a large starting distance
        // land the ratio, and a fixed midpoint keeps the row-65
        // anchor). The start distance is as large as the room
        // around the anchor allows (more finger travel = less
        // dead zone), reduced for zoom-in so the END distance
        // also fits the room, and raised for a strong zoom-out
        // so the end distance stays above the minimum scaling
        // span.
        const room = Math.max(TOUCH_PINCH_MIN_PX,
          Math.min(anchorX, vw - anchorX) * 2);
        let d0 = Math.min(TOUCH_PINCH_START_PX, room);
        if (ratio > 1) d0 = Math.min(d0, room / ratio);
        if (ratio < 1) {
          d0 = Math.max(d0, Math.min(room, TOUCH_PINCH_MIN_PX / ratio));
        }
        const at = (d) => {
          // Clamp the HALF-distance symmetrically around the
          // anchor, not each point independently: clamping the
          // points separately shifts the midpoint when one side
          // hits the edge, while a symmetric half-distance keeps
          // the midpoint exactly on the anchor.
          const half = Math.max(0,
            Math.min(d / 2, anchorX, vw - anchorX));
          const y = Math.max(0, Math.min(vh, anchorY));
          return [
            { x: anchorX - half, y, id: TOUCH_PINCH_IDS[0] },
            { x: anchorX + half, y, id: TOUCH_PINCH_IDS[1] },
          ];
        };
        await dispatch("touchStart", at(d0));
        for (let i = 1; i <= TOUCH_PINCH_MOVES; i++) {
          await new Promise((r) => setTimeout(r, TOUCH_PINCH_STEP_MS));
          if (session.closed) return false;
          // Fire-and-forget: the moves go over one CDP socket, so
          // Chrome receives them in order; awaiting each reply
          // would serialise the gesture behind the CDP round-trip
          // (slow on a remote Chrome) for no ordering gain. The
          // touchCancel below is awaited, so a dead socket still
          // fails the gesture.
          dispatch("touchMove",
            at(d0 * Math.pow(ratio, i / TOUCH_PINCH_MOVES)))
            .catch(() => {});
        }
        // Row 70 (bug 2): end with touchCancel, NOT touchEnd. A
        // touchStart + touchEnd with barely-moved points is a TAP
        // in Chrome — during a drag each step's move is tiny, so
        // the slider pinch tapped whatever sat under the anchor
        // (the Gemini "Create" chip in the 71s video). touchCancel
        // ends the sequence without ever producing a tap, and the
        // zoom the moves already applied stays (live proof:
        // a raw pinch ending in touchCancel took Google 1.15 ->
        // 2.61 and back to 1.15).
        await dispatch("touchCancel", []);
        return true;
      } catch { return false; }
    };
    const sendGesture = (factor, scaleBefore, ratioOverride) =>
      withTimeout(
        sendTouchPinch(factor, ax, ay, scaleBefore, ratioOverride),
        GESTURE_TIMEOUT_MS, false);
    const readScale = () => withTimeout(
      readPageScale(tab), GESTURE_READ_TIMEOUT_MS, null);
    // Read the scale AFTER a gesture, waiting for it to settle.
    // A read immediately after the gesture can return the stale
    // pre-gesture scale (the compositor has not landed it yet). If
    // the first read is already at the target, trust it (fast path,
    // no delay). If it is far from the target, it may be stale OR
    // the gesture may have undershot — wait one settle beat and
    // re-read once, so the caller uses the true settled scale
    // either way. A failed read (null) is returned as-is; the
    // caller handles it.
    const readSettledScale = async (targetScale) => {
      const first = await readScale();
      if (!Number.isFinite(first) || first <= 0) return first;
      if (Math.abs(first - targetScale) / targetScale <= GESTURE_CORRECTION_TOLERANCE) return first;
      await new Promise((r) => setTimeout(r, GESTURE_SETTLE_MS));
      const second = await readScale();
      return Number.isFinite(second) && second > 0 ? second : first;
    };
    if (session.closed) return;
    if (!(await sendGesture(target / prevScale, prevScale))) failed = true;
    if (session.closed) return;
    // Row 70 (bug 3, lag): the DRAG path is lightweight. If more
    // zoom messages arrived while this gesture ran (g.pending is
    // set), the drag is still going — skip the scale read, the
    // settle wait and the correction entirely and go straight to
    // the next pending target. Each drag step then costs only the
    // pinch dispatches (no CDP round-trips, no 120ms wait), so the
    // page tracks the slider at ~10 gestures/sec instead of
    // ~3-5, and the lag / steppiness goes away. The slider shows
    // the optimistic target meanwhile (set above). Accuracy is
    // recovered at the end of the drag (no pending) by the settle
    // read + converge loop below, and by the 3s reconciler — the
    // same safety net as before.
    if (g.pending) {
      // Mid-drag: nothing more to do here. The pending target is
      // honoured after this call (below); the optimistic
      // lastPageScale already shows the newest target.
    } else {
      // End of drag (or a single zoom): land exactly. Read the
      // settled scale, then converge: repeat the correction,
      // each time from a fresh read, until within tolerance or
      // the attempt cap is spent. One correction is not enough
      // when a pinch undershoots (live: a 0.85 ratio moves the
      // scale by only ~0.97); the loop closes the gap.
      let actual = await readSettledScale(target);
      if (Number.isFinite(actual) && actual > 0) {
        session.confirmedScale = actual;
        session.lastPageScale = actual;
      } else {
        // The read failed: the optimistic target is unproven —
        // revert to the last confirmed scale so the next factor
        // and the touch division both use a scale Chrome
        // actually had, not a guess. But the gesture itself
        // landed, so the confirmed scale is now stale too: mark
        // it, and the next gesture re-reads the true scale
        // before anchoring (row 71 — anchoring from the stale
        // scale drifts the centre).
        session.lastPageScale = confirmed;
        session.zoomReadFailed = true;
        failed = true;
        actual = confirmed;
      }
      // Row 69 bail-out: if the scale did not move at all AND is
      // still far from the target, this target is not landing.
      // Count consecutive no-progress attempts at the same
      // target; once it hits the cap, stop retrying it — a zoom
      // that cannot land must not spin the gesture + settle +
      // correction loop forever and saturate the shared CDP
      // connection (the lag / low frame rate). The true scale is
      // broadcast below, so the slider still agrees with the
      // page. Any movement resets it.
      const moved = Math.abs(actual - prevScale) > 0.001;
      let farFromTarget = Math.abs(actual - target) / target
        > GESTURE_CORRECTION_TOLERANCE;
      if (!moved && farFromTarget) {
        const np = session.zoomNoProgress;
        if (np && np.target === target) np.count += 1;
        else session.zoomNoProgress = { target, count: 1 };
        if (session.zoomNoProgress.count >= ZOOM_NO_PROGRESS_MAX) {
          failed = true;
          if (g.pending && g.pending.target === target) g.pending = null;
          session.zoomNoProgress = null;
        }
      } else {
        session.zoomNoProgress = null;
      }
      // Converge (row 71): while still far from the target (and
      // the gesture + read succeeded), close the gap with
      // correction pinches at the same anchor, each relative to
      // the scale just read. The requested ratio over-asks
      // (pinchRatioFor) and is pushed at least
      // ZOOM_CONVERGE_MIN_PUSH outside 1, because a ratio near 1
      // lands in Chrome's dead zone and does not move the scale
      // at all (live: 0.87 from scale 1.13 at d0=200 moved it by
      // 0) — that is what stranded the row-70 zoom-out at slider
      // 11-13. For target 1.0 the ratio is at most 0.70 and the
      // scale clamps at 1, so it always lands. If a correction
      // overshoots to the other side of the target, the push
      // halves, so the loop converges instead of oscillating
      // around an intermediate target; if a correction does not
      // move the scale at all, the push doubles once before
      // giving up, so a dead-zone hit cannot strand the zoom.
      let pushScale = 1;
      let prevErr = actual - target;
      // Best-error stop: small corrections near the target are
      // noisy on real Chrome (live: ratio 1.04 moved the scale by
      // 0.0006, ratio 1.08 jumped it 5%), so the loop can bounce
      // around the tolerance band. If two moved corrections in a
      // row fail to beat the best error so far, stop and broadcast
      // the true scale (slider and page agree) instead of
      // creeping for seconds after release.
      let bestErr = Math.abs(prevErr);
      let staleCorrections = 0;
      for (let i = 0; i < ZOOM_CONVERGE_MAX && !failed && farFromTarget; i++) {
        if (session.closed) return;
        // A newer target queued while converging wins: stop
        // correcting toward the old one and let it run.
        if (g.pending) break;
        const factor = target / actual;
        // pushScale scales the whole over-request, not just the
        // minimum push: after an overshoot the next correction
        // asks for less than the compensated ratio, so the loop
        // settles instead of bouncing across the target.
        let ratio = 1 + (pinchRatioFor(factor, target) - 1) * pushScale;
        // The minimum push shrinks quadratically after an
        // overshoot: once a correction has flipped the error
        // sign, the dead zone is clearly not the problem, and a
        // full push would bounce across the target again. If the
        // gentler push lands in the dead zone after all, the
        // no-move doubling below restores it.
        const minPush = Math.min(0.12,
          ZOOM_CONVERGE_MIN_PUSH * pushScale * pushScale);
        if (Math.abs(ratio - 1) < minPush) {
          ratio = 1 + Math.sign(factor - 1) * minPush;
        }
        // A doubled push must not turn a small correction into a
        // huge one that slams past the target (or into the 1.0
        // clamp) — cap the correction ratio itself.
        ratio = Math.max(0.6, Math.min(1.6, ratio));
        if (!(await sendGesture(factor, actual, ratio))) {
          failed = true; break;
        }
        if (session.closed) return;
        const corrected = await readSettledScale(target);
        if (Number.isFinite(corrected) && corrected > 0) {
          const moved2 = Math.abs(corrected - actual) > 0.001;
          // How much of the remaining gap this correction closed.
          // A correction that closes under a quarter of it landed
          // in/near the dead zone (live: ratio 1.04 moved the
          // scale by 0.0006) — creeping like that exhausts the
          // correction cap far from the target, so it counts as
          // no progress and the push doubles below.
          const gapBefore = Math.abs(target - actual);
          const closedFrac = gapBefore > 0
            ? Math.abs(corrected - actual) / gapBefore : 1;
          session.confirmedScale = corrected;
          session.lastPageScale = corrected;
          actual = corrected;
          farFromTarget = Math.abs(actual - target) / target
            > GESTURE_CORRECTION_TOLERANCE;
          const err = actual - target;
          if (farFromTarget && Math.sign(err) !== Math.sign(prevErr)
              && prevErr !== 0) {
            pushScale *= 0.5; // overshot: push gentler next time
          }
          prevErr = err;
          if (moved2 && farFromTarget) {
            if (Math.abs(err) < bestErr) {
              bestErr = Math.abs(err);
              staleCorrections = 0;
            } else if (++staleCorrections >= 2) {
              break; // bouncing around the band: rest here
            }
          }
          if (farFromTarget && closedFrac < 0.25) {
            if (pushScale < 2) {
              pushScale *= 2; // dead zone: push harder
            } else if (!moved2) {
              // Still not moving at double push: a genuine
              // failure — stop so the loop cannot spin the CDP
              // connection. The true scale is broadcast below.
              failed = true;
              break;
            }
          }
        } else {
          session.lastPageScale = actual;
          session.zoomReadFailed = true;
          failed = true;
          break;
        }
      }
    }
  } finally {
    // ALWAYS cleared — exception, early return, timeout, session
    // close. A stuck inFlight used to swallow every later zoom.
    g.inFlight = false;
  }
  if (failed) {
    // A gesture that did not land (or a read that never came back)
    // may have left Chrome's touch state stuck (a phantom finger),
    // which takes touch down with the zoom. Clear it the way the
    // reconnect freeze-recovery does: one empty touchCancel. The
    // pinch record goes with it (row 69): the fingers are no longer
    // down in Chrome, so a later zoom must start a fresh standalone
    // pinch — if the record stayed, the next zoom would move the
    // cancelled fingers (live mode) and Chrome would ignore it,
    // stranding the zoom after a freeze.
    session.pinch = null;
    try {
      await tab.cdp.send("Input.dispatchTouchEvent", {
        type: "touchCancel", touchPoints: [],
      });
    } catch { /* best-effort */ }
  }
  const pending = g.pending;
  g.pending = null;
  const scaleState = JSON.stringify({ type: "state", pageScale: session.lastPageScale });
  for (const viewer of session.viewers) {
    if (viewer.readyState === WebSocket.OPEN) viewer.send(scaleState);
  }
  // Always honour the pending target (row 66): do NOT skip it when
  // it equals the confirmed scale — the confirmed scale can be stale
  // (a failed read leaves it at the previous value), and skipping
  // would strand the page at the wrong zoom. A factor-1 gesture for
  // a target we are already at is a harmless no-op. EXCEPT a pending
  // zoom queued before a navigation (row 69): its target belongs to
  // the old page, and running it now would re-zoom the new page —
  // drop it (the navigation handler already cleared pending, but a
  // pending queued just before the navigation can be dequeued here
  // after it, so check the generation too).
  if (pending && Number.isFinite(pending.target) && pending.target > 0
      && (pending.navSeq === undefined
        || pending.navSeq === (session.navSeq || 0))) {
    void gestureZoom(session, tab, pending.target, pending.ax, pending.ay,
      { correction: !!pending.correction, userSeq: pending.userSeq });
  }
}

// the finger distance AND on the starting scale: from scale 1,
// f(1.5) = 1.15 at d0=100, 1.30 at d0=200, 1.36 at d0=300; from
// scale 2 the same ratios land 5-13% higher again. No constant
// correction factor can cover that, so the final scale is always set
// directly with Emulation.setPageScaleFactor (verified exact on
// real Chrome: 1.5 -> 1.5) — whenever the gesture-start baseline
// was actually read. Only when the baseline read failed (so `from`
// is the last known scale, possibly stale) does the old >5% rule
// apply: a clear error is corrected, a small one is left alone
// rather than setting a scale we are not sure about.
async function correctPinchScale(session, tab, pinch, ratio, userSeq) {
  // Row 71: if the user zooms again after this release, their
  // zoom wins and this correction is dropped (see gestureZoom).
  // userSeq is captured when the release message arrives, before
  // any await, so a zoom sent right after the release is always
  // seen as newer.
  if (!Number.isFinite(userSeq)) userSeq = session.zoomUserSeq || 0;
  const baseline = await Promise.race([
    pinch.baseline,
    sleep(500).then(() => null),
  ]);
  const baselineRead = baseline !== null && baseline !== undefined;
  const from = baselineRead ? baseline : pinch.fallback;
  if (!Number.isFinite(from) || from <= 0) return;
  const expected = from * ratio;
  if (!Number.isFinite(expected) || expected <= 0) return;
  const clamped = Math.max(1, expected);
  // The move takes a moment to land: read after a beat.
  await sleep(150);
  if (session.closed) return;
  if ((session.zoomUserSeq || 0) !== userSeq) return;
  const actual = await readPageScale(tab);
  if (actual === null) return;
  if ((session.zoomUserSeq || 0) !== userSeq) return;
  const needsSet = baselineRead
    || Math.abs(actual - clamped) / clamped > 0.05;
  if (needsSet) {
    // Row 69: correct with a real two-finger touch pinch (see
    // gestureZoom), not a bare setPageScaleFactor — the set anchors
    // at the scroll offset (top-left) and would undo the gesture's
    // anchor work, and not a synthesised pinch gesture either: the
    // synthetic pinch cannot zoom out on real Chrome (row 69). The
    // real-touch pinch keeps the fingers' midpoint (or the centre,
    // when no midpoint was ever sent) fixed while it lands the
    // scale. The gesture's ratio is relative to the scale Chrome
    // actually reached (just read), not to lastPageScale — a replay
    // move already changed the scale without updating
    // lastPageScale — so sync both the tracking scale and the
    // confirmed scale to the read scale first (row 66:
    // gestureZoom's ratio uses the confirmed one).
    const vp = tabViewport(tab);
    const ax = Number.isFinite(pinch.midX) ? pinch.midX : vp.width / 2;
    const ay = Number.isFinite(pinch.midY) ? pinch.midY : vp.height / 2;
    session.lastPageScale = actual;
    session.confirmedScale = actual;
    await gestureZoom(session, tab, clamped, ax, ay,
      { correction: true, userSeq });
  } else {
    session.lastPageScale = actual;
    session.confirmedScale = actual;
  }
}

// Row 75: the keyboard mirror must start from the PAGE's truth.
// The old check returned only the field kind, so the phone's
// hidden input mirrored just what it had typed itself — its
// cursor/selection and the page's drifted apart the moment the
// owner tapped into the middle of existing text or selected some
// of it, and the next diff (autocorrect, paste-replace, a
// composition commit) deleted the wrong characters and inserted
// in the wrong place (live 2026-12-11: mirror "abcd"->"abX" with
// the page cursor mid-text produced "Xcd"; paste-replace over a
// selection wiped the whole field). The check now also returns
// the field's value and selection so the client can seed its
// mirror exactly. A password field's value is NEVER sent — only
// its length and selection, and the client mirrors bullets.
// Values over the cap come back null (the client then edits
// relative to the cursor instead of absolute ranges).
const KEYBOARD_FIELD_EXPR = `(() => { /* museKeyboardField */
  const el = document.activeElement;
  if (!el) return false;
  const editable = !!el.isContentEditable;
  const t = el.tagName;
  if (!editable && t !== "INPUT" && t !== "TEXTAREA" && t !== "SELECT") {
    return false;
  }
  if (el.disabled || el.readOnly) return false;
  const field = editable ? "EDITABLE" : t;
  if (field === "SELECT") return { field };
  const password = field === "INPUT" && el.type === "password";
  let value = "";
  let selStart = null;
  let selEnd = null;
  if (field === "EDITABLE") {
    value = el.textContent || "";
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      selStart = pre.toString().length;
      pre.setEnd(r.endContainer, r.endOffset);
      selEnd = pre.toString().length;
    }
  } else {
    value = password ? "" : (el.value || "");
    try {
      selStart = el.selectionStart;
      selEnd = el.selectionEnd;
    } catch (e) { /* number/date inputs have no selection API */ }
  }
  const valueLength = password ? (el.value || "").length : value.length;
  return {
    field,
    inputType: el.type || "",
    password,
    value: value.length > 10000 ? null : value,
    valueLength,
    selectionStart: selStart,
    selectionEnd: selEnd,
  };
})()`;

// Read the focused field's state, or null when no writable field
// is focused. Best-effort: any failure means no keyboard change.
async function readKeyboardField(tab) {
  try {
    const res = await tab.cdp.send("Runtime.evaluate", {
      expression: KEYBOARD_FIELD_EXPR,
      returnByValue: true,
    });
    const v = res.result && res.result.value;
    if (v === true) return { field: "INPUT" };
    if (v && typeof v === "object" && typeof v.field === "string") {
      return v;
    }
    return null;
  } catch {
    return null;
  }
}

// After a tap, open the phone keyboard only when the tap focused a
// writable field (search box, text area, select, editable text),
// seeded with the field's value + selection (row 75). The check
// runs in the page, so a tap on plain text or a link never pops
// the keyboard up — and when the tap did NOT focus a writable
// field, tell the phone to hide the keyboard it may still have
// open, so the next taps land on the page instead of a stuck
// keyboard. The immediate check right after touchEnd only ever
// SHOWS (focus may not have settled yet, and a premature hide
// would flicker the keyboard); the delayed check settles it.
async function maybeShowKeyboard(session, opts = {}) {
  if (session.viewers.size === 0) return;
  const tab = activeTab(session);
  if (!tab) return;
  // Row 77: the immediate and settled checks race each other
  // and any edit still applying — a stale read seeding last
  // put the mirror cursor at the pre-tap position (the owner's
  // cursor jumping to the line start/end). Reads run on the
  // keyboard chain (after pending edits) and only the latest
  // check may send.
  const seq = (session.kbdSyncSeq = (session.kbdSyncSeq || 0) + 1);
  await enqueueKeyboard(session, async () => {
    const state = await readKeyboardField(tab);
    if (seq !== session.kbdSyncSeq) return;
    if (!state && opts.immediate) return;
    const msg = state
      ? JSON.stringify({ type: "show-keyboard", ...state })
      : JSON.stringify({ type: "hide-keyboard" });
    for (const viewer of session.viewers) {
      if (viewer.readyState === WebSocket.OPEN) viewer.send(msg);
    }
  });
}

// Row 77: keyboard messages apply one at a time, in arrival
// order. The ws handler is not serialised, so an edit, a
// composition commit and a tap's re-seed read could interleave
// — the read saw the field before the edit landed and seeded
// the mirror stale, and the next diff re-sent typed text
// (duplication) or edited at the wrong cursor.
function enqueueKeyboard(session, fn) {
  const run = (session.kbdChain || Promise.resolve()).then(fn, fn);
  session.kbdChain = run.catch(() => {});
  return run;
}

function clampEditInt(v, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

async function dispatchKey(tab, key) {
  const vk = KEY_CODES[key];
  const params = { type: "keyDown", key, code: key };
  if (vk) {
    params.windowsVirtualKeyCode = vk;
    params.nativeVirtualKeyCode = vk;
  }
  await tab.cdp.send("Input.dispatchKeyEvent", params);
  await tab.cdp.send("Input.dispatchKeyEvent",
    { ...params, type: "keyUp" });
}

// Row 75: one atomic edit — replace [start, end) of the focused
// field with text. The client computes the range from its seeded
// mirror; the relay verifies it against the field's real length
// and falls back to a cursor-relative edit (deleteBefore /
// deleteAfter around the real selection) when the page changed
// under the mirror (a controlled field reformatting, a value too
// long to mirror). Selection is set in the page first, then
// Input.insertText replaces exactly that range — no burst of
// Backspaces deleting whatever happens to sit left of a cursor
// the mirror knew nothing about.
async function applyKeyboardEdit(session, tab, msg) {
  const text = typeof msg.text === "string" ? msg.text : "";
  if (text.length > 10000) return;
  const state = await readKeyboardField(tab);
  if (!state || state.field === "SELECT") {
    // No writable field (focus moved on): drop the edit. The
    // old plain-insert fallback landed the text wherever
    // Chrome happened to have focus (row 77).
    return;
  }
  const valueLength = Number.isInteger(state.valueLength)
    ? state.valueLength : 0;
  let start;
  let end;
  const absolute = Number.isInteger(msg.start)
    && Number.isInteger(msg.end)
    && msg.start >= 0 && msg.end >= msg.start
    && Number.isInteger(msg.expectedLength)
    && msg.expectedLength === valueLength
    && msg.end <= valueLength;
  if (absolute) {
    start = msg.start;
    end = msg.end;
  } else if (Number.isInteger(state.selectionStart)
      && Number.isInteger(state.selectionEnd)) {
    start = Math.max(0,
      state.selectionStart - clampEditInt(msg.deleteBefore, 10000));
    end = Math.min(valueLength,
      state.selectionEnd + clampEditInt(msg.deleteAfter, 10000));
  } else {
    // No selection API (number/date input): insert at the cursor,
    // or one Backspace for a pure deletion.
    if (text) await tab.cdp.send("Input.insertText", { text });
    else await dispatchKey(tab, "Backspace");
    return;
  }
  if (start === end && !text) return;
  // Skip the selection round trip when the range already IS the
  // page selection (plain typing, paste over a selection): one
  // CDP call, so the character lands with no added latency.
  if (state.selectionStart !== start || state.selectionEnd !== end) {
    await tab.cdp.send("Runtime.evaluate", {
      expression: `(() => { /* museKeyboardSelect(${start},${end}) */
        const el = document.activeElement;
        if (!el) return false;
        if (el.isContentEditable) {
          const walker = document.createTreeWalker(
            el, NodeFilter.SHOW_TEXT);
          let node;
          let pos = 0;
          let startNode = null;
          let startOff = 0;
          let endNode = null;
          let endOff = 0;
          while ((node = walker.nextNode())) {
            const len = node.textContent.length;
            if (startNode === null && ${start} <= pos + len) {
              startNode = node;
              startOff = ${start} - pos;
            }
            if (${end} <= pos + len) {
              endNode = node;
              endOff = ${end} - pos;
              break;
            }
            pos += len;
          }
          if (!startNode) return false;
          if (!endNode) { endNode = startNode; endOff = startOff; }
          const range = document.createRange();
          range.setStart(startNode, startOff);
          range.setEnd(endNode, endOff);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          return true;
        }
        try {
          el.setSelectionRange(${start}, ${end});
          return true;
        } catch (e) {
          return false;
        }
      })()`,
      returnByValue: true,
    });
  }
  if (text) {
    await tab.cdp.send("Input.insertText", { text });
  } else {
    await dispatchKey(tab, "Backspace");
  }
}

// Row 77: an older cached client may still stream composition
// messages. They are applied as plain range edits — NEVER as
// a page IME composition: Input.imeSetComposition painted the
// provisional word with a yellow highlight in the page (the
// owner's mid-text yellow text) and its commit raced the
// client's following input diff into duplicated suggestions.
// The current client sends diff edits only; this mapping keeps
// a stale WebApp correct too.
async function applyComposition(session, tab, msg) {
  const phase = msg.phase;
  const text = typeof msg.text === "string" ? msg.text : "";
  if (text.length > 10000) return;
  if (phase === "update") {
    if (!session.composition) {
      session.composition = {
        start: Number.isInteger(msg.start) ? msg.start : null,
        origEnd: Number.isInteger(msg.end) ? msg.end : null,
        prevText: "",
        baseLength: Number.isInteger(msg.expectedLength)
          ? msg.expectedLength : null,
      };
    }
    const rec = session.composition;
    if (rec.start === null || rec.origEnd === null) {
      if (text) await tab.cdp.send("Input.insertText", { text });
      rec.prevText = text;
      return;
    }
    const expected = rec.baseLength === null ? undefined
      : rec.baseLength - (rec.origEnd - rec.start)
        + rec.prevText.length;
    await applyKeyboardEdit(session, tab, {
      start: rec.start, end: rec.start + rec.prevText.length,
      text, expectedLength: expected,
      deleteBefore: rec.prevText.length, deleteAfter: 0,
    });
    rec.prevText = text;
    return;
  }
  if (phase === "commit") {
    const rec = session.composition;
    session.composition = null;
    if (rec && rec.start !== null && rec.origEnd !== null) {
      const expected = rec.baseLength === null ? undefined
        : rec.baseLength - (rec.origEnd - rec.start)
          + rec.prevText.length;
      await applyKeyboardEdit(session, tab, {
        start: rec.start, end: rec.start + rec.prevText.length,
        text, expectedLength: expected,
        deleteBefore: rec.prevText.length, deleteAfter: 0,
      });
      return;
    }
    await applyKeyboardEdit(session, tab, {
      start: msg.start, end: msg.end, text,
      expectedLength: msg.expectedLength,
      deleteBefore: clampEditInt(msg.deleteBefore, 10000),
      deleteAfter: clampEditInt(msg.deleteAfter, 10000),
    });
    return;
  }
  if (phase === "cancel") {
    const rec = session.composition;
    session.composition = null;
    if (rec && rec.start !== null && rec.prevText) {
      // Remove the provisional text the updates inserted.
      const expected = rec.baseLength === null ? undefined
        : rec.baseLength - (rec.origEnd - rec.start)
          + rec.prevText.length;
      await applyKeyboardEdit(session, tab, {
        start: rec.start, end: rec.start + rec.prevText.length,
        text: "", expectedLength: expected,
        deleteBefore: rec.prevText.length, deleteAfter: 0,
      });
    }
  }
}

async function closeSession(session) {
  // Idempotent: the row-3 onClose teardown and an explicit close can
  // race each other, and both must end in the same single teardown.
  if (session.closed) return;
  session.closed = true;
  // Tell every viewer first, so an open WebApp shows "closed"
  // instead of reconnecting forever to a dead session.
  const note = JSON.stringify({ type: "browser-closed" });
  for (const viewer of [...session.viewers]) {
    try {
      if (viewer.readyState === WebSocket.OPEN) viewer.send(note);
    } catch { /* ignore */ }
    try { viewer.close(); } catch { /* ignore */ }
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
    try { await stopScreencast(tab); } catch { /* ignore */ }
    if (session.remote) {
      await closeRemoteTab(session, tab);
    } else {
      try { tab.cdp.close(); } catch { /* ignore */ }
      try { await cdpHttp("GET", `/json/close/${tab.id}`); } catch { /* ignore */ }
    }
  }
  session.tabs = [];
  session.activeTabId = null;
  if (session.remote && session.remote.browserCdp) {
    // The browser socket goes away; the remote (Notte) session does
    // not — the caller closes that through the Notte API.
    try { session.remote.browserCdp.close(); } catch { /* ignore */ }
    session.remote.browserCdp = null;
  }
  if (session.browserCdp) {
    // Local Chrome only: the Target-discovery socket (see
    // startTargetDiscovery). Disarm its row-3 teardown first: this
    // close is on purpose.
    const browserCdp = session.browserCdp;
    session.browserCdp = null;
    browserCdp.onClose = null;
    try { browserCdp.close(); } catch { /* ignore */ }
  }
  sessions.delete(session.id);
  log(`session closed ${session.id}`);
}

// Expire sessions idle for longer than SESSION_TTL_MS.
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const session of [...sessions.values()]) {
    if (session.viewers.size === 0 && session.lastSeen < cutoff) {
      closeSession(session).catch(() => {});
    }
  }
}, 10 * 60 * 1000).unref();

// Pause the frame stream when the viewer has done nothing for the
// idle window (see SCREENCAST_IDLE_MS). A paused tab's stall watch
// sees screencastOn off and returns, so it never restarts a pause.
setInterval(() => {
  const now = Date.now();
  for (const session of [...sessions.values()]) {
    if (session.viewers.size === 0) continue;
    const tab = activeTab(session);
    if (!tab || !tab.screencastOn || tab.screencastPaused) continue;
    if (now - (session.lastInputAt || 0) > SCREENCAST_IDLE_MS) {
      tab.screencastPaused = true;
      stopScreencast(tab).catch(() => {});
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
    if (session.viewers.size === 0) continue;
    const tab = activeTab(session);
    if (!tab || !tab.screencastOn || tab.screencastPaused) continue;
    if (!tab.lastFrameAt) continue; // never emitted: static page
    if (now - tab.lastFrameAt <= SCREENCAST_STALL_MS) continue;
    // The user did something after the last frame: the view should
    // have updated. Without input after the frame, the page is
    // just static and the last frame is still correct.
    if ((session.lastInputAt || 0) <= tab.lastFrameAt) continue;
    if (now - (tab.stallRestartAt || 0) < SCREENCAST_STALL_MS * 3) continue;
    tab.stallRestartAt = now;
    log(`screencast stalled ${session.id} — restarting`);
    void (async () => {
      try {
        await stopScreencast(tab);
        await startScreencast(tab);
        // The restarted stream may still emit nothing (static
        // page): one screenshot so the view shows the current page.
        sendFirstFrame(tab, session.viewers);
      } catch (err) {
        log(`screencast restart failed ${session.id}: ${err.message || err}`);
      }
    })();
  }
}, 1000).unref();

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

const PUBLIC_DIR = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

// Security headers on every HTTP response (API + WebApp page).
// CSP: the page loads its script from 'self' plus telegram.org
// (telegram-web-app.js), opens a WebSocket back to 'self', shows
// frames as data: images, and uses an inline <style> block —
// everything else is denied. Referrer-Policy no-referrer keeps the
// session token (which lives in the page URL) out of Referer headers
// when the page fetches telegram-web-app.js. HSTS is sent only when
// the effective scheme is https (direct TLS, or X-Forwarded-Proto
// from nginx/Cloudflare) — never on plain local http.
const CSP = [
  "default-src 'none'",
  "script-src 'self' https://telegram.org",
  "connect-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function setSecurityHeaders(req, res) {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=()");
  const https = req.socket.encrypted === true
    || req.headers["x-forwarded-proto"] === "https";
  if (https) {
    res.setHeader("Strict-Transport-Security",
      "max-age=31536000; includeSubDomains");
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) { resolve(null); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error("invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function requireAuth(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return safeEqual(token, RELAY_SECRET);
}

function appBaseUrl(req) {
  if (RELAY_PUBLIC_URL) return RELAY_PUBLIC_URL;
  const proto = req.headers["x-forwarded-proto"]
    || (req.socket.encrypted ? "https" : "http");
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  return `${proto}://${host}`;
}

// Static WebApp/panel files: no secrets, same for everyone. The
// owner saw the Telegram splash hang for seconds on open
// (2026-12-12): app.js is ~64 KB and was re-downloaded in full,
// uncompressed, on every open (no-cache, no ETag, no gzip).
// Revalidation stays (no-cache) so a relay update is never stale,
// but an unchanged file now answers 304 and a changed one ships
// gzipped (~5x smaller). The gzip body is cached per ETag.
const staticGzipCache = new Map();
function serveStaticFile(req, res, file) {
  const full = path.join(PUBLIC_DIR, file);
  fs.readFile(full, (err, data) => {
    if (err) { sendJson(res, 404, { error: "not_found" }); return; }
    const etag = '"' + crypto.createHash("sha256")
      .update(data).digest("hex").slice(0, 32) + '"';
    const headers = {
      "Content-Type": MIME[path.extname(full)]
        || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag,
      Vary: "Accept-Encoding",
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
      let gz = staticGzipCache.get(file);
      if (!gz || gz.etag !== etag) {
        gz = { etag, body: zlib.gzipSync(data, { level: 9 }) };
        staticGzipCache.set(file, gz);
      }
      res.writeHead(200, { ...headers,
        "Content-Encoding": "gzip",
        "Content-Length": gz.body.length });
      res.end(gz.body);
      return;
    }
    res.writeHead(200, { ...headers,
      "Content-Length": data.length });
    res.end(data);
  });
}

function serveStatic(req, res) {
  const url = new URL(req.url, "http://localhost");
  let file = url.pathname === "/app/" || url.pathname === "/app"
    ? "index.html" : url.pathname.replace(/^\/app\//, "");
  if (!file || file.includes("..") || file.includes("/")) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  serveStaticFile(req, res, file);
}

// The dashboard page is two static files with no data and no secrets
// in them; everything personal arrives via POST /panel/data after
// authorization. Whitelist only — no path joining from user input.
const PANEL_FILES = { "/panel": "panel.html", "/panel/": "panel.html",
                      "/panel/panel.js": "panel.js" };

function isPanelStatic(req) {
  if (req.method !== "GET") return false;
  try {
    return Object.hasOwn(PANEL_FILES, new URL(req.url, "http://localhost").pathname);
  } catch { return false; }
}

function servePanelStatic(req, res) {
  const url = new URL(req.url, "http://localhost");
  const file = PANEL_FILES[url.pathname];
  if (!file) { sendJson(res, 404, { error: "not_found" }); return; }
  serveStaticFile(req, res, file);
}

const KEY_CODES = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

async function handleApi(req, res) {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);

  if (req.method === "GET" && url.pathname === "/health") {
    const chrome = !!(await chromeVersion());
    // Row 18: /health is unauthenticated, so it reports no session
    // count — only liveness (ok/version/chrome/uptime). The version is
    // not sensitive and lets doctor prove which relay build is running.
    sendJson(res, 200, {
      ok: true, version: RELAY_VERSION, chrome,
      // Row 72: "headed" | "headless" | "unknown" (re-attached to a
      // Chrome this relay did not launch). Not sensitive, and it is
      // how the owner confirms the headed mode took after a pull.
      chrome_mode: chrome ? chromeMode : "unknown",
      // Booleans only (no secret material): doctor warns when the
      // panel HMAC secret or the egress firewall is not configured.
      panel_initdata_configured: INITDATA_REQUIRED,
      egress_firewall_configured:
        process.env.EGRESS_FIREWALL_ACTIVE === "1",
      uptime_seconds: Math.floor(process.uptime()),
    });
    return;
  }

  const ip = getClientIp(req);
  if (authLimiter.isLocked(`http:${ip}`)) {
    res.setHeader("Retry-After", String(Math.ceil(AUTH_LOCK_MS / 1000)));
    sendJson(res, 429, { error: "too_many_attempts" });
    return;
  }

  // POST /panel/data — the dashboard page reads the last snapshot.
  // No Bearer secret here (the page must never hold it): authorization
  // is the panel token + owner initData (+ Telegram's signature when
  // configured), see lib/panel.js. Failures count toward the same
  // lockout as API auth failures. The token/initData travel in the
  // POST body, never the URL, and are never logged.
  if (req.method === "POST" && (url.pathname === "/panel/data"
      || url.pathname === "/panel/refresh")) {
    let panelBody = null;
    try {
      panelBody = await readBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    const verdict = authorizePanel(panelState, panelBody, {
      initDataSecretHex: INITDATA_SECRET,
      envOwnerId: INITDATA_OWNER_ID,
    });
    if (!verdict.ok) {
      if (verdict.status === 401) {
        authLimiter.recordFailure(`http:${ip}`);
        log(`panel auth failed from ${ip}`);
      }
      sendJson(res, verdict.status, { error: verdict.error });
      return;
    }
    if (url.pathname === "/panel/refresh") {
      // Authorized refresh tap: record the request; the watchman
      // picks it up on its next loop and pushes a fresh snapshot.
      // The page then polls /panel/data until snapshot_at passes
      // requested_at. No data is returned here on purpose — the
      // checkmark must mean NEW data actually arrived.
      const r = requestPanelRefresh(panelState);
      sendJson(res, 200, {
        ok: true,
        refresh_seq: r.seq,
        deduped: r.deduped,
        requested_at: new Date(r.requestedAt).toISOString(),
        snapshot_at: panelState.snapshotAt
          ? new Date(panelState.snapshotAt).toISOString() : null,
        relay_version: RELAY_VERSION,
        server_time: new Date().toISOString(),
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      snapshot: panelState.snapshot,
      snapshot_at: new Date(panelState.snapshotAt).toISOString(),
      relay_version: RELAY_VERSION,
      server_time: new Date().toISOString(),
    });
    return;
  }

  if (!requireAuth(req)) {
    // Failed auth is logged (method + path + IP only — never the token)
    // and counted: too many failures from one IP locks it out for a
    // while, so guessing the secret stops being free.
    authLimiter.recordFailure(`http:${ip}`);
    log(`auth failed ${req.method} ${url.pathname} from ${ip}`);
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  let body = null;
  if (req.method === "POST") {
    try {
      body = await readBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
  }

  // Browser downloads (Bearer-authenticated above): list, stream a
  // completed file, delete after confirmed Telegram delivery.
  if (url.pathname === "/downloads" && req.method === "GET") {
    const supported = await ensureDownloadBehavior();
    downloads.prune();
    sendJson(res, 200, { ok: true, supported,
      downloads: downloads.list() });
    return;
  }
  const dlMatch = url.pathname.match(/^\/downloads\/([A-Za-z0-9-]{8,64})(\/content)?$/);
  if (dlMatch && req.method === "GET" && dlMatch[2]) {
    const it = downloads.get(dlMatch[1]);
    if (!it || it.state !== "completed" || !it.filePath ||
        !fs.existsSync(it.filePath)) {
      sendJson(res, 404, { error: "download_not_ready" }); return;
    }
    const st = fs.statSync(it.filePath);
    res.writeHead(200, { "Content-Type": "application/octet-stream",
      "Content-Length": st.size,
      "X-Download-Name": encodeURIComponent(it.name) });
    fs.createReadStream(it.filePath).pipe(res);
    return;
  }
  if (dlMatch && req.method === "DELETE" && !dlMatch[2]) {
    sendJson(res, 200, { ok: true, deleted: downloads.remove(dlMatch[1]) });
    return;
  }

  // POST /panel/snapshot — the skill pushes the dashboard snapshot
  // (Bearer-authenticated above; the relay secret never reaches the
  // panel page). Token fields are present only on a fresh /panel
  // mint; a periodic refresh omits them and keeps the live token.
  // GET /panel/refresh-status — the watchman asks whether the
  // owner tapped refresh in the panel (Bearer-authenticated above).
  if (req.method === "GET" && url.pathname === "/panel/refresh-status") {
    const st = panelRefreshStatus(panelState);
    sendJson(res, 200, {
      ok: true, panel: true, version: RELAY_VERSION,
      pending: st.pending, refresh_seq: st.seq,
      requested_at: st.requestedAt
        ? new Date(st.requestedAt).toISOString() : null,
      snapshot_at: st.snapshotAt
        ? new Date(st.snapshotAt).toISOString() : null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/panel/snapshot") {
    const verdict = applyPanelPush(panelState, body);
    if (!verdict.ok) {
      sendJson(res, 400, { error: verdict.error });
      return;
    }
    log("panel snapshot pushed");
    sendJson(res, 200, { ok: true, panel: true, version: RELAY_VERSION });
    return;
  }

  // POST /sessions — create a session (and a Chrome target).
  // Body: { url? } for a local-Chrome session, or
  // { url?, cdp_url } to drive a REMOTE Chrome (a Notte cloud
  // browser) over its browser-level CDP WebSocket instead of local
  // Chrome. cdp_url must be wss:// to a public host (validated in
  // createRemoteSession); a non-string cdp_url is a 400.
  if (req.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
    try {
      let cdpUrl;
      if (body && body.cdp_url !== undefined && body.cdp_url !== null) {
        if (typeof body.cdp_url !== "string") {
          sendJson(res, 400, { error: "cdp_url must be a string" });
          return;
        }
        cdpUrl = body.cdp_url;
      }
      const session = await createSession(
        body && typeof body.url === "string" ? body.url : undefined,
        { cdpUrl });
      sendJson(res, 200, {
        session_id: session.id,
        token: session.token,
        app_url: `${appBaseUrl(req)}/app/?s=${session.id}&t=${session.token}`,
        control: session.control,
        remote: !!session.remote,
        viewport_width: tabViewport(activeTab(session)).width,
        viewport_height: tabViewport(activeTab(session)).height,
      });
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message || "create_failed" });
    }
    return;
  }

  // /sessions/<id>...
  if (parts.length >= 2 && parts[0] === "sessions") {
    const session = sessions.get(parts[1]);
    if (!session) {
      sendJson(res, 404, { error: "session_not_found" });
      return;
    }
    session.lastSeen = Date.now();
    const action = parts[2] || "";

    if (req.method === "GET" && !action) {
      await refreshActive(session);
      const tab = activeTab(session);
      sendJson(res, 200, {
        session_id: session.id, url: session.url, title: session.title,
        bot_check: !!session.botCheck,
        control: session.control, remote: !!session.remote,
        tabs: tabList(session),
        active_tab_id: session.activeTabId,
        can_go_back: !!(tab && tab.canGoBack),
        can_go_forward: !!(tab && tab.canGoForward),
        viewport_width: tabViewport(tab).width,
        viewport_height: tabViewport(tab).height,
        created_at: new Date(session.createdAt).toISOString(),
      });
      return;
    }

    if (req.method === "POST" && action === "refresh-token") {
      session.token = newToken();
      session.tokenIssuedAt = Date.now();
      // A rotation retires the old token now, not when its socket
      // happens to drop: close every open viewer of this session.
      // The WebApp treats 4401 as terminal ("reopen from the bot")
      // and never reconnects on it, so the old page shows the
      // reopen hint instead of retrying the dead token forever —
      // and the bot's fresh button carries the new token.
      for (const viewer of [...session.viewers]) {
        try { viewer.close(4401, "token rotated"); } catch { /* ignore */ }
      }
      log(`token refreshed ${session.id}`);
      sendJson(res, 200, {
        session_id: session.id, token: session.token,
        app_url: `${appBaseUrl(req)}/app/?s=${session.id}&t=${session.token}`,
      });
      return;
    }

    if (req.method === "POST" && action === "control") {
      const control = body && body.control;
      if (control !== "muse" && control !== "user") {
        sendJson(res, 400, { error: "control must be muse or user" });
        return;
      }
      session.control = control;
      broadcastState(session);
      log(`control -> ${control} ${session.id}`);
      sendJson(res, 200, { session_id: session.id, control });
      return;
    }

    if (req.method === "POST" && action === "close") {
      await closeSession(session);
      sendJson(res, 200, { ok: true });
      return;
    }

    // Muse-only driving actions: refused while the user holds control.
    if (session.control === "user") {
      sendJson(res, 409, { error: "control_held_by_user", control: "user" });
      return;
    }

    // A Muse driving action is activity too: mark the session active
    // and resume a stream paused for idleness, so the owner watches
    // the result live instead of a frozen frame (row 11). Before this,
    // only viewer input and navigation resumed the stream, so the view
    // froze 3 seconds into any Muse-driven sequence.
    await noteViewerInput(session);

    try {
      // All driving actions go to the active tab.
      const tab = activeTab(session);
      if (!tab) {
        sendJson(res, 404, { error: "no_tab" });
        return;
      }
      if (req.method === "POST" && action === "navigate") {
        const target = body && body.url;
        if (typeof target !== "string" || !target) {
          sendJson(res, 400, { error: "navigate needs a url" });
          return;
        }
        try {
          await assertSafeNavigationUrl(target, SSRF_OPTS);
        } catch {
          sendJson(res, 403, { error: "blocked address" });
          return;
        }
        await tab.cdp.send("Page.navigate", { url: target });
        await sleep(800);
        if (!(await guardFinalUrl(tab))) {
          syncSessionFromTab(session);
          sendJson(res, 403, { error: "blocked address" });
          return;
        }
        syncSessionFromTab(session);
        sendJson(res, 200, { session_id: session.id, url: session.url, title: session.title });
        return;
      }
      if (req.method === "POST"
          && (action === "back" || action === "forward" || action === "reload")) {
        let moved = false;
        if (action === "back") moved = await goHistory(tab, -1);
        else if (action === "forward") moved = await goHistory(tab, +1);
        else await tab.cdp.send("Page.reload", { ignoreCache: false });
        await sleep(400);
        await refreshActive(session);
        // A restored page may be fully static (bfcache) and emit no
        // screencast frames — one screenshot so the display updates.
        if (moved) sendFirstFrame(tab, session.viewers);
        sendJson(res, 200, {
          session_id: session.id, url: session.url, title: session.title,
          can_go_back: !!tab.canGoBack, can_go_forward: !!tab.canGoForward,
        });
        return;
      }
      if (req.method === "POST" && action === "click") {
        const x = body && body.x, y = body && body.y;
        const vp = tabViewport(tab);
        if (!Number.isFinite(x) || !Number.isFinite(y)
            || x < 0 || x > vp.width || y < 0 || y > vp.height) {
          sendJson(res, 400, { error: `click needs x in 0..${vp.width} and y in 0..${vp.height}` });
          return;
        }
        const button = (body && body.button) || "left";
        if (button !== "left" && button !== "middle" && button !== "right") {
          sendJson(res, 400, { error: "click button must be left, middle or right" });
          return;
        }
        await tab.cdp.send("Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button, clickCount: 1 });
        await tab.cdp.send("Input.dispatchMouseEvent",
          { type: "mouseReleased", x, y, button, clickCount: 1 });
        await sleep(400);
        await refreshActive(session);
        sendJson(res, 200, { session_id: session.id, url: session.url, title: session.title });
        return;
      }
      if (req.method === "POST" && action === "type") {
        const text = body && body.text;
        if (typeof text !== "string" || !text || text.length > 10000) {
          sendJson(res, 400, { error: "type needs text of at most 10000 chars" });
          return;
        }
        await tab.cdp.send("Input.insertText", { text });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "key") {
        const key = body && body.key;
        if (typeof key !== "string" || !key || key.length > 30) {
          sendJson(res, 400, { error: "key needs a key name of at most 30 chars" });
          return;
        }
        const code = (body && body.code) || key;
        if (typeof code !== "string" || !code || code.length > 40) {
          sendJson(res, 400, { error: "key code must be at most 40 chars" });
          return;
        }
        const vk = KEY_CODES[key];
        const params = { type: "keyDown", key, code };
        if (vk) {
          params.windowsVirtualKeyCode = vk;
          params.nativeVirtualKeyCode = vk;
        }
        if (key.length === 1) params.text = key;
        await tab.cdp.send("Input.dispatchKeyEvent", params);
        await tab.cdp.send("Input.dispatchKeyEvent",
          { ...params, type: "keyUp" });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "scroll") {
        const deltaY = (body && body.deltaY) || 0;
        const deltaX = (body && body.deltaX) || 0;
        const vp = tabViewport(tab);
        const x = (body && body.x) || vp.width / 2;
        const y = (body && body.y) || vp.height / 2;
        if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)
            || Math.abs(deltaY) > 10000 || Math.abs(deltaX) > 10000
            || !Number.isFinite(x) || !Number.isFinite(y)
            || x < 0 || x > vp.width || y < 0 || y > vp.height) {
          sendJson(res, 400, { error: "scroll needs finite deltas and x/y in the viewport" });
          return;
        }
        await tab.cdp.send("Input.dispatchMouseEvent",
          { type: "mouseWheel", x, y, deltaX, deltaY });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "screenshot") {
        // Same quality as the settled screencast frame.
        const shot = await tab.cdp.send("Page.captureScreenshot",
          { format: "jpeg", quality: SCREENCAST_QUALITY });
        sendJson(res, 200, { session_id: session.id, data: shot.data || "" });
        return;
      }
      // Tabs: open, activate, close. These respect the same control
      // lock as the other driving actions (they run after it).
      if (req.method === "POST" && action === "tabs" && parts.length === 3) {
        try {
          await newTab(session);
        } catch (err) {
          sendJson(res, err.status || 500, { error: err.message || "tab_failed" });
          return;
        }
        sendJson(res, 200, {
          session_id: session.id, tabs: tabList(session),
          active_tab_id: session.activeTabId,
        });
        return;
      }
      if (req.method === "POST" && action === "tabs" && parts.length === 5) {
        const tabId = parts[3];
        try {
          if (parts[4] === "activate") await activateTab(session, tabId);
          else if (parts[4] === "close") await closeTab(session, tabId);
          else { sendJson(res, 404, { error: "not_found" }); return; }
        } catch (err) {
          sendJson(res, err.status || 500, { error: err.message || "tab_failed" });
          return;
        }
        sendJson(res, 200, {
          session_id: session.id, tabs: tabList(session),
          active_tab_id: session.activeTabId,
        });
        return;
      }
    } catch (err) {
      sendJson(res, 500, { error: err.message || "cdp_failed" });
      return;
    }
  }

  sendJson(res, 404, { error: "not_found" });
}

function createHttpServer() {
  if (TLS_CERT && TLS_KEY) {
    const opts = {
      cert: fs.readFileSync(TLS_CERT),
      key: fs.readFileSync(TLS_KEY),
      minVersion: "TLSv1.2",
      ciphers: TLS_CIPHERS,
      honorCipherOrder: true,
    };
    return https.createServer(opts, (req, res) => {
      setSecurityHeaders(req, res);
      if (req.url.startsWith("/app")) serveStatic(req, res);
      else if (isPanelStatic(req)) servePanelStatic(req, res);
      else handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
    });
  }
  return http.createServer((req, res) => {
    setSecurityHeaders(req, res);
    if (req.url.startsWith("/app")) serveStatic(req, res);
    else if (isPanelStatic(req)) servePanelStatic(req, res);
    else handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
  });
}

const server = createHttpServer();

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
        try { client.close(4401, "token expired"); } catch { /* ignore */ }
        continue;
      }
    }
    if (client.isAlive === false) {
      try { client.terminate(); } catch { /* ignore */ }
      continue;
    }
    client.isAlive = false;
    try { client.ping(); } catch { /* ignore */ }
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
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (isLoopbackAddr(u.hostname)) return true;
  if (RELAY_PUBLIC_URL) {
    try { if (u.origin === new URL(RELAY_PUBLIC_URL).origin) return true; } catch { /* ignore */ }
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
    try { msg = JSON.parse(raw.toString()); } catch { return; }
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
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(stateMessage(session)));
          try {
            const tab = activeTab(session);
            if (tab) {
              void sendFirstFrame(tab, [ws]);
              await startScreencast(tab);
              watchScreencast(session, tab);
            }
            await refreshActive(session);
            broadcastState(session);
          } catch (err) {
            log(`screencast start failed ${sid}: ${err.message || err}`);
          }
        } else {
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
        }).catch(() => {});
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
        if (!Number.isFinite(n)) return 0;
        return Math.max(0, Math.min(max, Math.round(n / pageScale)));
      };
      const cssOptCoord = (v, dflt, max) => {
        const n = Number(v);
        return Number.isFinite(n)
          ? Math.max(0, Math.min(max, Math.round(n / pageScale))) : dflt;
      };
      // All driving input goes to the active tab.
      const tab = activeTab(session);
      if (!tab) return;
      const vp = tabViewport(tab); // row 80: measured, not assumed
      if (msg.type === "mouse") {
        const { kind, button } = msg;
        if (kind !== "mousePressed" && kind !== "mouseReleased"
            && kind !== "mouseMoved") return;
        const b = button || "left";
        if (b !== "left" && b !== "middle" && b !== "right" && b !== "none") return;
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
          tab.cdp.send("Input.dispatchMouseEvent", mouseParams).catch(() => {});
        } else {
          await tab.cdp.send("Input.dispatchMouseEvent", mouseParams);
          if (kind === "mouseReleased") {
            void maybeShowKeyboard(session, { immediate: true });
            setTimeout(() => { maybeShowKeyboard(session); }, 150)
              .unref();
          }
        }
      } else if (msg.type === "touch") {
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
            && kind !== "touchEnd" && kind !== "touchCancel") return;
        const points = Array.isArray(msg.points) ? msg.points : null;
        let touchPoints = [];
        if (kind === "touchStart" || kind === "touchMove") {
          if (!points || points.length === 0 || points.length > 5) return;
          for (const p of points) {
            if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)
                || !Number.isInteger(p.id)) return;
            touchPoints.push({
              x: cssCoord(p.x, vp.width),
              y: cssCoord(p.y, vp.height),
              id: p.id,
            });
          }
        } else {
          if (points && points.length > 5) return;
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
              startDistance: Math.hypot(
                touchPoints[1].x - touchPoints[0].x,
                touchPoints[1].y - touchPoints[0].y),
            };
          }
          // else: the release's touchStart re-starts the SAME pinch
          // — it keeps its original baseline.
        } else if (kind === "touchStart" && touchPoints.length === 1) {
          // A lone finger is a new gesture (or the re-start after a
          // pinch release): any pinch record left over from an
          // earlier gesture — e.g. a pinch that barely moved and
          // never sent a ratio — is stale and must not be reused
          // by the next pinch.
          session.pinch = null;
        } else if (kind === "touchEnd") {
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
        } else if (kind === "touchCancel") {
          session.pinch = null;
        }
        if (kind === "touchMove") {
          // Same pipelining as mouseMoved above: a fast move stream
          // must not queue behind a slow CDP round trip. Lifecycle
          // events (start/end/cancel) stay awaited, so the touch
          // state Chrome sees can never overtake them.
          tab.cdp.send("Input.dispatchTouchEvent", {
            type: kind, touchPoints,
          }).catch(() => {});
        } else {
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
            void noteViewerInput(session, { motion: true, flushAck: true }).catch(() => {});
            void correctPinchScale(session, tab,
              pinchToCorrect.pinch, pinchToCorrect.ratio,
              pinchToCorrect.userSeq)
              .then(() => {
                // The corrected page may be fully static (no
                // repaint, no screencast frames): send one fresh
                // frame so the view does not sit frozen on the
                // pre-correction frame.
                if (!session.closed) sendFirstFrame(tab, session.viewers);
                // The scale changed: broadcast state so the zoom
                // slider moves to the new scale (two-way sync).
                if (!session.closed) broadcastState(session);
              })
              .catch(() => { /* correction is best-effort */ });
          }
        }
      } else if (msg.type === "pinchZoom") {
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
        if (!session.pinch || !Number.isFinite(ratio) || ratio <= 0) return;
        const baseline = await Promise.race([
          session.pinch.baseline,
          sleep(500).then(() => null),
        ]);
        const from = (baseline !== null && baseline !== undefined
          && Number.isFinite(baseline) && baseline > 0)
          ? baseline : session.pinch.fallback;
        if (!Number.isFinite(from) || from <= 0) return;
        const target = Math.max(1, from * ratio);
        const mx = Number(msg.midX);
        const my = Number(msg.midY);
        const ax = Number.isFinite(mx) ? mx : vp.width / 2;
        const ay = Number.isFinite(my) ? my : vp.height / 2;
        session.pinch.midX = ax;
        session.pinch.midY = ay;
        void gestureZoom(session, tab, target, ax, ay);
      } else if (msg.type === "zoom") {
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
        if (!Number.isFinite(v)) return;
        const clampedV = Math.max(0, Math.min(100, v));
        const scale = Math.pow(3, clampedV / 100);
        void gestureZoom(session, tab, scale, vp.width / 2, vp.height / 2);
      } else if (msg.type === "wheel") {
        const deltaX = Number(msg.deltaX) || 0;
        const deltaY = Number(msg.deltaY) || 0;
        if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)
            || Math.abs(deltaX) > 10000 || Math.abs(deltaY) > 10000) return;
        await tab.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: cssOptCoord(msg.x, Math.round(vp.width / 2 / pageScale), vp.width),
          y: cssOptCoord(msg.y, Math.round(vp.height / 2 / pageScale), vp.height),
          deltaX, deltaY,
        });
      } else if (msg.type === "key") {
        const key = String(msg.key || "");
        if (!key || key.length > 30) return;
        const code = String(msg.code || key);
        if (!code || code.length > 40) return;
        const vk = KEY_CODES[key];
        const params = { type: "keyDown", key, code };
        if (vk) {
          params.windowsVirtualKeyCode = vk;
          params.nativeVirtualKeyCode = vk;
        }
        if (key.length === 1) params.text = key;
        await enqueueKeyboard(session, async () => {
          await tab.cdp.send("Input.dispatchKeyEvent", params);
          await tab.cdp.send("Input.dispatchKeyEvent",
            { ...params, type: "keyUp" });
        });
      } else if (msg.type === "text") {
        const text = String(msg.text || "");
        if (text && text.length <= 10000) {
          await enqueueKeyboard(session, () =>
            tab.cdp.send("Input.insertText", { text }));
        }
      } else if (msg.type === "edit") {
        // Row 75: atomic range edit from the seeded mirror,
        // serialised with every other keyboard message (row 77).
        await enqueueKeyboard(session, () =>
          applyKeyboardEdit(session, tab, msg));
      } else if (msg.type === "composition") {
        // Row 77: legacy composition messages, applied as
        // plain edits (no page IME composition, no highlight).
        await enqueueKeyboard(session, () =>
          applyComposition(session, tab, msg));
      } else if (msg.type === "action") {
        // Back / forward move through the tab's real history:
        // Page.goBack / Page.goForward were removed from Chrome 158,
        // so they only answer "'Page.goBack' wasn't found". Reload
        // repaints on its own. Best-effort: a failure is logged.
        const act = msg.action;
        if (act !== "back" && act !== "forward" && act !== "reload") return;
        try {
          let moved = false;
          if (act === "back") moved = await goHistory(tab, -1);
          else if (act === "forward") moved = await goHistory(tab, +1);
          else await tab.cdp.send("Page.reload", { ignoreCache: false });
          await sleep(400);
          // Row 67: the refresh is best-effort on its own, so it
          // cannot skip the state broadcast below.
          try { await refreshActive(session); } catch { /* best-effort */ }
          // A restored page may be fully static (bfcache) and emit no
          // screencast frames — one screenshot so the display updates.
          if (moved) sendFirstFrame(tab, session.viewers);
          // Row 67: re-read the restored page's actual scale before
          // broadcasting — a bfcache restore keeps the old zoom, and
          // broadcasting the navigation reset (1) would leave the
          // slider at 0 while the page is still zoomed (f13).
          await resyncScale(session, tab);
        } catch (err) {
          log(`nav action ${act} failed ${session.id}: ${err.message || err}`);
        }
      } else if (msg.type === "navigate") {
        // Address bar: the text is a URL or search words; the relay
        // resolves it (see resolveAddress) and guards it like any
        // other navigation. Best-effort, failures are logged.
        const target = resolveAddress(msg.url);
        if (!target) return;
        try {
          await assertSafeNavigationUrl(target, SSRF_OPTS);
        } catch {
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
        } catch (err) {
          log(`address bar navigate failed ${session.id}: ${err.message || err}`);
        }
      } else if (msg.type === "tab-new") {
        try {
          await newTab(session);
        } catch (err) {
          log(`tab-new failed ${session.id}: ${err.message || err}`);
        }
      } else if (msg.type === "tab-activate") {
        const tabId = msg.tabId;
        if (typeof tabId !== "string" || !tabId) return;
        try {
          await activateTab(session, tabId);
        } catch (err) {
          log(`tab-activate failed ${session.id}: ${err.message || err}`);
        }
      } else if (msg.type === "tab-close") {
        const tabId = msg.tabId;
        if (typeof tabId !== "string" || !tabId) return;
        try {
          await closeTab(session, tabId);
        } catch (err) {
          log(`tab-close failed ${session.id}: ${err.message || err}`);
        }
      }
    } catch { /* a failed input must not kill the socket */ }
  });

  ws.on("close", async () => {
    clearTimeout(ws.initTimer);
    session.viewers.delete(ws);
    log(`viewer disconnected ${sid}`);
    if (session.viewers.size === 0) {
      try { await stopScreencast(activeTab(session)); } catch { /* ignore */ }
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
      try { ws.close(4401, "initData timeout"); } catch { /* already closed */ }
    }, 10000);
    ws.send(JSON.stringify({ type: "need-init" }));
  } else {
    session.viewers.add(ws);
    log(`viewer connected ${sid}`);
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(stateMessage(session)));
    try {
      const tab = activeTab(session);
      if (tab) {
        void sendFirstFrame(tab, [ws]);
        await startScreencast(tab);
        watchScreencast(session, tab);
      }
      await refreshActive(session);
      broadcastState(session);
    } catch (err) {
      log(`screencast start failed ${sid}: ${err.message || err}`);
    }
  }
});

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function isLoopbackAddr(addr) {
  const a = String(addr || "").replace(/^::ffff:/, "").toLowerCase();
  return LOOPBACK_HOSTS.has(a);
}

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
  if (shuttingDown) return;
  shuttingDown = true;
  log(`relay shutting down (${signal})`);
  try { server.close(); } catch { /* ignore */ }
  const closing = [...sessions.values()].map((s) =>
    closeSession(s).catch(() => {}));
  await Promise.race([Promise.all(closing), sleep(2000)]);
  if (chromeProc) { try { chromeProc.kill("SIGTERM"); } catch { /* ignore */ } }
  if (xvfbProc) { try { xvfbProc.kill("SIGTERM"); } catch { /* ignore */ } }
  process.exit(0);
}
process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });
