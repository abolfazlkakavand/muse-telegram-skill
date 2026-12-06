// Smoke test for the relay: auth, /health, static files, WebSocket auth.
// Needs no Chrome: session creation is expected to fail with 503 when
// Chrome is unavailable. Run with `npm test` after `npm install`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18711;
const SECRET = "test-secret-1234567890";
const BASE = `http://127.0.0.1:${PORT}`;

let child = null;

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("relay did not come up");
}

before(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-smoke-"));
  child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(PORT),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PROFILE: path.join(tmp, "profile"),
    },
    stdio: "ignore",
  });
  await waitForHealth();
});

after(() => {
  if (child) child.kill("SIGTERM");
});

test("health reports ok and chrome unavailable without Chrome", async () => {
  const res = await fetch(`${BASE}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.chrome, false);
  assert.equal(body.sessions, 0);
});

test("API without auth is rejected", async () => {
  const res = await fetch(`${BASE}/sessions`, { method: "POST" });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, "unauthorized");
});

test("API with a wrong secret is rejected", async () => {
  const res = await fetch(`${BASE}/sessions`, {
    method: "POST",
    headers: { Authorization: "Bearer wrong-secret" },
  });
  assert.equal(res.status, 401);
});

test("session creation fails cleanly when Chrome is unavailable", async () => {
  const res = await fetch(`${BASE}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url: "https://example.com" }),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, "chrome_unavailable");
});

test("unknown session is a 404", async () => {
  const res = await fetch(`${BASE}/sessions/nope`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 404);
});

test("WebApp page and client script are served", async () => {
  const page = await fetch(`${BASE}/app/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /مرورگر زنده/);
  const js = await fetch(`${BASE}/app/app.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /WebSocket/);
});

test("WebSocket without a valid token is refused", async () => {
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?s=nope&t=nope`);
    ws.on("close", (code) => {
      try {
        assert.equal(code, 4401);
        resolve();
      } catch (err) { reject(err); }
    });
    ws.on("error", () => { /* close follows */ });
    setTimeout(() => reject(new Error("ws did not close")), 5000);
  });
});

test("the relay refuses to start without a secret", async () => {
  const proc = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: { ...process.env, RELAY_SECRET: "" },
    stdio: "ignore",
  });
  const code = await new Promise((resolve) => proc.on("exit", resolve));
  assert.notEqual(code, 0);
});
