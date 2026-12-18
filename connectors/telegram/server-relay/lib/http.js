// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): HTTP API, static/panel serving, server factory.
// TypeScript source (stage 13); lib/http.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { applyPanelPush } from "./panel.js";
import { authorizePanel } from "./panel.js";
import { requestPanelRefresh } from "./panel.js";
import { panelRefreshStatus } from "./panel.js";
import { assertSafeNavigationUrl } from "./ssrf.js";
import { AUTH_LOCK_MS, INITDATA_OWNER_ID, INITDATA_REQUIRED, INITDATA_SECRET, RELAY_PUBLIC_URL, RELAY_SECRET, RELAY_VERSION, SCREENCAST_QUALITY, TLS_CERT, TLS_CIPHERS, TLS_KEY, __dirname, authLimiter, tabViewport } from "./config.js";
import { getClientIp, log, safeEqual, sleep } from "./util.js";
import { SSRF_OPTS, downloads, ensureDownloadBehavior, guardFinalUrl, panelState } from "./runtime-state.js";
import { chromeMode, chromeVersion } from "./chrome.js";
import { closeSession, createSession, newToken, sessions } from "./session.js";
import { activateTab, activeTab, closeTab, newTab, syncSessionFromTab, tabList } from "./tabs.js";
import { broadcastState, noteViewerInput, sendFirstFrame } from "./screencast.js";
import { goHistory, refreshActive } from "./page.js";
import { KEY_CODES } from "./keyboard.js";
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
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    const https = req.socket.encrypted === true
        || req.headers["x-forwarded-proto"] === "https";
    if (https) {
        res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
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
            if (!raw) {
                resolve(null);
                return;
            }
            try {
                resolve(JSON.parse(raw));
            }
            catch {
                reject(new Error("invalid JSON body"));
            }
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
    if (RELAY_PUBLIC_URL)
        return RELAY_PUBLIC_URL;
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
        if (err) {
            sendJson(res, 404, { error: "not_found" });
            return;
        }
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
    if (req.method !== "GET")
        return false;
    try {
        return Object.hasOwn(PANEL_FILES, new URL(req.url, "http://localhost").pathname);
    }
    catch {
        return false;
    }
}
function servePanelStatic(req, res) {
    const url = new URL(req.url, "http://localhost");
    const file = PANEL_FILES[url.pathname];
    if (!file) {
        sendJson(res, 404, { error: "not_found" });
        return;
    }
    serveStaticFile(req, res, file);
}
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
            egress_firewall_configured: process.env.EGRESS_FIREWALL_ACTIVE === "1",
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
        }
        catch (err) {
            sendJson(res, 400, { error: err.message });
            return;
        }
        const verdict = authorizePanel(panelState, panelBody, {
            initDataSecretHex: INITDATA_SECRET,
            envOwnerId: INITDATA_OWNER_ID,
        });
        if (verdict.ok === false) {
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
        }
        catch (err) {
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
            sendJson(res, 404, { error: "download_not_ready" });
            return;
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
        if (verdict.ok === false) {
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
            const session = await createSession(body && typeof body.url === "string" ? body.url : undefined, { cdpUrl });
            sendJson(res, 200, {
                session_id: session.id,
                token: session.token,
                app_url: `${appBaseUrl(req)}/app/?s=${session.id}&t=${session.token}`,
                control: session.control,
                remote: !!session.remote,
                viewport_width: tabViewport(activeTab(session)).width,
                viewport_height: tabViewport(activeTab(session)).height,
            });
        }
        catch (err) {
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
                try {
                    viewer.close(4401, "token rotated");
                }
                catch { /* ignore */ }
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
                }
                catch {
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
                if (action === "back")
                    moved = await goHistory(tab, -1);
                else if (action === "forward")
                    moved = await goHistory(tab, +1);
                else
                    await tab.cdp.send("Page.reload", { ignoreCache: false });
                await sleep(400);
                await refreshActive(session);
                // A restored page may be fully static (bfcache) and emit no
                // screencast frames — one screenshot so the display updates.
                if (moved)
                    sendFirstFrame(tab, session.viewers);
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
                await tab.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
                await tab.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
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
                if (key.length === 1)
                    params.text = key;
                await tab.cdp.send("Input.dispatchKeyEvent", params);
                await tab.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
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
                await tab.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
                sendJson(res, 200, { ok: true });
                return;
            }
            if (req.method === "POST" && action === "screenshot") {
                // Same quality as the settled screencast frame.
                const shot = await tab.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: SCREENCAST_QUALITY });
                sendJson(res, 200, { session_id: session.id, data: shot.data || "" });
                return;
            }
            // Tabs: open, activate, close. These respect the same control
            // lock as the other driving actions (they run after it).
            if (req.method === "POST" && action === "tabs" && parts.length === 3) {
                try {
                    await newTab(session);
                }
                catch (err) {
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
                    if (parts[4] === "activate")
                        await activateTab(session, tabId);
                    else if (parts[4] === "close")
                        await closeTab(session, tabId);
                    else {
                        sendJson(res, 404, { error: "not_found" });
                        return;
                    }
                }
                catch (err) {
                    sendJson(res, err.status || 500, { error: err.message || "tab_failed" });
                    return;
                }
                sendJson(res, 200, {
                    session_id: session.id, tabs: tabList(session),
                    active_tab_id: session.activeTabId,
                });
                return;
            }
        }
        catch (err) {
            sendJson(res, 500, { error: err.message || "cdp_failed" });
            return;
        }
    }
    sendJson(res, 404, { error: "not_found" });
}
export function createHttpServer() {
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
            if (req.url.startsWith("/app"))
                serveStatic(req, res);
            else if (isPanelStatic(req))
                servePanelStatic(req, res);
            else
                handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
        });
    }
    return http.createServer((req, res) => {
        setSecurityHeaders(req, res);
        if (req.url.startsWith("/app"))
            serveStatic(req, res);
        else if (isPanelStatic(req))
            servePanelStatic(req, res);
        else
            handleApi(req, res).catch(() => sendJson(res, 500, { error: "internal" }));
    });
}
