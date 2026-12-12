// Row 46 + row 47 tests for the relay: a remote tab is forced to
// the 1280x900 viewport (so taps land where the finger points), and
// Google's "unusual traffic" (/sorry/) page is flagged bot_check in
// the session state (so the agent can suggest a fresh session in
// another country). Runs against a real relay process backed by the
// fake Chrome in ./fake-chrome.mjs — no real browser and no Notte
// account are needed. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeChrome } from "./fake-chrome.mjs";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18753;
const SECRET = "test-secret-1234567890";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-viewport-"));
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
      NOTTE_KEEPALIVE_MS: "200",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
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

async function getSession(base, id) {
  const res = await fetch(`${base}/sessions/${id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

function targetCalls(targetId) {
  return fake.calls.filter((c) => c.target === targetId
    && !c.method.startsWith("Target."));
}

before(async () => {
  // The sandbox DNS maps every public hostname to 198.18/15 (its
  // egress NAT range), which the SSRF guard now correctly blocks
  // (row 13) — so the relays resolve through the fake DNS, which
  // answers example.com / google.com with public addresses. The
  // spawned relays inherit it through process.env (see fake-dns.mjs).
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

// Row 46: a Notte Chrome opens at its own viewport (observed
// 1365x681), but the whole input path assumes 1280x900 — so the
// relay forces every remote tab to exactly 1280x900, before the
// first navigation, and the frame is always 720x506.
test("a remote tab is forced to the 1280x900 viewport before navigating", async () => {
  // Row 80: Notte's real opening geometry (live 2026-12-12).
  fake.setGeometry({
    innerWidth: 1365, innerHeight: 681,
    outerWidth: 1381, outerHeight: 776,
    screenWidth: 1920, screenHeight: 1080,
    availWidth: 1920, availHeight: 1080, devicePixelRatio: 1,
  });
  try {
    const known = new Set(fake.targets.keys());
    const created = await createRemoteSession(BASE, "https://example.com");
    const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
    assert.ok(tabId, "a remote target must exist");
    const calls = targetCalls(tabId);
    const metrics = calls.find((c) =>
      c.method === "Emulation.setDeviceMetricsOverride");
    assert.ok(metrics, "viewport override must be sent on a remote tab");
    // Row 80 ROOT CAUSE: NO screenWidth/screenHeight on a remote
    // tab — Notte rejects the whole override when they ride along
    // ("custom display ... unsupported", live), which left the tab
    // at 1365x681 and scaled every tap's y by 900/681.
    assert.deepEqual(metrics.params,
      { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const firstNav = calls.findIndex((c) => c.method === "Page.navigate");
    assert.ok(calls.findIndex((c) =>
      c.method === "Emulation.setDeviceMetricsOverride") < firstNav,
      "the override must come before the first navigation");
    // Verified, not assumed: the session reports the measured
    // 1280x900 viewport after the override.
    assert.equal(created.viewport_width, 1280);
    assert.equal(created.viewport_height, 900);
    const sess = await getSession(BASE, created.session_id);
    assert.equal(sess.viewport_width, 1280);
    assert.equal(sess.viewport_height, 900);
  } finally {
    fake.resetProbeAndGeometry();
  }
});

// Row 80: a Notte session started with viewport_width/height
// 1280/900 already has the right viewport — no override is sent
// at all (the geometry change is itself a tell).
test("a remote tab already at 1280x900 gets no override", async () => {
  fake.setGeometry({
    innerWidth: 1280, innerHeight: 900,
    outerWidth: 1296, outerHeight: 995,
    screenWidth: 1920, screenHeight: 1080,
    availWidth: 1920, availHeight: 1080, devicePixelRatio: 1,
  });
  try {
    const known = new Set(fake.targets.keys());
    const created = await createRemoteSession(BASE, "https://example.com");
    const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
    const calls = targetCalls(tabId);
    assert.ok(!calls.some((c) =>
      c.method === "Emulation.setDeviceMetricsOverride"),
      "no override when the viewport is already 1280x900");
    assert.equal(created.viewport_width, 1280);
    assert.equal(created.viewport_height, 900);
  } finally {
    fake.resetProbeAndGeometry();
  }
});

// Row 80 fallback: if an override is ever refused again, the tab
// keeps its MEASURED viewport and the session reports it, so the
// WebApp + relay map touches through 1365x681 exactly instead of
// silently scaling y by 900/681.
test("a refused override leaves the measured viewport in charge", async () => {
  fake.setGeometry({
    innerWidth: 1365, innerHeight: 681,
    outerWidth: 1381, outerHeight: 776,
    screenWidth: 1920, screenHeight: 1080,
    availWidth: 1920, availHeight: 1080, devicePixelRatio: 1,
  });
  fake.setMetricsOverrideReject(true);
  try {
    const created = await createRemoteSession(BASE, "https://example.com");
    assert.equal(created.viewport_width, 1365);
    assert.equal(created.viewport_height, 681);
    const sess = await getSession(BASE, created.session_id);
    assert.equal(sess.viewport_width, 1365);
    assert.equal(sess.viewport_height, 681);
  } finally {
    fake.resetProbeAndGeometry();
  }
});

// Row 47: Google's "unusual traffic" page lives at /sorry/ on a
// Google host. A tab there is flagged bot_check in the session GET
// response and in its tab entry; a normal page is not flagged.
test("a Google sorry page is flagged bot_check, a normal page is not", async () => {
  const sorry = await createRemoteSession(BASE,
    "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dipin.io");
  const sorrySession = await getSession(BASE, sorry.session_id);
  assert.equal(sorrySession.bot_check, true,
    "the sorry page must be flagged bot_check");
  const sorryTab = sorrySession.tabs.find((t) => t.active);
  assert.ok(sorryTab && sorryTab.botCheck,
    "the active tab entry must carry botCheck");

  const normal = await createRemoteSession(BASE, "https://example.com");
  const normalSession = await getSession(BASE, normal.session_id);
  assert.equal(normalSession.bot_check, false,
    "a normal page must not be flagged bot_check");
});

// The matcher needs a Google host AND the /sorry/ path: the same
// path on another host, and a normal Google search URL, are not it.
test("the bot-check matcher needs a Google host and the /sorry/ path", async () => {
  const otherHost = await createRemoteSession(BASE,
    "https://example.com/sorry/index");
  const otherSession = await getSession(BASE, otherHost.session_id);
  assert.equal(otherSession.bot_check, false,
    "/sorry/ on a non-Google host must not be flagged");

  const search = await createRemoteSession(BASE,
    "https://www.google.com/search?q=ipin.io");
  const searchSession = await getSession(BASE, search.session_id);
  assert.equal(searchSession.bot_check, false,
    "a normal Google search must not be flagged");
});
