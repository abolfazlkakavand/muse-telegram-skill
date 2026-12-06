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

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";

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
    `--remote-debugging-port=127.0.0.1:${CHROME_PORT}`,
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
  if (!await ensureChrome()) {
    const err = new Error("chrome_unavailable");
    err.status = 503;
    throw err;
  }
  let target;
  try {
    target = await cdpHttp("PUT", "/json/new", { url: url || "about:blank" });
  } catch {
    // Older Chrome wants the URL as a query parameter.
    const q = url ? `?${encodeURIComponent(url)}` : "";
    target = await cdpHttp("PUT", `/json/new${q}`);
  }
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const id = crypto.randomUUID();
  const session = {
    id,
    token: newToken(),
    targetId: target.id,
    cdp,
    control: "muse",
    createdAt: Date.now(),
    lastSeen: Date.now(),
    viewers: new Set(),
    screencastOn: false,
    url: url || "about:blank",
    title: "",
  };
  cdp.on("Page.screencastFrame", async (params) => {
    try {
      await cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId });
    } catch { /* frame ack is best-effort */ }
    const frame = JSON.stringify({ type: "frame", data: params.data });
    for (const viewer of session.viewers) {
      if (viewer.readyState === WebSocket.OPEN) viewer.send(frame);
    }
  });
  sessions.set(id, session);
  log(`session created ${id}`);
  return session;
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

  if (!requireAuth(req)) {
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
        await session.cdp.send("Page.navigate", { url: target });
        await sleep(800);
        await refreshPageInfo(session);
        sendJson(res, 200, { session_id: session.id, url: session.url, title: session.title });
        return;
      }
      if (req.method === "POST" && action === "click") {
        const x = body && body.x, y = body && body.y;
        if (typeof x !== "number" || typeof y !== "number") {
          sendJson(res, 400, { error: "click needs numeric x and y" });
          return;
        }
        const button = (body && body.button) || "left";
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
        if (typeof text !== "string" || !text) {
          sendJson(res, 400, { error: "type needs text" });
          return;
        }
        await session.cdp.send("Input.insertText", { text });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "key") {
        const key = body && body.key;
        if (typeof key !== "string" || !key) {
          sendJson(res, 400, { error: "key needs a key name" });
          return;
        }
        const code = (body && body.code) || key;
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
        if (typeof deltaY !== "number" || typeof deltaX !== "number") {
          sendJson(res, 400, { error: "scroll needs numeric deltaX/deltaY" });
          return;
        }
        const x = (body && body.x) || 640;
        const y = (body && body.y) || 450;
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
    };
    return https.createServer(opts, (req, res) => {
      if (req.url.startsWith("/app")) serveStatic(req, res);
      else handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
    });
  }
  return http.createServer((req, res) => {
    if (req.url.startsWith("/app")) serveStatic(req, res);
    else handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
  });
}

const server = createHttpServer();

const wss = new WebSocketServer({
  server, path: "/ws", maxPayload: 1024 * 1024,
});

wss.on("connection", async (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const sid = url.searchParams.get("s") || "";
  const token = url.searchParams.get("t") || "";
  const session = sessions.get(sid);
  if (!session || !safeEqual(token, session.token)) {
    ws.close(4401, "bad session or token");
    return;
  }
  session.lastSeen = Date.now();
  session.viewers.add(ws);
  log(`viewer connected ${sid}`);
  try {
    await startScreencast(session);
    await refreshPageInfo(session);
  } catch { /* screencast start is best-effort */ }
  ws.send(JSON.stringify({
    type: "state", control: session.control,
    url: session.url, title: session.title,
  }));

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    session.lastSeen = Date.now();
    try {
      if (msg.type === "control" && msg.control === "muse") {
        session.control = "muse";
        broadcastState(session);
        log(`control -> muse ${sid}`);
        return;
      }
      // Any input takes control for the user and pauses Muse's commands.
      if (msg.type === "mouse" || msg.type === "wheel"
          || msg.type === "key" || msg.type === "text") {
        if (session.control !== "user") {
          session.control = "user";
          broadcastState(session);
          log(`control -> user ${sid}`);
        }
      }
      if (msg.type === "mouse") {
        const { kind, x, y, button } = msg;
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: kind, x: Number(x) || 0, y: Number(y) || 0,
          button: button || "left",
          clickCount: kind === "mousePressed" || kind === "mouseReleased" ? 1 : 0,
        });
      } else if (msg.type === "wheel") {
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Number(msg.x) || 640, y: Number(msg.y) || 450,
          deltaX: Number(msg.deltaX) || 0, deltaY: Number(msg.deltaY) || 0,
        });
      } else if (msg.type === "key") {
        const key = String(msg.key || "");
        if (!key) return;
        const code = String(msg.code || key);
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
        if (text) await session.cdp.send("Input.insertText", { text });
      }
    } catch { /* a failed input must not kill the socket */ }
  });

  ws.on("close", async () => {
    session.viewers.delete(ws);
    log(`viewer disconnected ${sid}`);
    if (session.viewers.size === 0) {
      try { await stopScreencast(session); } catch { /* ignore */ }
    }
  });
});

server.listen(RELAY_PORT, RELAY_HOST, () => {
  log(`relay listening on ${RELAY_HOST}:${RELAY_PORT}`
    + (TLS_CERT ? " (direct TLS)" : " (plain http — put nginx with TLS in front)"));
});

process.on("SIGTERM", () => { server.close(); process.exit(0); });
process.on("SIGINT", () => { server.close(); process.exit(0); });
