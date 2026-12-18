// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): Chrome/Xvfb supervision.
// TypeScript source (stage 13); lib/chrome.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import fs from "node:fs";
import { spawn } from "node:child_process";
import { CHROME_ANGLE, CHROME_BIN, CHROME_DISPLAY, CHROME_EXTERNAL, CHROME_EXTERNAL_WAIT_MS, CHROME_HEADED, CHROME_PORT, CHROME_PROFILE, CHROME_TIMEZONE, CHROME_XVFB_BIN } from "./config.js";
import { log, sleep } from "./util.js";
import { closeSession, sessions } from "./session.js";
// ---------------------------------------------------------------------------
// Chrome supervision
// ---------------------------------------------------------------------------
export let chromeProc = null;
export let xvfbProc = null;
// "headed" | "headless" once THIS relay launched Chrome; "unknown"
// when it re-attached to a Chrome someone else started (a relay
// restart that left Chrome running). Reported on /health so the
// owner can confirm the headed mode actually took after a pull.
export let chromeMode = "unknown";
// Row 74: true only when THIS relay spawned Chrome with TZ in its
// environment. Then the per-tab Emulation.setTimezoneOverride is
// redundant CDP surface and is skipped; a re-attached Chrome
// (relay restart) may predate the env, so it still gets the
// override. Reset whenever Chrome exits or is re-attached.
export let chromeLaunchedWithTimezone = false;
export async function chromeVersion() {
    try {
        const res = await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
        return res.ok ? await res.json() : null;
    }
    catch {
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
    if (process.env.DISPLAY)
        return process.env.DISPLAY;
    if (xvfbProc)
        return CHROME_DISPLAY;
    const num = CHROME_DISPLAY.replace(/^:/, "").split(".")[0];
    const socket = `/tmp/.X11-unix/X${num}`;
    let failed = false;
    try {
        xvfbProc = spawn(CHROME_XVFB_BIN, [CHROME_DISPLAY, "-screen", "0", "1366x1024x24", "-nolisten", "tcp"], { stdio: "ignore" });
    }
    catch {
        return null;
    }
    xvfbProc.on("error", () => { failed = true; xvfbProc = null; });
    xvfbProc.on("exit", () => { failed = true; xvfbProc = null; });
    for (let i = 0; i < 30; i++) {
        if (failed)
            return null;
        if (fs.existsSync(socket))
            return CHROME_DISPLAY;
        await sleep(100);
    }
    log("Xvfb did not create its display socket in time");
    if (xvfbProc) {
        try {
            xvfbProc.kill("SIGTERM");
        }
        catch { /* ignore */ }
    }
    xvfbProc = null;
    return null;
}
export async function ensureChrome() {
    if (await chromeVersion()) {
        // Re-attached to a Chrome this relay did not spawn: its launch
        // flags/environment are unknown (see chromeLaunchedWithTimezone).
        chromeLaunchedWithTimezone = false;
        if (CHROME_EXTERNAL)
            chromeMode = "external";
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
    }
    catch (err) {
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
        if (await chromeVersion())
            return true;
        if (spawnError) {
            log(`chrome spawn failed: ${spawnError.code || spawnError.message}`);
            return false;
        }
        await sleep(500);
    }
    log("chrome did not answer on the DevTools port in time");
    return false;
}
