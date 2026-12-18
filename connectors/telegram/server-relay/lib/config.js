// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): environment, constants, auth limiter, version.
// TypeScript source (stage 13); lib/config.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthLimiter } from "./auth.js";
// This module lives in lib/; __dirname stays the relay root
// (server-relay/) so every path built from it is unchanged.
export const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Release version. Single source of truth: ../VERSION, read at
// runtime when present. The literal is only the fallback for a lone
// copied relay dir; a consistency test asserts the VERSION file and
// every language's fallback match. "-dev" = newer than the last
// published release.
export let RELAY_VERSION = "3.9.55";
try {
    const _v = fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim();
    if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(_v))
        RELAY_VERSION = _v;
}
catch { /* fallback literal above */ }
export const RELAY_HOST = process.env.RELAY_HOST || "127.0.0.1";
export const RELAY_PORT = Number(process.env.RELAY_PORT || 3000);
export const RELAY_SECRET = process.env.RELAY_SECRET || "";
export const RELAY_PUBLIC_URL = (process.env.RELAY_PUBLIC_URL || "").replace(/\/$/, "");
export const CHROME_BIN = process.env.CHROME_BIN || "google-chrome";
export const CHROME_PORT = Number(process.env.CHROME_PORT || 9222);
export const CHROME_PROFILE = process.env.CHROME_PROFILE
    || path.join(__dirname, "chrome-profile");
export const CHROME_EXTERNAL = process.env.CHROME_EXTERNAL === "1";
export const CHROME_EXTERNAL_WAIT_MS = Math.max(0, Number(process.env.CHROME_EXTERNAL_WAIT_MS || 15000) || 0);
// Row 72: headed by default (see the env docs at the top). Headless
// Chrome is what Google sign-in refuses; a headed Chrome under Xvfb
// presents like a normal desktop browser. The fallback to headless
// when no display can be started keeps a server without the xvfb
// package working exactly as before.
export const CHROME_HEADED = process.env.CHROME_HEADED !== "0";
// Row 78: performance over the WebGL experiment. Live WebGL stayed
// unavailable even with --use-angle=gl + Mesa llvmpipe, while the
// owner reported the headed/Mesa stack heavy and laggy. Default is
// therefore stock headed Chrome: no ANGLE flag and no Mesa env pin.
// CHROME_ANGLE=gl/gl-egl/vulkan remains an explicit one-variable
// WebGL A/B (and only then are the Mesa pins injected below).
// Allowlisted so a typo cannot inject arbitrary flags.
const CHROME_ANGLE_RAW = (process.env.CHROME_ANGLE || "default").trim().toLowerCase();
export const CHROME_ANGLE = ["gl", "gl-egl", "vulkan", "default"].includes(CHROME_ANGLE_RAW)
    ? CHROME_ANGLE_RAW : "default";
// Row 76: opt-in Fetch-interception timing. Logs hostname,
// duration and outcome ONLY — never path/query/headers/cookies —
// so a slow page can be attributed to the SSRF check vs Chrome
// itself without leaking what was browsed.
export const RELAY_FETCH_DEBUG = process.env.RELAY_FETCH_DEBUG === "1";
export const CHROME_XVFB_BIN = process.env.CHROME_XVFB_BIN || "Xvfb";
export const CHROME_DISPLAY = process.env.CHROME_DISPLAY || ":99";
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
export const CHROME_TIMEZONE = CHROME_TIMEZONE_RAW.toLowerCase() === "off"
    ? ""
    : (CHROME_TIMEZONE_RAW || (process.env.TZ || "").trim()
        || "America/New_York");
export const TLS_CERT = process.env.RELAY_TLS_CERT || "";
export const TLS_KEY = process.env.RELAY_TLS_KEY || "";
export const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 24 * 60 * 60 * 1000);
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
        || process.env[name] === "")
        return fallback;
    return Math.max(min, Math.min(max, Math.round(v)));
}
export const SCREENCAST_QUALITY = envIntClamped("SCREENCAST_QUALITY", 60, 1, 95);
// Row 80: ONE viewport for both browsers — the own-server Chrome
// and a remote (Notte) Chrome both browse at 1280x900, so the frame
// aspect, the displayed size and the touch mapping are identical.
// A tab whose real viewport still differs (override refused) keeps
// its MEASURED size on tab.viewportWidth/Height and every input
// path maps through that instead of assuming 1280x900.
export const VIEWPORT_WIDTH = 1280;
export const VIEWPORT_HEIGHT = 900;
export function tabViewport(tab) {
    const w = tab && tab.viewportWidth;
    const h = tab && tab.viewportHeight;
    return {
        width: Number.isFinite(w) && w > 0 ? w : VIEWPORT_WIDTH,
        height: Number.isFinite(h) && h > 0 ? h : VIEWPORT_HEIGHT,
    };
}
export const SCREENCAST_MAX_WIDTH = envIntClamped("SCREENCAST_MAX_WIDTH", 896, 320, 1280);
export const SCREENCAST_MAX_HEIGHT = envIntClamped("SCREENCAST_MAX_HEIGHT", 630, 180, 900);
export const SCREENCAST_MAX_FPS = envIntClamped("SCREENCAST_MAX_FPS", 18, 0, 60);
export const SCREENCAST_IDLE_FPS = envIntClamped("SCREENCAST_IDLE_FPS", 8, 0, 60);
// Row 77 adaptive resolution, row 78 sizes: light frames only
// while the page is moving; base size returns after the settle
// timer and a full-viewport settled screenshot follows.
export const SCREENCAST_MOTION_WIDTH = envIntClamped("SCREENCAST_MOTION_WIDTH", 640, 320, 1280);
export const SCREENCAST_MOTION_HEIGHT = envIntClamped("SCREENCAST_MOTION_HEIGHT", 450, 180, 900);
export const SCREENCAST_MOTION_QUALITY = envIntClamped("SCREENCAST_MOTION_QUALITY", 50, 1, 95);
export const SCREENCAST_ADAPTIVE = process.env.SCREENCAST_ADAPTIVE !== "0";
export const SCREENCAST_MOTION_SETTLE_MS = envIntClamped("SCREENCAST_MOTION_SETTLE_MS", 600, 200, 5000);
// A viewer that connects while the screencast is on but receives no
// frame within this long is looking at a stuck stream (Chrome stopped
// painting or the CDP session died): the screencast is restarted once.
export const SCREENCAST_STALL_MS = Number(process.env.SCREENCAST_STALL_MS || 5000);
// Bytes a viewer may have queued before the relay drops a frame for
// it instead of queueing a stale one behind it (see the screencast
// handler). Row 78: 128KB is roughly 3-4 light motion frames
// (base64) instead of a deep stale queue; dropping sooner keeps
// the page following the finger on a slow connection.
export const FRAME_BACKLOG_BYTES = Number(process.env.FRAME_BACKLOG_BYTES || 131072);
// Adaptive frame rate: when a viewer cannot drain the stream, the
// relay used to only drop whole frames for it — bursts of nothing,
// then a burst of stale frames. Instead, after enough drops in a
// short window the screencast itself is halved (everyNthFrame 2), so
// Chrome generates fewer frames and the frames that do arrive stay
// evenly spaced; once the viewer drains cleanly for a while it steps
// back to full rate. The step up is fast, the step down is slow, so
// it cannot flap. The frame size/quality above are untouched —
// only the generation rate halves under backlog pressure.
export const ADAPT_DROP_THRESHOLD = 8;
export const ADAPT_DROP_WINDOW_MS = 1000;
export const ADAPT_CLEAN_MS = 3000;
export const ADAPT_MIN_CHANGE_MS = 1000;
export const ADAPT_HIGH_SKIP = 2;
// How long the viewer may do nothing before the frame stream pauses:
// a live page (video, spinner, test progress) repaints continuously,
// and every frame is a download to the phone — measured live
// 2026-12-08 at ~300 KB/s, 8.7 fps, on an idle page. The page itself
// keeps running; any touch, key, scroll or navigation resumes the
// stream at once, so reading costs ~0 and interacting stays live.
export const SCREENCAST_IDLE_MS = Number(process.env.SCREENCAST_IDLE_MS || 3000);
// A session token is short-lived: it is checked at every (re)connect and
// a fresh one is issued on refresh-token. Two hours comfortably covers a
// live browsing session; an expired token means reopening from the bot.
export const TOKEN_TTL_MS = Number(process.env.TOKEN_TTL_MS || 2 * 60 * 60 * 1000);
// Remote (Notte) keepalive interval, see startRemoteKeepalive.
export const NOTTE_KEEPALIVE_MS = Number(process.env.NOTTE_KEEPALIVE_MS || 60000);
// Row 54: how long POST /sessions waits, at most, for a remote tab
// to be ready to show a page (see waitForRemoteTabReady).
export const REMOTE_READY_MS = Number(process.env.REMOTE_READY_MS || 10000);
export const REMOTE_READY_POLL_MS = Number(process.env.REMOTE_READY_POLL_MS || 150);
// One readiness probe may not hang the wait: a Chrome that accepts
// the socket but never answers would otherwise eat the whole budget
// in a single 15s CDP call.
export const REMOTE_READY_CALL_MS = 2000;
const AUTH_MAX_FAILURES = Number(process.env.AUTH_MAX_FAILURES || 5);
const AUTH_WINDOW_MS = Number(process.env.AUTH_WINDOW_MS || 5 * 60 * 1000);
export const AUTH_LOCK_MS = Number(process.env.AUTH_LOCK_MS || 15 * 60 * 1000);
export const authLimiter = createAuthLimiter({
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
export const INITDATA_SECRET = (process.env.TELEGRAM_INITDATA_SECRET_HEX || "").trim();
export const INITDATA_OWNER_ID = (process.env.TELEGRAM_OWNER_ID || "").trim();
export const INITDATA_REQUIRED = INITDATA_SECRET.length > 0;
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
// TLS hardening (direct-TLS fallback): TLS 1.2 minimum, TLS 1.3
// preferred (Node negotiates the highest both sides support). Cipher
// list is Mozilla's intermediate profile: only AEAD ciphers with
// forward secrecy. Node's default minimum is already TLS 1.2; the
// explicit setting makes the floor a deliberate choice, not an
// accident of the runtime version.
export const TLS_CIPHERS = [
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
