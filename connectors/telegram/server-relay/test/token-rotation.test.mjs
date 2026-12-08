// Token-rotation tests for the relay: a rotated token must close the
// open viewers that hold the old token, and the heartbeat must re-check
// token expiry on open sockets (the connect-time check alone leaves a
// leaked token alive until the socket drops). Runs against real relay
// processes backed by the fake Chrome in ./fake-chrome.mjs, so no real
// browser is needed. Run with `npm test`.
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
const PORT_A = 18731; // rotation tests: default 2h TTL
const PORT_B = 18732; // expiry tests: 600ms TTL, 200ms heartbeat
const SECRET = "test-secret-1234567890";

let fake = null;
let dns = null;
let relayA = null;
let relayB = null;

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-rotation-"));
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
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function createSession(base, url) {
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(url ? { url } : {}),
  });
  assert.equal(res.status, 200, `create session: ${res.status}`);
  return res.json();
}

function wsUrl(base, sessionId, token) {
  return `${base.replace("http://", "ws://")}/ws?s=${sessionId}&t=${token}`;
}

function connectViewer(base, sessionId, token) {
  const ws = new WebSocket(wsUrl(base, sessionId, token));
  const opened = new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const closed = new Promise((resolve) => {
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  return { ws, opened, closed };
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
  relayA = spawnRelay(PORT_A, {});
  relayB = spawnRelay(PORT_B, {
    TOKEN_TTL_MS: "1500",
    WS_HEARTBEAT_MS: "200",
  });
  await waitForHealth(`http://127.0.0.1:${PORT_A}`);
  await waitForHealth(`http://127.0.0.1:${PORT_B}`);
});

after(async () => {
  if (relayA) relayA.kill("SIGTERM");
  if (relayB) relayB.kill("SIGTERM");
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
  if (fake) await fake.close();
});

const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;

// A leaked token must die at rotation, not when its socket happens to
// drop: refresh-token closes every open viewer of the session with
// 4401, the code the WebApp treats as terminal ("reopen from the bot"
// — no reconnect loop). The fresh token still connects, so a
// legitimate rotation does not lock the owner out.
test("refresh-token closes open viewers with 4401 and the fresh token works", async () => {
  const created = await createSession(BASE_A, "https://example.com");
  const viewer = connectViewer(BASE_A, created.session_id, created.token);
  await viewer.opened;

  const res = await fetch(`${BASE_A}/sessions/${created.session_id}/refresh-token`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  const refreshed = await res.json();
  assert.notEqual(refreshed.token, created.token);

  const { code } = await Promise.race([
    viewer.closed,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error("viewer was not closed by refresh-token")), 5000)),
  ]);
  assert.equal(code, 4401);

  // The fresh token connects fine.
  const fresh = connectViewer(BASE_A, created.session_id, refreshed.token);
  await fresh.opened;
  fresh.ws.close();

  // The old token is dead at connect time too.
  const stale = connectViewer(BASE_A, created.session_id, created.token);
  const staleClose = await Promise.race([
    stale.closed,
    new Promise((r) => setTimeout(() => r({ code: "timeout" }), 5000)),
  ]);
  assert.equal(staleClose.code, 4401);
});

// The heartbeat used to check only liveness (ping/pong): a token that
// expired while its socket was open kept streaming. Now the heartbeat
// re-checks expiry and closes the socket with 4401 — while a viewer
// still inside its TTL survives the same ticks untouched.
test("heartbeat closes a viewer whose token expired and leaves a fresh one open", async () => {
  const created = await createSession(BASE_B, "https://example.com");
  const viewer = connectViewer(BASE_B, created.session_id, created.token);
  await viewer.opened;

  // Past at least two 200ms heartbeat ticks, still inside the 1500ms
  // TTL: the viewer must still be open.
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(viewer.ws.readyState, WebSocket.OPEN);

  // Past the TTL: the next heartbeat tick closes it with 4401.
  const { code } = await Promise.race([
    viewer.closed,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error("expired viewer was not closed by the heartbeat")), 5000)),
  ]);
  assert.equal(code, 4401);
});
