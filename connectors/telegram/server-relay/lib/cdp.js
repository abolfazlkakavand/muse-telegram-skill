// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): minimal CDP client + remote CDP URL validation.
// TypeScript source (stage 13); lib/cdp.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import net from "node:net";
import WebSocket from "ws";
import { isBlockedIp } from "./ssrf.js";
import { resolveHost } from "./ssrf.js";
import { CHROME_PORT } from "./config.js";
import { isLoopbackAddr } from "./util.js";
// ---------------------------------------------------------------------------
// Minimal CDP client (raw WebSocket, no extra dependency)
// ---------------------------------------------------------------------------
export class Cdp {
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
                try {
                    msg = JSON.parse(raw.toString());
                }
                catch {
                    return;
                }
                // Flattened mode tags every message for a target with its
                // sessionId (replies and events alike). Route it to that
                // target's child; a message with no sessionId belongs to
                // this (browser-level or local-target) connection. A
                // sessionId with no child is a detached session: drop it —
                // its events must never reach another tab's handlers.
                const owner = msg.sessionId
                    ? this.children.get(msg.sessionId) : this;
                if (!owner)
                    return;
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
                for (const child of this.children.values())
                    fail(child);
                // Row 3: the browser (or Chrome) went away — the session
                // owner tears the session down (notify the viewer, stop the
                // keepalive, clean up). Called once; the owner clears it
                // when it closes the socket itself.
                const cb = this.onClose;
                this.onClose = null;
                if (cb) {
                    try {
                        cb();
                    }
                    catch { /* teardown must not throw */ }
                }
            });
        });
    }
    // One message's handling: resolve/reject a pending send by id, or
    // dispatch an event to this connection's handlers.
    _dispatch(msg) {
        if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error)
                rej(new Error(msg.error.message || "cdp error"));
            else
                res(msg.result || {});
        }
        else if (msg.method) {
            for (const fn of this.eventHandlers.get(msg.method) || []) {
                try {
                    fn(msg.params || {});
                }
                catch { /* ignore handler errors */ }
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
        if (!child)
            return;
        this.children.delete(sessionId);
        for (const { reject: rej } of child.pending.values()) {
            rej(new Error("cdp session detached"));
        }
        child.pending.clear();
    }
    on(method, fn) {
        if (!this.eventHandlers.has(method))
            this.eventHandlers.set(method, []);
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
            if (this.sessionId)
                msg.sessionId = this.sessionId;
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
        if (this.parent)
            return; // multiplexed: the socket is the parent's
        try {
            this.ws && this.ws.close();
        }
        catch { /* already closed */ }
    }
}
export async function cdpHttp(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${CHROME_PORT}${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok)
        throw new Error(`chrome ${method} ${path}: HTTP ${res.status}`);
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
    if (net.isIP(addr) === 4)
        return addr.split(".")[0] === "127";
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
export async function assertSafeCdpUrl(urlString) {
    if (typeof urlString !== "string" || !urlString
        || urlString.length > 2048) {
        throw new Error("bad cdp_url");
    }
    let u;
    try {
        u = new URL(urlString);
    }
    catch {
        throw new Error("bad cdp_url");
    }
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
    if (allowLocal && isLoopbackAddr(host))
        return { url: u, addrs: [host] };
    if (host === "localhost" || host.endsWith(".localhost")) {
        throw new Error("blocked host");
    }
    if (net.isIP(host)) {
        if (isBlockedIp(host))
            throw new Error("blocked address");
        return { url: u, addrs: [host] };
    }
    let addrs;
    try {
        addrs = await resolveHost(host);
    }
    catch {
        throw new Error("cannot resolve host");
    }
    if (!addrs || addrs.length === 0)
        throw new Error("cannot resolve host");
    // Every resolved address must be safe — except that, with the
    // test-only local exception, a loopback address is usable (the
    // fake remote Chrome runs on loopback). A non-loopback blocked
    // address still rejects the whole URL.
    const usable = [];
    for (const a of addrs) {
        if (isBlockedIp(a.address)) {
            if (allowLocal && isLoopbackIp(a.address))
                usable.push(a.address);
            else
                throw new Error("blocked address");
        }
        else {
            usable.push(a.address);
        }
    }
    if (usable.length === 0)
        throw new Error("blocked address");
    return { url: u, addrs: usable };
}
