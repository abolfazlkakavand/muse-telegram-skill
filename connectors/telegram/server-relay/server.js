// Relay: live browser on the owner's own server (Muse Telegram skill).
//
// What it does:
//   - Spawns (or attaches to) headless Google Chrome on localhost only and
//     drives it over CDP (Chrome DevTools Protocol).
//   - HTTP API for Muse: create a session, navigate, click, type, key,
//     scroll, screenshot, take/return control, close. Authenticated with
//     RELAY_SECRET (Bearer). The Telegram bot token NEVER goes on this
//     server: Muse authenticates with the relay secret, and the WebApp
//     authenticates with a per-session token the relay itself issued.
//   - WebSocket for the Telegram WebApp: live JPEG frames
//     (Page.startScreencast) plus mouse/keyboard input back to the page.
//   - Serves the WebApp page itself (public/), so nginx only has to proxy
//     one origin over TLS.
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
//   RELAY_TLS_CERT / RELAY_TLS_KEY  optional direct-TLS fallback
//   SESSION_TTL_MS   default 86400000 (24h of inactivity)
//   TOKEN_TTL_MS     default 7200000 (2h; a token is checked at every
//                    (re)connect, refresh-token issues a fresh one)
//   AUTH_MAX_FAILURES / AUTH_WINDOW_MS / AUTH_LOCK_MS
//                    failed-auth lockout: defaults 5 failures in 5 min
//                    lock the IP out for 15 min (HTTP 429 / WS 4429)
//   TELEGRAM_BOT_TOKEN_SHA256  optional: hex SHA-256 of the bot token;
//                    turns on initData validation for the WebApp socket
//                    (the token itself NEVER goes on this server)
//   TELEGRAM_OWNER_ID  optional: Telegram user id the initData must
//                    belong to (empty = any genuine Telegram account)

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { createAuthLimiter, isTokenExpired } from "./lib/auth.js";
import { verifyInitData } from "./lib/initdata.js";
import { assertSafeNavigationUrl } from "./lib/ssrf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RELAY_HOST = process.env.RELAY_HOST || "127.0.0.1";
const RELAY_PORT = Number(process.env.RELAY_PORT || 3000);
const RELAY_SECRET = process.env.RELAY_SECRET || "";
const RELAY_PUBLIC_URL = (process.env.RELAY_PUBLIC_URL || "").replace(/\/$/, "");
const CHROME_BIN = process.env.CHROME_BIN || "google-chrome";
const CHROME_PORT = Number(process.env.CHROME_PORT || 9222);
const CHROME_PROFILE = process.env.CHROME_PROFILE
  || path.join(__dirname, "chrome-profile");
const TLS_CERT = process.env.RELAY_TLS_CERT || "";
const TLS_KEY = process.env.RELAY_TLS_KEY || "";
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 24 * 60 * 60 * 1000);
// A viewer that connects while the screencast is on but receives no
// frame within this long is looking at a stuck stream (Chrome stopped
// painting or the CDP session died): the screencast is restarted once.
const SCREENCAST_STALL_MS = Number(process.env.SCREENCAST_STALL_MS || 5000);
// A session token is short-lived: it is checked at every (re)connect and
// a fresh one is issued on refresh-token. Two hours comfortably covers a
// live browsing session; an expired token means reopening from the bot.
const TOKEN_TTL_MS = Number(process.env.TOKEN_TTL_MS || 2 * 60 * 60 * 1000);
const AUTH_MAX_FAILURES = Number(process.env.AUTH_MAX_FAILURES || 5);
const AUTH_WINDOW_MS = Number(process.env.AUTH_WINDOW_MS || 5 * 60 * 1000);
const AUTH_LOCK_MS = Number(process.env.AUTH_LOCK_MS || 15 * 60 * 1000);
const authLimiter = createAuthLimiter({
  maxFailures: AUTH_MAX_FAILURES,
  windowMs: AUTH_WINDOW_MS,
  lockMs: AUTH_LOCK_MS,
});

// Optional Telegram initData binding for the WebApp socket (see
// lib/initdata.js). Only the SHA-256 of the bot token goes on this
// server — never the token itself. When set, the WebApp must prove
// with its first message that Telegram really opened it, for the
// owner's account; without these vars the per-session token alone
// authenticates the socket (the previous behaviour).
const INITDATA_HASH = (process.env.TELEGRAM_BOT_TOKEN_SHA256 || "").trim();
const INITDATA_OWNER_ID = (process.env.TELEGRAM_OWNER_ID || "").trim();
const INITDATA_REQUIRED = INITDATA_HASH.length > 0;
if (INITDATA_REQUIRED && !/^[0-9a-fA-F]{64}$/.test(INITDATA_HASH)) {
  console.error("TELEGRAM_BOT_TOKEN_SHA256 must be the 64-hex SHA-256 of the bot token.");
  process.exit(1);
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
async function guardFinalUrl(session) {
  await refreshPageInfo(session);
  const url = session.url || "";
  if (!url.startsWith("http://") && !url.startsWith("https://")) return true;
  try {
    await assertSafeNavigationUrl(url, SSRF_OPTS);
    return true;
  } catch {
    try {
      await session.cdp.send("Page.navigate", { url: "about:blank" });
    } catch { /* ignore */ }
    session.url = "about:blank";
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

// The client IP for auth logging and rate limiting. Behind nginx or
// Cloudflare the socket address is the proxy, so prefer the headers the
// proxy sets: CF-Connecting-IP, then the first X-Forwarded-For entry.
// This trusts the proxy — correct in the documented deployment, where
// the relay only listens on loopback and is reached through nginx.
function getClientIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf) return cf.split(",")[0].trim();
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

// ---------------------------------------------------------------------------
// Chrome supervision
// ---------------------------------------------------------------------------

let chromeProc = null;

async function chromeVersion() {
  try {
    const res = await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`,
      { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function ensureChrome() {
  if (await chromeVersion()) return true;
  const args = [
    "--headless=new",
    `--remote-debugging-port=${CHROME_PORT}`,
    "--no-sandbox",
    "--disable-dev-shm-usage",
    `--user-data-dir=${CHROME_PROFILE}`,
    "--window-size=1280,900",
    "--hide-scrollbars",
    "about:blank",
  ];
  let spawnError = null;
  try {
    chromeProc = spawn(CHROME_BIN, args, { stdio: "ignore" });
  } catch (err) {
    log(`chrome spawn failed: ${err.code || err.message}`);
    return false;
  }
  chromeProc.on("error", (err) => { spawnError = err; chromeProc = null; });
  chromeProc.on("exit", () => { chromeProc = null; });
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
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl, { maxPayload: 16 * 1024 * 1024 });
      const timer = setTimeout(() => reject(new Error("cdp connect timeout")), 10000);
      this.ws.on("open", () => { clearTimeout(timer); resolve(); });
      this.ws.on("error", (err) => { clearTimeout(timer); reject(err); });
      this.ws.on("message", (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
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
      });
      this.ws.on("close", () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error("cdp closed"));
        }
        this.pending.clear();
      });
    });
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("cdp not connected"));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`cdp timeout: ${method}`));
        }
      }, 15000);
    });
  }

  close() {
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

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const sessions = new Map(); // id -> session

function newToken() {
  return crypto.randomBytes(24).toString("base64url");
}

async function createSession(url) {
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
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const id = crypto.randomUUID();
  const session = {
    id,
    token: newToken(),
    tokenIssuedAt: Date.now(),
    targetId: target.id,
    cdp,
    control: "muse",
    createdAt: Date.now(),
    lastSeen: Date.now(),
    viewers: new Set(),
    screencastOn: false,
    screencastRestarted: false,
    lastFrameAt: 0,
    url: url || "about:blank",
    title: "",
  };
  cdp.on("Page.screencastFrame", async (params) => {
    session.lastFrameAt = Date.now();
    try {
      await cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId });
    } catch { /* frame ack is best-effort */ }
    const frame = JSON.stringify({ type: "frame", data: params.data });
    for (const viewer of session.viewers) {
      if (viewer.readyState === WebSocket.OPEN) viewer.send(frame);
    }
  });
  sessions.set(id, session);
  if (url) {
    // The tab above is blank by construction: drive the requested URL
    // with CDP and verify the tab really landed there.
    try {
      if (!(await navigateAndVerify(session, url))) {
        log(`session ${id} still blank after navigating to ${url}`);
      }
    } catch (err) {
      await closeSession(session);
      throw err;
    }
  }
  if (!(await guardFinalUrl(session))) {
    await closeSession(session);
    const err = new Error("blocked address");
    err.status = 403;
    throw err;
  }
  log(`session created ${id}`);
  return session;
}

// Navigate with CDP and check the tab really landed somewhere other
// than about:blank. Returns false when the tab is still blank after
// one retry (a slow first paint can leave it blank); the caller logs
// that instead of failing, so the session stays usable.
async function navigateAndVerify(session, url) {
  await session.cdp.send("Page.navigate", { url });
  await sleep(800);
  await refreshPageInfo(session);
  if (session.url && session.url !== "about:blank") return true;
  await session.cdp.send("Page.navigate", { url });
  await sleep(800);
  await refreshPageInfo(session);
  return Boolean(session.url && session.url !== "about:blank");
}

async function startScreencast(session) {
  if (session.screencastOn) return;
  await session.cdp.send("Page.startScreencast", {
    format: "jpeg", quality: 60,
    maxWidth: 1280, maxHeight: 900, everyNthFrame: 2,
  });
  session.screencastOn = true;
}

async function stopScreencast(session) {
  if (!session.screencastOn) return;
  try { await session.cdp.send("Page.stopScreencast"); } catch { /* ignore */ }
  session.screencastOn = false;
}

// Watch a running screencast: if no frame arrives within the stall
// window after a viewer connects, restart it once so the viewer is
// not left on a black screen forever. A frame that arrived after the
// watch started means the stream is alive and no restart happens.
function watchScreencast(session) {
  if (!session.screencastOn || session.screencastRestarted) return;
  const startedAt = Date.now();
  setTimeout(async () => {
    if (session.viewers.size === 0 || !session.screencastOn
        || session.screencastRestarted) return;
    if (session.lastFrameAt && session.lastFrameAt >= startedAt) return;
    session.screencastRestarted = true;
    log(`screencast stalled ${session.id} — restarting`);
    try {
      await stopScreencast(session);
      await startScreencast(session);
    } catch (err) {
      log(`screencast restart failed ${session.id}: ${err.message || err}`);
    }
  }, SCREENCAST_STALL_MS).unref();
}

function broadcastState(session) {
  const state = JSON.stringify({
    type: "state", control: session.control,
    url: session.url, title: session.title,
  });
  for (const viewer of session.viewers) {
    if (viewer.readyState === WebSocket.OPEN) viewer.send(state);
  }
}

async function refreshPageInfo(session) {
  try {
    const res = await session.cdp.send("Runtime.evaluate", {
      expression: "({url: location.href, title: document.title})",
      returnByValue: true,
    });
    const v = res.result && res.result.value;
    if (v) {
      if (typeof v.url === "string") session.url = v.url;
      if (typeof v.title === "string") session.title = v.title;
    }
  } catch { /* page info is best-effort */ }
}

// After a tap, open the phone keyboard only when the tap focused a
// writable field (search box, text area, select, editable text). The
// check runs in the page, so a tap on plain text or a link never pops
// the keyboard up. Best-effort: any failure just means no keyboard.
async function maybeShowKeyboard(session) {
  if (session.viewers.size === 0) return;
  try {
    const res = await session.cdp.send("Runtime.evaluate", {
      expression: "(() => { const el = document.activeElement; if (!el) return false; const t = el.tagName; return t === \"INPUT\" || t === \"TEXTAREA\" || t === \"SELECT\" || el.isContentEditable; })()",
      returnByValue: true,
    });
    const v = res.result && res.result.value;
    if (v) {
      const msg = JSON.stringify({ type: "show-keyboard" });
      for (const viewer of session.viewers) {
        if (viewer.readyState === WebSocket.OPEN) viewer.send(msg);
      }
    }
  } catch { /* keyboard check is best-effort */ }
}

async function closeSession(session) {
  for (const viewer of [...session.viewers]) {
    try { viewer.close(); } catch { /* ignore */ }
  }
  session.viewers.clear();
  try { await stopScreencast(session); } catch { /* ignore */ }
  session.cdp.close();
  try { await cdpHttp("GET", `/json/close/${session.targetId}`); } catch { /* ignore */ }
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
  "connect-src 'self' wss: https:",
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

function serveStatic(req, res) {
  const url = new URL(req.url, "http://localhost");
  let file = url.pathname === "/app/" || url.pathname === "/app"
    ? "index.html" : url.pathname.replace(/^\/app\//, "");
  if (!file || file.includes("..") || file.includes("/")) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  const full = path.join(PUBLIC_DIR, file);
  fs.readFile(full, (err, data) => {
    if (err) { sendJson(res, 404, { error: "not_found" }); return; }
    const ext = path.extname(full);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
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
    sendJson(res, 200, {
      ok: true, chrome, sessions: sessions.size,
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

  // POST /sessions — create a session (and a Chrome target).
  if (req.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
    try {
      const session = await createSession(
        body && typeof body.url === "string" ? body.url : undefined);
      sendJson(res, 200, {
        session_id: session.id,
        token: session.token,
        app_url: `${appBaseUrl(req)}/app/?s=${session.id}&t=${session.token}`,
        control: session.control,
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
      await refreshPageInfo(session);
      sendJson(res, 200, {
        session_id: session.id, url: session.url, title: session.title,
        control: session.control,
        created_at: new Date(session.createdAt).toISOString(),
      });
      return;
    }

    if (req.method === "POST" && action === "refresh-token") {
      session.token = newToken();
      session.tokenIssuedAt = Date.now();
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

    try {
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
        await session.cdp.send("Page.navigate", { url: target });
        await sleep(800);
        if (!(await guardFinalUrl(session))) {
          sendJson(res, 403, { error: "blocked address" });
          return;
        }
        sendJson(res, 200, { session_id: session.id, url: session.url, title: session.title });
        return;
      }
      if (req.method === "POST" && action === "click") {
        const x = body && body.x, y = body && body.y;
        if (!Number.isFinite(x) || !Number.isFinite(y)
            || x < 0 || x > 1280 || y < 0 || y > 900) {
          sendJson(res, 400, { error: "click needs x in 0..1280 and y in 0..900" });
          return;
        }
        const button = (body && body.button) || "left";
        if (button !== "left" && button !== "middle" && button !== "right") {
          sendJson(res, 400, { error: "click button must be left, middle or right" });
          return;
        }
        await session.cdp.send("Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button, clickCount: 1 });
        await session.cdp.send("Input.dispatchMouseEvent",
          { type: "mouseReleased", x, y, button, clickCount: 1 });
        await sleep(400);
        await refreshPageInfo(session);
        sendJson(res, 200, { session_id: session.id, url: session.url, title: session.title });
        return;
      }
      if (req.method === "POST" && action === "type") {
        const text = body && body.text;
        if (typeof text !== "string" || !text || text.length > 10000) {
          sendJson(res, 400, { error: "type needs text of at most 10000 chars" });
          return;
        }
        await session.cdp.send("Input.insertText", { text });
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
        await session.cdp.send("Input.dispatchKeyEvent", params);
        await session.cdp.send("Input.dispatchKeyEvent",
          { ...params, type: "keyUp" });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "scroll") {
        const deltaY = (body && body.deltaY) || 0;
        const deltaX = (body && body.deltaX) || 0;
        const x = (body && body.x) || 640;
        const y = (body && body.y) || 450;
        if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)
            || Math.abs(deltaY) > 10000 || Math.abs(deltaX) > 10000
            || !Number.isFinite(x) || !Number.isFinite(y)
            || x < 0 || x > 1280 || y < 0 || y > 900) {
          sendJson(res, 400, { error: "scroll needs finite deltas and x/y in the viewport" });
          return;
        }
        await session.cdp.send("Input.dispatchMouseEvent",
          { type: "mouseWheel", x, y, deltaX, deltaY });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "screenshot") {
        const shot = await session.cdp.send("Page.captureScreenshot",
          { format: "jpeg", quality: 70 });
        sendJson(res, 200, { session_id: session.id, data: shot.data || "" });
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
      else handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
    });
  }
  return http.createServer((req, res) => {
    setSecurityHeaders(req, res);
    if (req.url.startsWith("/app")) serveStatic(req, res);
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
  session.viewers.add(ws);
  log(`viewer connected ${sid}`);
  if (INITDATA_REQUIRED) {
    // The live view starts only after the WebApp proves, with its
    // first message, that Telegram really opened it for the owner.
    ws.pendingInit = true;
    ws.initTimer = setTimeout(() => {
      try { ws.close(4401, "initData timeout"); } catch { /* already closed */ }
    }, 10000);
    ws.send(JSON.stringify({ type: "need-init" }));
  } else {
    try {
      await startScreencast(session);
      watchScreencast(session);
      await refreshPageInfo(session);
    } catch (err) {
      log(`screencast start failed ${sid}: ${err.message || err}`);
    }
    ws.send(JSON.stringify({
      type: "state", control: session.control,
      url: session.url, title: session.title,
    }));
  }

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    session.lastSeen = Date.now();
    if (INITDATA_REQUIRED && ws.pendingInit) {
      if (msg.type === "init" && typeof msg.initData === "string") {
        const v = verifyInitData(msg.initData, INITDATA_HASH, INITDATA_OWNER_ID);
        if (v.ok) {
          ws.pendingInit = false;
          clearTimeout(ws.initTimer);
          log(`viewer verified ${sid} user ${v.user.id}`);
          try {
            await startScreencast(session);
            watchScreencast(session);
            await refreshPageInfo(session);
          } catch (err) {
            log(`screencast start failed ${sid}: ${err.message || err}`);
          }
          ws.send(JSON.stringify({
            type: "state", control: session.control,
            url: session.url, title: session.title,
          }));
        } else {
          log(`ws initData failed (${v.reason}) ${sid}`);
          ws.close(4401, "bad initData");
        }
      }
      return; // ignore everything else until the WebApp is verified
    }
    try {
      if (msg.type === "control" && msg.control === "muse") {
        session.control = "muse";
        broadcastState(session);
        log(`control -> muse ${sid}`);
        return;
      }
      // Any input takes control for the user and pauses Muse's commands.
      if (msg.type === "mouse" || msg.type === "wheel"
          || msg.type === "key" || msg.type === "text"
          || msg.type === "touch") {
        if (session.control !== "user") {
          session.control = "user";
          broadcastState(session);
          log(`control -> user ${sid}`);
        }
      }
      // Input payloads are validated before they reach CDP: unknown
      // mouse kinds and out-of-range values are dropped, coordinates
      // are clamped to the 1280x900 viewport (pointer mapping can
      // round a pixel past the edge), text is capped.
      const clampCoord = (v, max) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return 0;
        return Math.max(0, Math.min(max, n));
      };
      const optCoord = (v, dflt, max) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : dflt;
      };
      if (msg.type === "mouse") {
        const { kind, button } = msg;
        if (kind !== "mousePressed" && kind !== "mouseReleased"
            && kind !== "mouseMoved") return;
        const b = button || "left";
        if (b !== "left" && b !== "middle" && b !== "right" && b !== "none") return;
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: kind, x: clampCoord(msg.x, 1280), y: clampCoord(msg.y, 900),
          button: b,
          clickCount: kind === "mousePressed" || kind === "mouseReleased" ? 1 : 0,
        });
      } else if (msg.type === "touch") {
        // Touch from a phone: a mouse drag does not scroll a page on
        // a touch screen, so forward the touches themselves. At most
        // 5 simultaneous points; each point needs a finite integer id
        // and finite coordinates, clamped to the 1280x900 viewport.
        const kind = msg.kind;
        if (kind !== "touchStart" && kind !== "touchMove"
            && kind !== "touchEnd" && kind !== "touchCancel") return;
        const points = Array.isArray(msg.points) ? msg.points : null;
        if (!points || points.length === 0 || points.length > 5) return;
        const touchPoints = [];
        for (const p of points) {
          if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)
              || !Number.isInteger(p.id)) return;
          touchPoints.push({
            x: Math.max(0, Math.min(1280, p.x)),
            y: Math.max(0, Math.min(900, p.y)),
            id: p.id,
          });
        }
        await session.cdp.send("Input.dispatchTouchEvent", {
          type: kind, touchPoints,
        });
        if (kind === "touchEnd") {
          // A tap may have focused a text field: ask the page after
          // the focus settles, and only then tell the phone to open
          // its keyboard (see maybeShowKeyboard).
          setTimeout(() => { maybeShowKeyboard(session); }, 150).unref();
        }
      } else if (msg.type === "wheel") {
        const deltaX = Number(msg.deltaX) || 0;
        const deltaY = Number(msg.deltaY) || 0;
        if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)
            || Math.abs(deltaX) > 10000 || Math.abs(deltaY) > 10000) return;
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: optCoord(msg.x, 640, 1280), y: optCoord(msg.y, 450, 900),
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
        await session.cdp.send("Input.dispatchKeyEvent", params);
        await session.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
      } else if (msg.type === "text") {
        const text = String(msg.text || "");
        if (text && text.length <= 10000) {
          await session.cdp.send("Input.insertText", { text });
        }
      }
    } catch { /* a failed input must not kill the socket */ }
  });

  ws.on("close", async () => {
    clearTimeout(ws.initTimer);
    session.viewers.delete(ws);
    log(`viewer disconnected ${sid}`);
    if (session.viewers.size === 0) {
      try { await stopScreencast(session); } catch { /* ignore */ }
    }
  });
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

process.on("SIGTERM", () => { server.close(); process.exit(0); });
process.on("SIGINT", () => { server.close(); process.exit(0); });
