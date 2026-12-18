// Module-boundary tests (language-exec stages 11+13): the relay
// was split into lib/ modules (stage 11) and converted to
// TypeScript sources in src/lib/ (stage 13), code moved not
// changed; lib/*.js is the generated output. Every module must
// load standalone (no listen, no timers started) and keep the exports
// the wiring in server.js and the sibling modules rely on.
// config.js refuses to load without a relay secret, so set one first.
process.env.RELAY_SECRET = process.env.RELAY_SECRET
  || "modules-test-secret-0123456789";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");

const EXPECTED = {
  "config.js": ["RELAY_HOST", "RELAY_PORT", "RELAY_SECRET", "RELAY_VERSION",
    "authLimiter", "tabViewport"],
  "util.js": ["sleep", "log", "safeEqual", "getClientIp", "isLoopbackAddr",
    "LOOPBACK_HOSTS"],
  "runtime-state.js": ["panelState", "downloads", "ensureDownloadBehavior",
    "SSRF_OPTS", "guardFinalUrl"],
  "guard.js": ["handleFetchPaused", "guardPageWebSocket"],
  "chrome.js": ["ensureChrome", "chromeVersion", "chromeMode",
    "chromeProc", "xvfbProc"],
  "cdp.js": ["Cdp", "cdpHttp", "assertSafeCdpUrl"],
  "stealth.js": ["probeBrowser", "applyStealth"],
  "session.js": ["sessions", "newToken", "createSession", "closeSession",
    "startSessionTimers"],
  "tabs.js": ["addTabForSession", "activateTab", "closeTab", "newTab",
    "activeTab", "stateMessage", "resolveAddress", "startTargetDiscovery"],
  "screencast.js": ["startScreencast", "stopScreencast", "broadcastState",
    "noteViewerInput", "scheduleFrameAck", "watchScreencast"],
  "page.js": ["refreshPageInfo", "refreshActive", "goHistory"],
  "zoom.js": ["readPageScale", "gestureZoom", "correctPinchScale",
    "resyncScale", "startScaleReconciler", "stopScaleReconciler"],
  "keyboard.js": ["KEY_CODES", "maybeShowKeyboard", "enqueueKeyboard",
    "applyKeyboardEdit", "applyComposition"],
  "http.js": ["createHttpServer"],
  "ws.js": ["attachWebSocket"],
  "types.js": [], // type-only module, no runtime exports
};

test("every relay module loads and keeps its boundary exports", async () => {
  for (const [file, names] of Object.entries(EXPECTED)) {
    const mod = await import(path.join(RELAY_DIR, "lib", file));
    for (const name of names) {
      assert.ok(name in mod, `lib/${file} must export ${name}`);
    }
  }
});

test("server entry stays thin (wiring only)", () => {
  // Stage 13: the source of truth is src/server.ts; server.js is
  // its generated output and must carry the GENERATED header.
  const src = fs.readFileSync(
    path.join(RELAY_DIR, "src", "server.ts"), "utf8");
  assert.ok(src.includes("createHttpServer()"));
  assert.ok(src.includes("attachWebSocket(server)"));
  assert.ok(src.includes("startSessionTimers()"));
  assert.ok(src.split("\n").length < 400,
    "the server entry must not grow back into the monolith");
  const generated = fs.readFileSync(
    path.join(RELAY_DIR, "server.js"), "utf8");
  assert.ok(generated.startsWith("// GENERATED from TypeScript source"));
});
