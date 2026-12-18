// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): panel state, downloads wiring, SSRF opts, final-URL guard.
// TypeScript source (stage 13); lib/runtime-state.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import fs from "node:fs";
import { blankPanel } from "./panel.js";
import { createDownloads } from "./downloads.js";
import { assertSafeNavigationUrl } from "./ssrf.js";
import { CHROME_PORT, RELAY_PUBLIC_URL } from "./config.js";
import { Cdp } from "./cdp.js";
import { refreshPageInfo } from "./page.js";
// Mini-app dashboard state (stage 6): the last snapshot the skill
// pushed, the registered owner id and the live panel-token hash.
// Memory only — a relay restart clears it and the next skill push
// (on /panel, or the watchman's periodic refresh) restores it.
export const panelState = blankPanel();
// Browser downloads: GUID-named spool, caps + TTL prune (lib/downloads.js).
// DOWNLOAD_DIR enables it; behavior is set on a dedicated browser CDP
// socket so closing a viewer session never detaches it.
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || "";
export const downloads = createDownloads({ dir: DOWNLOAD_DIR || undefined });
let downloadCdp = null;
export async function ensureDownloadBehavior() {
    if (!DOWNLOAD_DIR || downloadCdp)
        return !!downloadCdp;
    try {
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true, mode: 0o700 });
        const v = await (await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`)).json();
        const cdp = new Cdp(v.webSocketDebuggerUrl);
        await cdp.connect();
        cdp.on("Browser.downloadWillBegin", (e) => downloads.willBegin(e.guid, e.suggestedFilename));
        cdp.on("Browser.downloadProgress", (e) => {
            downloads.progress(e.guid, e.receivedBytes, e.totalBytes, e.state, e.filePath);
            if (downloads.overCap(e.guid)) {
                cdp.send("Browser.cancelDownload", { guid: e.guid }).catch(() => { });
            }
        });
        cdp.onClose = () => { downloadCdp = null; };
        await cdp.send("Browser.setDownloadBehavior", {
            behavior: "allowAndName", downloadPath: DOWNLOAD_DIR,
            eventsEnabled: true
        });
        downloadCdp = cdp;
        return true;
    }
    catch {
        return false;
    }
}
// The browser must never be sent to the relay's own host (its own
// services live there). Hostnames that fail the SSRF check below are
// refused with 403; see lib/ssrf.js.
let RELAY_HOSTNAME = "";
try {
    if (RELAY_PUBLIC_URL)
        RELAY_HOSTNAME = new URL(RELAY_PUBLIC_URL).hostname;
}
catch { /* invalid public URL: navigation guard still applies */ }
export const SSRF_OPTS = { blockedHosts: RELAY_HOSTNAME ? [RELAY_HOSTNAME] : [] };
// After navigation, a public page may have redirected into the private
// range. Check where the browser actually landed; if it is blocked,
// pull it back to about:blank. Returns true when the landing URL is OK.
// Works on any page object with {cdp, url} — a tab, or (via the
// session's mirrored fields) the session itself.
export async function guardFinalUrl(page) {
    await refreshPageInfo(page);
    const url = page.url || "";
    if (!url.startsWith("http://") && !url.startsWith("https://"))
        return true;
    try {
        await assertSafeNavigationUrl(url, SSRF_OPTS);
        return true;
    }
    catch {
        try {
            await page.cdp.send("Page.navigate", { url: "about:blank" });
        }
        catch { /* ignore */ }
        page.url = "about:blank";
        return false;
    }
}
