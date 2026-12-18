// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): best-effort anti-bot stealth.
// TypeScript source (stage 13); lib/stealth.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import { CHROME_TIMEZONE } from "./config.js";
import { log } from "./util.js";
import { chromeLaunchedWithTimezone, chromeVersion } from "./chrome.js";
// ---------------------------------------------------------------------------
// Best-effort anti-bot stealth
// ---------------------------------------------------------------------------
// Google captchas datacenter IPs and headless Chrome. Hiding the
// automation signals only lowers the odds — it never promises no
// captcha, and a failure here must never break session creation.
const FALLBACK_CHROME_VERSION = "158.0.0.0";
function chromeVersionParts(version) {
    const m = String(version || "").match(/(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    if (!m)
        return { major: "158", full: FALLBACK_CHROME_VERSION };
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
export async function probeBrowser(cdp) {
    try {
        const r = await cdp.send("Runtime.evaluate", {
            expression: BROWSER_PROBE_SOURCE, returnByValue: true,
        });
        const v = r && r.result && r.result.value;
        return v && typeof v === "object" ? v : null;
    }
    catch {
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
export async function applyStealth(cdp, { remote = false, probe = null } = {}) {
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
            await cdp.send("Emulation.setTimezoneOverride", { timezoneId: CHROME_TIMEZONE });
        }
        catch (err) {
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
