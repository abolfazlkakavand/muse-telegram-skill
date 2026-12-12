// Remote-CDP tests for the relay: a session created with cdp_url
// drives a Notte-style cloud browser (browser-level CDP WebSocket,
// flattened Target sessions) in the same WebApp as a local-Chrome
// session. Runs against a real relay process backed by the fake
// Chrome in ./fake-chrome.mjs, whose /devtools/browser endpoint
// speaks the Target domain with sessionIds — no real browser and no
// Notte account are needed. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startFakeChrome } from "./fake-chrome.mjs";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT_C = 18751; // remote tests: local cdp_url allowed, 200ms keepalive
const PORT_D = 18752; // cdp_url validation tests: no local exception
const SECRET = "test-secret-1234567890";

let fake = null;
let dns = null;
let relayC = null;
let relayD = null;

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

function spawnRelay(port, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-remote-"));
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
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function createSession(base, body) {
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body || {}),
  });
  return res;
}

async function createRemoteSession(base, url) {
  const res = await createSession(base,
    { url, cdp_url: fake.browserUrl });
  assert.equal(res.status, 200, `create remote session: ${res.status}`);
  const created = await res.json();
  assert.equal(created.remote, true);
  return created;
}

async function getSession(base, id) {
  const res = await fetch(`${base}/sessions/${id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

function connectViewer(base, sessionId, token) {
  const ws = new WebSocket(
    `${base.replace("http://", "ws://")}/ws?s=${sessionId}&t=${token}`);
  const messages = [];
  ws.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
  });
  return { ws, messages };
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("condition not met in time");
}

function targetCalls(targetId) {
  return fake.calls.filter((c) => c.target === targetId
    && !c.method.startsWith("Target."));
}

function keepaliveEvals(targetId) {
  return fake.calls.filter((c) => c.target === targetId
    && c.method === "Runtime.evaluate"
    && c.params && c.params.expression === "1").length;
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
  relayC = spawnRelay(PORT_C, {
    ALLOW_LOCAL_CDP_URL: "1",
    NOTTE_KEEPALIVE_MS: "200",
  });
  relayD = spawnRelay(PORT_D, {});
  await waitForHealth(`http://127.0.0.1:${PORT_C}`);
  await waitForHealth(`http://127.0.0.1:${PORT_D}`);
});

after(async () => {
  if (relayC) relayC.kill("SIGTERM");
  if (relayD) relayD.kill("SIGTERM");
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
  if (fake) await fake.close();
});

const BASE_C = `http://127.0.0.1:${PORT_C}`;
const BASE_D = `http://127.0.0.1:${PORT_D}`;

// A remote session drives the cloud browser through Target.* on one
// browser socket — it never spawns local Chrome and never creates a
// local tab — and every command for its target carries a sessionId.
test("remote session creation drives a Notte-style browser, not local Chrome", async () => {
  // Row 80: Notte's real opening geometry, so the viewport
  // override really runs (a tab already at 1280x900 gets none).
  fake.setGeometry({
    innerWidth: 1365, innerHeight: 681,
    outerWidth: 1381, outerHeight: 776,
    screenWidth: 1920, screenHeight: 1080,
    availWidth: 1920, availHeight: 1080, devicePixelRatio: 1,
  });
  const known = new Set(fake.targets.keys());
  const jsonNewBefore = fake.jsonNewCalls;
  const createBefore = fake.createTargetCalls;
  const attachBefore = fake.attachCalls;
  const created = await createRemoteSession(BASE_C, "https://example.com");
  const tabId = [...fake.targets.keys()].find((id) => !known.has(id));
  assert.ok(tabId, "a remote target must exist");
  assert.equal(fake.createTargetCalls, createBefore + 1);
  assert.equal(fake.attachCalls, attachBefore + 1);
  assert.equal(fake.jsonNewCalls, jsonNewBefore,
    "remote creation must not touch /json/new");
  const session = await getSession(BASE_C, created.session_id);
  assert.equal(session.url, "https://example.com");
  assert.equal(session.title, "Example Domain");
  assert.equal(session.remote, true);
  assert.equal(session.active_tab_id, tabId);
  // Every command for the target carried its flattened sessionId,
  // and no command arrived on the browser socket without one.
  const calls = targetCalls(tabId);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.ok(call.sessionId, `${call.method} must carry a sessionId`);
  }
  assert.equal(fake.unroutedTargetCalls, 0);
  // Stealth still applies on a remote tab, before the first navigate.
  const ua = calls.find((c) => c.method === "Emulation.setUserAgentOverride");
  assert.ok(ua, "UA override must be sent on a remote tab");
  assert.ok(ua.params.userAgent.includes("Chrome/158.0.0.0"));
  const script = calls.find((c) =>
    c.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.ok(script, "webdriver script must be registered on a remote tab");
  assert.ok(script.params.source.includes("webdriver"));
  // The extra stealth scripts (row 47): a window.chrome object and a
  // languages list, both plain desktop-Chrome facts, also registered
  // on a remote tab before the first navigate.
  const scripts = calls.filter((c) =>
    c.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.ok(scripts.some((c) => c.params.source.includes("window, 'chrome'")),
    "window.chrome stub must be registered on a remote tab");
  assert.ok(scripts.some((c) => c.params.source.includes("languages")),
    "languages override must be registered on a remote tab");
  // Row 46: the viewport is forced to exactly 1280x900 on a remote
  // tab too (a Notte Chrome opens at its own size, e.g. 1365x681, and
  // the whole input path assumes 1280x900 — taps land off-target).
  const metrics = calls.find((c) =>
    c.method === "Emulation.setDeviceMetricsOverride");
  assert.ok(metrics, "viewport override must be sent on a remote tab");
  // Row 80: NO screenWidth/screenHeight on a remote tab — Notte
  // rejects the whole override when they ride along (live).
  assert.deepEqual(metrics.params,
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const firstNav = calls.findIndex((c) => c.method === "Page.navigate");
  assert.ok(calls.findIndex((c) =>
    c.method === "Emulation.setUserAgentOverride") < firstNav);
  assert.ok(calls.findIndex((c) =>
    c.method === "Emulation.setDeviceMetricsOverride") < firstNav);
  // Fetch interception is on for the remote tab too.
  assert.ok(calls.some((c) => c.method === "Fetch.enable"));
  fake.resetProbeAndGeometry();
});

// The cdp_url is the relay's full control of a browser, so it is
// held to the same bar as a navigation target: wss:// to a public
// host only. Without the test-only local exception, loopback,
// private and non-wss URLs are refused with 400 before anything
// connects — and no remote target is created for them.
test("a remote cdp_url to a loopback, private or non-wss host is refused", async () => {
  const createBefore = fake.createTargetCalls;
  for (const cdpUrl of [
    `ws://127.0.0.1:${fake.port}/devtools/browser`, // plain ws, loopback
    "wss://127.0.0.1:1/x", // loopback over wss
    "wss://localhost:1/x", // localhost name
    "wss://192.168.1.1:1/x", // private address
    "wss://10.0.0.5:1/x", // private address
    "http://example.com/x", // not a websocket URL at all
    "ftp://example.com/x", // wrong scheme
  ]) {
    const res = await createSession(BASE_D, { cdp_url: cdpUrl });
    assert.equal(res.status, 400, `cdp_url ${cdpUrl} must be refused`);
  }
  const badType = await createSession(BASE_D, { cdp_url: 123 });
  assert.equal(badType.status, 400, "a non-string cdp_url must be refused");
  assert.equal(fake.createTargetCalls, createBefore,
    "refused cdp_urls must not create a remote target");
});

// The same WebApp drives a remote tab: navigation, screenshot and
// touch input over HTTP and the socket, and screencast frames routed
// back through the target's sessionId.
test("remote navigate, screenshot, input and screencast frames work", async () => {
  const created = await createRemoteSession(BASE_C, "https://example.com");
  const session = await getSession(BASE_C, created.session_id);
  const tabId = session.active_tab_id;
  const { ws, messages } = connectViewer(
    BASE_C, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  // A screencast frame emitted for this target arrives at the viewer
  // (the fake tags it with the target's sessionId; the relay routes
  // it to the right tab's handler).
  const framesBefore = messages.filter((m) => m.type === "frame").length;
  fake.emitFrame(tabId);
  await waitFor(() => messages.filter(
    (m) => m.type === "frame").length > framesBefore);
  // HTTP navigate + screenshot on the remote tab.
  const nav = await fetch(
    `${BASE_C}/sessions/${created.session_id}/navigate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: "https://www.google.com" }),
    });
  assert.equal(nav.status, 200);
  assert.equal((await nav.json()).url, "https://www.google.com");
  const shot = await fetch(
    `${BASE_C}/sessions/${created.session_id}/screenshot`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  assert.equal(shot.status, 200);
  assert.equal((await shot.json()).data, "AAAA");
  // Touch input from the viewer reaches the remote target.
  const touchBefore = fake.touchEvents.length;
  ws.send(JSON.stringify({ type: "touch", kind: "touchStart",
    points: [{ id: 1, x: 640, y: 450 }] }));
  await waitFor(() => fake.touchEvents.length > touchBefore);
  assert.deepEqual((({target, ...e}) => e)(fake.touchEvents[fake.touchEvents.length - 1]),
    { type: "touchStart", touchPoints: [{ x: 640, y: 450, id: 1 }] });
  // Every one of those calls carried the target's sessionId.
  for (const call of targetCalls(tabId)) {
    assert.ok(call.sessionId, `${call.method} must carry a sessionId`);
  }
  ws.close();
});

// Two tabs of one remote session share one browser socket: a frame
// for the inactive tab must never reach the viewer, and each tab's
// commands carry a different sessionId.
test("remote tabs share one browser socket and events never cross tabs", async () => {
  const created = await createRemoteSession(BASE_C, "https://example.com");
  const first = (await getSession(BASE_C, created.session_id)).active_tab_id;
  const { ws, messages } = connectViewer(
    BASE_C, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  ws.send(JSON.stringify({ type: "tab-new" }));
  const two = await waitFor(() => messages.find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 2));
  const second = two.tabs[1].id;
  assert.notEqual(second, first);
  // The two tabs have distinct flattened sessionIds.
  const firstSid = targetCalls(first)[0].sessionId;
  const secondSid = targetCalls(second)[0].sessionId;
  assert.ok(firstSid && secondSid && firstSid !== secondSid);
  // A frame for the inactive first tab never reaches the viewer.
  const framesBefore = messages.filter((m) => m.type === "frame").length;
  fake.emitFrame(first);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(messages.filter((m) => m.type === "frame").length, framesBefore);
  // A frame for the active second tab does arrive.
  fake.emitFrame(second);
  await waitFor(() => messages.filter(
    (m) => m.type === "frame").length > framesBefore);
  // Closing the first tab detaches its session and closes its target.
  const detachBefore = fake.detachCalls;
  const closeBefore = fake.closeTargetCalls;
  const mark = messages.length;
  ws.send(JSON.stringify({ type: "tab-close", tabId: first }));
  await waitFor(() => messages.slice(mark).find(
    (m) => m.type === "state" && m.tabs && m.tabs.length === 1));
  assert.equal(fake.detachCalls, detachBefore + 1);
  assert.equal(fake.closeTargetCalls, closeBefore + 1);
  assert.equal(fake.targets.has(first), false);
  ws.close();
});

// Closing a remote session detaches and closes its targets — but the
// remote (Notte) session itself is never stopped: the same browser
// endpoint still takes a new session afterwards, and the relay never
// sent any other browser-level command.
test("remote session close detaches the target but never stops the remote browser", async () => {
  const created = await createRemoteSession(BASE_C, "https://example.com");
  const tabId = (await getSession(BASE_C, created.session_id)).active_tab_id;
  const detachBefore = fake.detachCalls;
  const closeBefore = fake.closeTargetCalls;
  const res = await fetch(
    `${BASE_C}/sessions/${created.session_id}/close`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  assert.equal(res.status, 200);
  assert.equal(fake.detachCalls, detachBefore + 1);
  assert.equal(fake.closeTargetCalls, closeBefore + 1);
  assert.equal(fake.targets.has(tabId), false);
  const gone = await fetch(`${BASE_C}/sessions/${created.session_id}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(gone.status, 404);
  // The remote browser is still alive: a new session drives it.
  const again = await createRemoteSession(BASE_C, "https://example.com");
  assert.ok(again.session_id);
  // The relay's browser-level traffic is only the Target lifecycle:
  // create, attach, detach, close — plus setDiscoverTargets, which
  // only subscribes to target events so page-opened tabs are tracked
  // (and getTargets, which it never sends) — nothing that could stop
  // the remote session.
  const browserCalls = fake.calls.filter((c) => c.method.startsWith("Target."));
  for (const call of browserCalls) {
    assert.ok([
      "Target.createTarget", "Target.attachToTarget",
      "Target.detachFromTarget", "Target.closeTarget",
      "Target.setDiscoverTargets",
    ].includes(call.method), `unexpected browser-level call ${call.method}`);
  }
});

// The keepalive pings a remote tab from session creation, viewer or
// not: Notte's idle timer would otherwise kill the session in the
// gap before the owner opens the WebApp (black page), and again
// after a viewer leaves. It stops only when the session closes.
// A local session never gets the keepalive, viewer or not.
test("keepalive pings a remote tab from creation, viewer or not", async () => {
  const created = await createRemoteSession(BASE_C, "https://example.com");
  const tabId = (await getSession(BASE_C, created.session_id)).active_tab_id;
  // No viewer yet: the pings still flow from creation.
  await waitFor(() => keepaliveEvals(tabId) > 0);
  // A viewer connects: the pings keep flowing.
  const { ws, messages } = connectViewer(
    BASE_C, created.session_id, created.token);
  await waitFor(() => messages.find((m) => m.type === "state"));
  const withViewer = keepaliveEvals(tabId);
  await waitFor(() => keepaliveEvals(tabId) > withViewer);
  // The viewer leaves: the pings keep flowing (no viewer gate).
  ws.close();
  await new Promise((r) => setTimeout(r, 300));
  const afterLeave = keepaliveEvals(tabId);
  await waitFor(() => keepaliveEvals(tabId) > afterLeave);
  // Closing the session stops the pings.
  const res = await fetch(
    `${BASE_C}/sessions/${created.session_id}/close`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 600));
  const afterClose = keepaliveEvals(tabId);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(keepaliveEvals(tabId), afterClose);
  // A local session never gets the keepalive, viewer or not.
  const local = await createSession(BASE_C, { url: "https://example.com" });
  assert.equal(local.status, 200);
  const localCreated = await local.json();
  assert.equal(localCreated.remote, false);
  const localTab = (await getSession(BASE_C, localCreated.session_id)).active_tab_id;
  const localViewer = connectViewer(
    BASE_C, localCreated.session_id, localCreated.token);
  await waitFor(() => localViewer.messages.find((m) => m.type === "state"));
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(keepaliveEvals(localTab), 0);
  localViewer.ws.close();
});

// Local mode is unchanged on the same relay: a session without
// cdp_url still spawns its tab through /json/new and browses.
test("local mode still works on the same relay", async () => {
  const jsonNewBefore = fake.jsonNewCalls;
  const createBefore = fake.createTargetCalls;
  const res = await createSession(BASE_C, { url: "https://example.com" });
  assert.equal(res.status, 200);
  const created = await res.json();
  assert.equal(created.remote, false);
  assert.equal(fake.jsonNewCalls, jsonNewBefore + 1);
  assert.equal(fake.createTargetCalls, createBefore,
    "local creation must not touch the Target domain");
  const session = await getSession(BASE_C, created.session_id);
  assert.equal(session.url, "https://example.com");
  assert.equal(session.title, "Example Domain");
  assert.equal(session.remote, false);
  const shot = await fetch(
    `${BASE_C}/sessions/${created.session_id}/screenshot`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  assert.equal(shot.status, 200);
  assert.equal((await shot.json()).data, "AAAA");
});
