// Row 55 bot-detector tests for the relay: the relay's stealth
// scripts are captured from the fake Chrome (the actual
// Page.addScriptToEvaluateOnNewDocument sources the relay sends on a
// local tab AND on a remote/Notte tab), executed in a page context
// that mirrors headless Chrome, and a detector probe checks the
// automation signals a signup page would see.
//
// Why a mock page context, not a live detector page: there is no real
// Chrome in this sandbox and the real Notte cdp host is unreachable
// from here (the relay SSRF guard blocks it), so no live detector
// (creepjs / bot-detector) can run. The mock is a faithful stand-in
// for what headless Chrome exposes before any stealth script runs
// (webdriver true on Navigator.prototype, zero plugins, SwiftShader
// WebGL renderer, no window.chrome) — the control test below proves
// it leaks exactly like headless Chrome. The detector then proves
// the relay's own scripts, executed, actually fix those signals.
// A live signup test on the real site (the user's phone) is still
// the only proof the block itself is gone; this test proves the
// signals are covered, not that the site accepts the browser.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { startFakeChrome } from "./fake-chrome.mjs";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18754;
const SECRET = "test-secret-1234567890";

const UNMASKED_RENDERER_WEBGL = 0x9245; // 37445
const UNMASKED_VENDOR_WEBGL = 0x9246; // 37446

let fake = null;
let dns = null;
let relay = null;

async function waitForHealth(base, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`relay at ${base} did not come up`);
}

function spawnRelay(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-stealth-"));
  const child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PORT: String(fake.port),
      CHROME_PROFILE: path.join(dir, "profile"),
      SCREENCAST_STALL_MS: "60000",
      SCREENCAST_IDLE_MS: "60000",
      ALLOW_LOCAL_CDP_URL: "1",
      // Row 73: deterministic timezone default (America/New_York)
      // regardless of the runner's own TZ/CHROME_TIMEZONE.
      CHROME_TIMEZONE: "",
      TZ: "",
      NOTTE_KEEPALIVE_MS: "200",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function createLocalSession(base, url) {
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url }),
  });
  assert.equal(res.status, 200, `create local session: ${res.status}`);
  return res.json();
}

async function createRemoteSession(base, url) {
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url, cdp_url: fake.browserUrl }),
  });
  assert.equal(res.status, 200, `create remote session: ${res.status}`);
  return res.json();
}

function stealthCalls(targetId) {
  return fake.calls.filter((c) => c.target === targetId
    && c.method === "Page.addScriptToEvaluateOnNewDocument");
}

function uaOverrideCall(targetId) {
  return fake.calls.find((c) => c.target === targetId
    && c.method === "Emulation.setUserAgentOverride");
}

// A headless Chrome 158 page context, as a bot detector sees it
// BEFORE any stealth script runs. Values mirror real headless Chrome:
// webdriver is true (a getter on Navigator.prototype, where the real
// one lives), plugins is an empty PluginArray, the WebGL renderer is
// SwiftShader, and there is no window.chrome. The control test below
// asserts this mock leaks exactly those signals, so a detector that
// passes after the stealth scripts run proves the scripts — not the
// mock — fixed them.
function makeHeadlessEnv() {
  const NavigatorProto = {
    get webdriver() { return true; },
    get languages() { return ["en-US"]; },
    get language() { return "en-US"; },
    get plugins() {
      return {
        length: 0,
        item() { return null; },
        namedItem() { return null; },
        refresh() {},
      };
    },
    get userAgent() {
      return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        + "(KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36";
    },
    get platform() { return "Linux x86_64"; },
  };
  const navigator = Object.create(NavigatorProto);
  const windowObj = {}; // headless Chrome has no window.chrome
  function WebGLRenderingContext() {}
  WebGLRenderingContext.prototype.getParameter = function (p) {
    if (p === UNMASKED_RENDERER_WEBGL) return "Google SwiftShader";
    if (p === UNMASKED_VENDOR_WEBGL) return "Google Inc. (Google Inc.)";
    return null;
  };
  function WebGL2RenderingContext() {}
  WebGL2RenderingContext.prototype.getParameter =
    WebGLRenderingContext.prototype.getParameter;
  const sandbox = {
    navigator,
    window: windowObj,
    WebGLRenderingContext,
    WebGL2RenderingContext,
    console,
  };
  const ctx = vm.createContext(sandbox);
  return { ctx, sandbox };
}

// The detector probe: the checks a signup page's bot detection would
// run against the page context. Returns the list of signals that
// still leak (empty = the browser looks like a real desktop Chrome
// on these signals). Runs inside the vm context so the checks see
// the same realm the stealth scripts ran in.
const DETECTOR_SRC = `(() => {
  const fails = [];
  if (navigator.webdriver !== false) {
    fails.push("webdriver is not false: " + navigator.webdriver);
  }
  if (Object.getOwnPropertyDescriptor(navigator, "webdriver")) {
    fails.push("webdriver is an own property on navigator (the hide itself is detectable)");
  }
  if (!navigator.plugins || navigator.plugins.length < 1) {
    fails.push("plugins is empty (headless Chrome ships no plugins)");
  } else {
    const first = navigator.plugins[0];
    if (!first || !/Chrome PDF/.test(first.name || "")) {
      fails.push("plugins[0] is not a Chrome PDF plugin: " + (first && first.name));
    }
    if (typeof navigator.plugins.item !== "function"
        || navigator.plugins.item(0) !== navigator.plugins[0]) {
      fails.push("plugins.item(0) does not return plugins[0]");
    }
    if (typeof navigator.plugins.namedItem !== "function"
        || !navigator.plugins.namedItem("Chrome PDF Viewer")) {
      fails.push("plugins.namedItem('Chrome PDF Viewer') does not work");
    }
  }
  const gl = Object.create(WebGLRenderingContext.prototype);
  const renderer = gl.getParameter(${UNMASKED_RENDERER_WEBGL});
  if (typeof renderer !== "string" || /SwiftShader/i.test(renderer)) {
    fails.push("WebGL renderer leaks SwiftShader: " + renderer);
  }
  const vendor = gl.getParameter(${UNMASKED_VENDOR_WEBGL});
  if (typeof vendor !== "string" || !vendor) {
    fails.push("WebGL vendor is missing");
  }
  if (JSON.stringify(navigator.languages) !== JSON.stringify(["en-US", "en"])) {
    fails.push("languages is not [en-US, en]: " + JSON.stringify(navigator.languages));
  }
  if (Object.getOwnPropertyDescriptor(navigator, "languages")) {
    fails.push("languages is an own property on navigator (the hide itself is detectable)");
  }
  if (!window.chrome || typeof window.chrome !== "object") {
    fails.push("window.chrome is missing");
  } else {
    if (!window.chrome.runtime) fails.push("window.chrome.runtime is missing");
    if (!window.chrome.app) fails.push("window.chrome.app is missing");
    const desc = Object.getOwnPropertyDescriptor(window, "chrome");
    if (!desc || !("value" in desc)) {
      fails.push("window.chrome is an accessor, not a data property like real Chrome");
    }
  }
  return fails;
})()`;

// Run the relay's stealth scripts in the headless mock, then run the
// detector. Returns the detector's failure list as a plain (Node
// realm) array — the vm returns its own realm's Array, which
// assert.deepEqual treats as a different prototype.
function detectWithScripts(scriptSources) {
  const { ctx } = makeHeadlessEnv();
  for (const src of scriptSources) vm.runInContext(src, ctx);
  return [...vm.runInContext(DETECTOR_SRC, ctx)];
}

before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome();
  relay = spawnRelay(PORT);
  await waitForHealth(`http://127.0.0.1:${PORT}`);
});

after(async () => {
  if (relay) relay.kill("SIGTERM");
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
  if (fake) await fake.close();
});

const BASE = `http://127.0.0.1:${PORT}`;

// Control: the mock, with no stealth scripts, leaks exactly the
// signals headless Chrome leaks. If this fails the mock is wrong,
// not the stealth.
test("control: the headless mock leaks webdriver, plugins, SwiftShader and no window.chrome", () => {
  const fails = detectWithScripts([]);
  assert.ok(fails.some((f) => f.startsWith("webdriver is not false")),
    `mock must leak webdriver: ${fails}`);
  assert.ok(fails.some((f) => f.startsWith("plugins is empty")),
    `mock must leak empty plugins: ${fails}`);
  assert.ok(fails.some((f) => f.startsWith("WebGL renderer leaks SwiftShader")),
    `mock must leak SwiftShader: ${fails}`);
  assert.ok(fails.some((f) => f.startsWith("window.chrome is missing")),
    `mock must leak missing window.chrome: ${fails}`);
});

// Row 55: the relay's stealth scripts, executed, must make the
// detector pass on a LOCAL (own-server) tab.
test("detector passes on a local tab after the relay's stealth scripts run", async () => {
  const known = new Set(fake.targets.keys());
  await createLocalSession(BASE, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  assert.ok(targetId, "a local target must exist");
  const scripts = stealthCalls(targetId).map((c) => c.params.source);
  assert.ok(scripts.length >= 1, "stealth scripts must be registered");
  const fails = detectWithScripts(scripts);
  assert.deepEqual(fails, [], `detector still leaks on a local tab: ${fails}`);
});

// Row 55: the same scripts must be registered — and pass the
// detector — on a REMOTE (Notte) tab. The bug exists on both paths,
// so the fix must cover both.
test("detector passes on a remote tab after the relay's stealth scripts run", async () => {
  const known = new Set(fake.targets.keys());
  await createRemoteSession(BASE, "https://example.com");
  const targetId = [...fake.targets.keys()].find((id) => !known.has(id));
  assert.ok(targetId, "a remote target must exist");
  const scripts = stealthCalls(targetId).map((c) => c.params.source);
  assert.ok(scripts.length >= 1, "stealth scripts must be registered on a remote tab");
  const fails = detectWithScripts(scripts);
  assert.deepEqual(fails, [], `detector still leaks on a remote tab: ${fails}`);
});

// Row 55: navigator.userAgentData (Client Hints) is a separate
// surface from the UA string — without metadata it still reports the
// real headless browser's brands. The UA override must carry metadata
// consistent with the desktop UA (same major version, Linux, not
// mobile), on both paths.
test("UA override carries userAgentMetadata consistent with the desktop UA", async () => {
  const known = new Set(fake.targets.keys());
  await createLocalSession(BASE, "https://example.com");
  const localId = [...fake.targets.keys()].find((id) => !known.has(id));
  const localUa = uaOverrideCall(localId);
  assert.ok(localUa, "UA override must be sent on a local tab");
  assert.ok(!localUa.params.userAgent.includes("HeadlessChrome"));
  const localMeta = localUa.params.userAgentMetadata;
  assert.ok(localMeta, "userAgentMetadata must be sent on a local tab");
  assert.equal(localMeta.platform, "Linux");
  assert.equal(localMeta.mobile, false);
  assert.ok(Array.isArray(localMeta.brands) && localMeta.brands.length >= 2);
  assert.ok(localMeta.brands.some((b) => b.brand === "Google Chrome"
    && b.version === "158"),
    `Google Chrome brand must match the UA major version: ${JSON.stringify(localMeta.brands)}`);

  const known2 = new Set(fake.targets.keys());
  await createRemoteSession(BASE, "https://example.com");
  const remoteId = [...fake.targets.keys()].find((id) => !known2.has(id));
  const remoteUa = uaOverrideCall(remoteId);
  assert.ok(remoteUa, "UA override must be sent on a remote tab");
  assert.ok(remoteUa.params.userAgentMetadata,
    "userAgentMetadata must be sent on a remote tab");
  assert.equal(remoteUa.params.userAgentMetadata.platform, "Linux");
  assert.equal(remoteUa.params.userAgentMetadata.mobile, false);
});

// All stealth scripts are registered before the tab navigates
// anywhere, on both paths — a detector page must never see the tab
// before the stealth is in place.
test("stealth scripts are registered before the first navigation on both paths", async () => {
  const known = new Set(fake.targets.keys());
  await createLocalSession(BASE, "https://example.com");
  const localId = [...fake.targets.keys()].find((id) => !known.has(id));
  const localCalls = fake.calls.filter((c) => c.target === localId);
  const localFirstNav = localCalls.findIndex((c) => c.method === "Page.navigate");
  const localScripts = localCalls.filter((c) =>
    c.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.ok(localScripts.length >= 1);
  for (const s of localScripts) {
    assert.ok(localCalls.indexOf(s) < localFirstNav,
      "a local stealth script was registered after the first navigation");
  }

  const known2 = new Set(fake.targets.keys());
  await createRemoteSession(BASE, "https://example.com");
  const remoteId = [...fake.targets.keys()].find((id) => !known2.has(id));
  const remoteCalls = fake.calls.filter((c) => c.target === remoteId);
  const remoteFirstNav = remoteCalls.findIndex((c) => c.method === "Page.navigate");
  const remoteScripts = remoteCalls.filter((c) =>
    c.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.ok(remoteScripts.length >= 1);
  for (const s of remoteScripts) {
    assert.ok(remoteCalls.indexOf(s) < remoteFirstNav,
      "a remote stealth script was registered after the first navigation");
  }
});


// Row 73: Runtime.enable is a known CDP automation tell
// (isAutomatedWithCDP) and nothing listens for Runtime events, so
// it must never be sent — on either path. The timezone override
// defaults to America/New_York on LOCAL tabs (matching the
// server/IP location; UTC vs an Ohio IP was flagged live) and is
// NOT forced onto remote tabs, whose proxy country varies.
test("row 73: no Runtime.enable anywhere; timezone default local-only", async () => {
  const known = new Set(fake.targets.keys());
  await createLocalSession(BASE, "https://example.com");
  const localId = [...fake.targets.keys()].find((id) => !known.has(id));
  const known2 = new Set(fake.targets.keys());
  await createRemoteSession(BASE, "https://example.com");
  const remoteId = [...fake.targets.keys()].find((id) => !known2.has(id));
  assert.ok(!fake.calls.some((c) => c.method === "Runtime.enable"),
    "Runtime.enable must never be sent");
  const localTz = fake.calls.find((c) => c.target === localId
    && c.method === "Emulation.setTimezoneOverride");
  assert.ok(localTz, "timezone override must be sent on a local tab");
  assert.equal(localTz.params.timezoneId, "America/New_York");
  assert.ok(!fake.calls.some((c) => c.target === remoteId
    && c.method === "Emulation.setTimezoneOverride"),
    "timezone override must not be forced on a remote tab");
});

// Row 73: a headed tab that already looks like real desktop
// Chrome (live shape: desktop UA, webdriver false, real plugins,
// real window.chrome, 1920x1080 screen, outer taller than inner)
// must receive NO UA override and NO injected scripts — the lies
// are themselves detectable. Its real window is calibrated to an
// exact 1280x900 viewport instead of the metrics override
// (outer == inner is a tell), while the timezone still applies.
test("row 73: real headed Chrome gets no lies, natural geometry", async () => {
  fake.setBrowserProbe({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      + "(KHTML, like Gecko) Chrome/158.0.8127.107 Safari/537.36",
    webdriver: false, plugins: 5, chromeRuntime: true,
    languages: ["en-US", "en"],
  });
  fake.setGeometry({
    innerWidth: 1280, innerHeight: 813,
    outerWidth: 1280, outerHeight: 900,
    screenWidth: 1920, screenHeight: 1080,
    availWidth: 1920, availHeight: 1080, devicePixelRatio: 1,
  });
  try {
    const known = new Set(fake.targets.keys());
    await createLocalSession(BASE, "https://example.com");
    const localId = [...fake.targets.keys()].find((id) => !known.has(id));
    const calls = fake.calls.filter((c) => c.target === localId);
    assert.ok(!calls.some((c) => c.method === "Emulation.setUserAgentOverride"),
      "no UA override on a real desktop tab");
    assert.ok(!calls.some((c) =>
      c.method === "Page.addScriptToEvaluateOnNewDocument"),
      "no stealth scripts on a real desktop tab");
    assert.ok(calls.some((c) => c.method === "Emulation.setTimezoneOverride"),
      "timezone override still applies on a real desktop tab");
    assert.ok(fake.calls.some((c) => c.method === "Browser.setWindowBounds"),
      "the real window must be calibrated");
    assert.ok(!calls.some((c) =>
      c.method === "Emulation.setDeviceMetricsOverride"),
      "no metrics override when geometry is natural");
  } finally {
    fake.resetProbeAndGeometry();
  }
});

// Row 73: if the real window cannot be calibrated to exactly
// 1280x900, the metrics override fallback still runs — the
// input/zoom mapping must never break for geometry coherence.
test("row 73: uncalibratable window falls back to metrics override", async () => {
  fake.setBrowserProbe({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      + "(KHTML, like Gecko) Chrome/158.0.8127.107 Safari/537.36",
    webdriver: false, plugins: 5, chromeRuntime: true,
    languages: ["en-US", "en"],
  });
  fake.setGeometry({
    innerWidth: 1280, innerHeight: 813,
    outerWidth: 1280, outerHeight: 900,
    screenWidth: 1920, screenHeight: 1080,
    availWidth: 1920, availHeight: 1080, devicePixelRatio: 1,
  });
  fake.setWindowResizeStuck(true);
  try {
    const known = new Set(fake.targets.keys());
    await createLocalSession(BASE, "https://example.com");
    const localId = [...fake.targets.keys()].find((id) => !known.has(id));
    const calls = fake.calls.filter((c) => c.target === localId);
    const metrics = calls.find((c) =>
      c.method === "Emulation.setDeviceMetricsOverride");
    assert.ok(metrics, "metrics override fallback must run");
    assert.equal(metrics.params.width, 1280);
    assert.equal(metrics.params.height, 900);
  } finally {
    fake.resetProbeAndGeometry();
  }
});
