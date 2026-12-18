// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): in-page fetch/WebSocket SSRF guards.
// TypeScript source (stage 13); lib/guard.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import { assertSafeNavigationUrl } from "./ssrf.js";
import { RELAY_FETCH_DEBUG } from "./config.js";
import { log, sleep } from "./util.js";
import { SSRF_OPTS } from "./runtime-state.js";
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
export async function handleFetchPaused(cdp, params) {
    const requestId = params && params.requestId;
    if (!requestId)
        return;
    const fail = async () => {
        try {
            await cdp.send("Fetch.failRequest", {
                requestId, errorReason: "BlockedByClient",
            });
        }
        catch { /* tab gone: nothing left to fail */ }
    };
    const cont = async () => {
        try {
            await cdp.send("Fetch.continueRequest", { requestId });
        }
        catch { /* tab gone: nothing left to continue */ }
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
            assertSafeNavigationUrl(url, { ...SSRF_OPTS, allowWebSocket: true }).then(() => ({ allowed: true }), (err) => ({
                allowed: false,
                unresolvable: !!(err && err.code === "unresolvable"),
            })),
            sleep(FETCH_CHECK_TIMEOUT_MS).then(() => ({
                allowed: false, unresolvable: true, timedOut: true,
            })),
        ]);
        if (RELAY_FETCH_DEBUG) {
            let host = "?";
            try {
                host = new URL(url).hostname;
            }
            catch { /* keep ? */ }
            const outcome = verdict.allowed ? "allowed"
                : verdict.timedOut ? "timeout-continued"
                    : verdict.unresolvable ? "unresolvable-continued" : "blocked";
            log(`fetch-check host=${host} ms=${Date.now() - fetchStartedAt} ${outcome}`);
        }
        if (verdict.allowed || verdict.unresolvable)
            await cont();
        else
            await fail();
    }
    catch {
        await fail();
    }
}
// A page opened a WebSocket: apply the SSRF check to its URL. Only a
// definitive "blocked" verdict acts (pull the tab to about:blank,
// which tears the socket down); unresolvable/transient verdicts are
// left alone so a flaky DNS cannot kill a legitimate page. The URL
// itself is never logged — host only.
export async function guardPageWebSocket(cdp, url) {
    if (!url || (!url.startsWith("ws://") && !url.startsWith("wss://")))
        return;
    try {
        await assertSafeNavigationUrl(url, { ...SSRF_OPTS, allowWebSocket: true });
    }
    catch (err) {
        if (!err || err.code !== "blocked")
            return;
        let host = "?";
        try {
            host = new URL(url).hostname;
        }
        catch { /* keep ? */ }
        log(`blocked page websocket to ${host}`);
        try {
            await cdp.send("Page.navigate", { url: "about:blank" });
        }
        catch { /* tab gone */ }
    }
}
