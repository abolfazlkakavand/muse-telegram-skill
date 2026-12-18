// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): page info/history refresh.
// TypeScript source (stage 13); lib/page.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import { log } from "./util.js";
import { activeTab, syncSessionFromTab } from "./tabs.js";
export async function refreshPageInfo(page) {
    try {
        const res = await page.cdp.send("Runtime.evaluate", {
            expression: "({url: location.href, title: document.title})",
            returnByValue: true,
        });
        const v = res.result && res.result.value;
        if (v) {
            if (typeof v.url === "string")
                page.url = v.url;
            if (typeof v.title === "string")
                page.title = v.title;
        }
    }
    catch { /* page info is best-effort */ }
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
            && /^\/sorry(\/|$|\?)/i.test(u.pathname))
            return true;
    }
    catch { /* not a URL: fall through to the title check */ }
    return /unusual traffic|ungew.hnlichen Datenverkehr/i
        .test(String(title || ""));
}
// Refresh the active tab's URL/title and mirror them on the session.
export async function refreshActive(session) {
    const tab = activeTab(session);
    if (!tab)
        return;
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
        && entries[i].url === "about:blank")
        i += delta;
    return (i >= 0 && i < entries.length) ? i : -1;
}
// Chrome 158 removed Page.goBack / Page.goForward entirely — calling
// them answers "'Page.goBack' wasn't found" and the button silently
// does nothing. History moves through Page.getNavigationHistory +
// Page.navigateToHistoryEntry instead. Returns false when there is
// no real entry in that direction (a no-op, not an error).
export async function goHistory(tab, delta) {
    const res = await tab.cdp.send("Page.getNavigationHistory");
    const entries = (res && res.entries) || [];
    const idx = typeof res.currentIndex === "number" ? res.currentIndex : -1;
    const target = nearestRealEntry(entries, idx, delta);
    if (target < 0)
        return false;
    await tab.cdp.send("Page.navigateToHistoryEntry", { entryId: entries[target].id });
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
    }
    catch { /* history is best-effort */ }
}
