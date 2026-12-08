// Row 24: SIGTERM used to exit the relay at once, dropping sessions
// without telling anyone — viewers kept showing a live browser.
// Now the relay shuts down gracefully: it closes every session
// (viewers get "browser-closed"), stops Chrome, then exits 0.
// Runs against a real relay process backed by the fake Chrome in
// ./fake-chrome.mjs. Run with `npm test`.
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
const PORT = 18773;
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

async function waitFor(predicate, timeoutMs = 5000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("condition not met in time");
}

before(async () => {
  // The sandbox DNS maps every public hostname to 198.18/15 (its
  // egress NAT range), which the SSRF guard now correctly blocks
  // (row 13) — so the relay resolves through the fake DNS, which
  // answers example.com / google.com with public addresses. The
  // spawned relay inherits it through process.env (see fake-dns.mjs).
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
  fake = await startFakeChrome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-shutdown-"));
  relay = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(PORT),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PORT: String(fake.port),
      CHROME_PROFILE: path.join(dir, "profile"),
      SCREENCAST_STALL_MS: "60000",
      SCREENCAST_IDLE_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relay.stdout.resume();
  relay.stderr.resume();
  await waitForHealth(`http://127.0.0.1:${PORT}`);
});

after(async () => {
  if (relay) relay.kill("SIGTERM");
  if (fake) await fake.close();
  if (dns) await dns.close();
  delete process.env.SSRF_DNS_SERVERS;
});

const BASE = `http://127.0.0.1:${PORT}`;

test("row 24: SIGTERM tells the viewer, closes the session, and exits 0", async () => {
  const res = await fetch(`${BASE}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url: "https://example.com" }),
  });
  assert.equal(res.status, 200, `create session: ${res.status}`);
  const created = await res.json();
  const ws = new WebSocket(
    `${BASE.replace("http://", "ws://")}/ws?s=${created.session_id}&t=${created.token}`);
  const messages = [];
  ws.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
  });
  await waitFor(() => messages.find((m) => m.type === "state"));
  const exited = new Promise((resolve) => {
    relay.once("exit", (code, signal) => resolve({ code, signal }));
  });
  relay.kill("SIGTERM");
  // The viewer is told before the process goes away.
  await waitFor(() => messages.find((m) => m.type === "browser-closed"));
  // And the process exits cleanly, promptly, on its own.
  const { code, signal } = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error("relay did not exit after SIGTERM")), 8000)),
  ]);
  assert.equal(signal, null, "the relay exits by itself, it is not killed");
  assert.equal(code, 0);
  relay = null; // already gone; after() must not kill it again
  ws.close();
});
