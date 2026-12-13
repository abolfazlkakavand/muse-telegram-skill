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
  assert.equal(body.version, "3.9.12");
  assert.equal(body.chrome, false);
  // Row 18: /health is unauthenticated, so it reports no session
  // count — only liveness.
  assert.equal(body.sessions, undefined);
  assert.equal(typeof body.uptime_seconds, "number");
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
    // A literal public IP: it passes the SSRF guard with no DNS
    // involved (this relay has no fake DNS — the sandbox DNS maps
    // every hostname to the blocked 198.18/15 range), so the
    // request reaches the Chrome check and fails there.
    body: JSON.stringify({ url: "http://93.184.216.34/" }),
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

test("static files revalidate with ETag and ship gzipped", async () => {
  // Slow-open fix (2026-12-12): app.js was re-downloaded in full,
  // uncompressed, on every WebApp open behind the Telegram splash.
  const first = await fetch(`${BASE}/app/app.js`);
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag, "ETag present");
  await first.text();
  const again = await fetch(`${BASE}/app/app.js`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(again.status, 304);
  const gz = await fetch(`${BASE}/app/app.js`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  assert.match(await gz.text(), /WebSocket/);
  const page = await (await fetch(`${BASE}/app/`)).text();
  assert.match(page, /<script defer src="https:\/\/telegram\.org/);
  assert.match(page, /<script defer src="app\.js">/);
});

test("security headers are present on API and WebApp responses", async () => {
  for (const p of ["/health", "/app/"]) {
    const res = await fetch(`${BASE}${p}`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self' https:\/\/telegram\.org/);
    // Row 29: the WebApp only connects back to its own origin — no
    // external wss:/https: in connect-src.
    assert.match(csp, /connect-src 'self';/);
    assert.doesNotMatch(csp, /connect-src 'self' wss:/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.match(res.headers.get("permissions-policy") || "", /camera=\(\)/);
    // Plain local http must NOT send HSTS (it would be meaningless).
    assert.equal(res.headers.get("strict-transport-security"), null);
  }
});

test("direct TLS negotiates TLS 1.3 and sends HSTS", async () => {
  const { execFileSync } = await import("node:child_process");
  const https = await import("node:https");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-tls-"));
  const cert = path.join(dir, "cert.pem");
  const key = path.join(dir, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048",
    "-keyout", key, "-out", cert, "-days", "1", "-nodes",
    "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  const tlsPort = PORT + 1;
  const tlsChild = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(tlsPort),
      RELAY_SECRET: SECRET,
      RELAY_TLS_CERT: cert,
      RELAY_TLS_KEY: key,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PROFILE: path.join(dir, "profile"),
    },
    stdio: "ignore",
  });
  try {
    // Wait until the TLS relay answers (it may need a moment to start).
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        const probe = await new Promise((resolve, reject) => {
          const req = https.get({
            host: "127.0.0.1", port: tlsPort, path: "/health",
            rejectUnauthorized: false,
          }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
          req.on("error", reject);
          req.setTimeout(2000, () => reject(new Error("probe timeout")));
        });
        if (probe === 200) break;
      } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error("tls relay did not come up");
      await new Promise((r) => setTimeout(r, 300));
    }
    const { status, protocol, hsts } = await new Promise((resolve, reject) => {
      const req = https.get({
        host: "127.0.0.1", port: tlsPort, path: "/health",
        rejectUnauthorized: false,
      }, (res) => {
        // Capture the negotiated protocol here: res.socket is detached
        // (null) by the time the 'end' event fires.
        const protocol = res.socket ? res.socket.getProtocol() : null;
        res.resume();
        res.on("end", () => resolve({
          status: res.statusCode,
          protocol,
          hsts: res.headers["strict-transport-security"] || null,
        }));
      });
      req.on("error", reject);
      req.setTimeout(10000, () => reject(new Error("tls fetch timed out")));
    });
    assert.equal(status, 200);
    assert.equal(protocol, "TLSv1.3");
    assert.match(hsts || "", /max-age=31536000/);
  } finally {
    tlsChild.kill("SIGTERM");
  }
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

// Lockout tests run against their own relay instance (small limits) so
// they cannot lock out the shared test relay on 127.0.0.1.
async function spawnLockoutRelay(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-lockout-"));
  const proc = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      AUTH_MAX_FAILURES: "3",
      AUTH_WINDOW_MS: "60000",
      AUTH_LOCK_MS: "60000",
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PROFILE: path.join(dir, "profile"),
    },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("lockout relay did not come up");
    await new Promise((r) => setTimeout(r, 300));
  }
  return { proc, base };
}

test("repeated wrong secrets lock the IP out (HTTP 429)", async () => {
  const { proc, base } = await spawnLockoutRelay(PORT + 2);
  try {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${base}/sessions`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-secret" },
      });
      assert.equal(res.status, 401);
    }
    // Even the right secret is refused while locked out.
    const locked = await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.equal(locked.status, 429);
    assert.match(locked.headers.get("retry-after") || "", /^\d+$/);
    const body = await locked.json();
    assert.equal(body.error, "too_many_attempts");
  } finally {
    proc.kill("SIGTERM");
  }
});

test("a WebSocket from another site's Origin is refused (4403)", async () => {
  const code = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?s=nope&t=nope`, {
      origin: "https://evil.example.com",
    });
    ws.on("close", resolve);
    ws.on("error", () => { /* close follows */ });
    setTimeout(() => reject(new Error("ws did not close")), 5000);
  });
  assert.equal(code, 4403);
});

test("a WebSocket from the relay's own origin reaches the token check", async () => {
  const code = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?s=nope&t=nope`, {
      origin: `http://127.0.0.1:${PORT}`,
    });
    ws.on("close", resolve);
    ws.on("error", () => { /* close follows */ });
    setTimeout(() => reject(new Error("ws did not close")), 5000);
  });
  assert.equal(code, 4401); // not 4403: Origin passed, token failed
});

test("the relay refuses plain HTTP on a public interface", async () => {
  const proc = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "0.0.0.0",
      RELAY_PORT: String(PORT + 4),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
    },
    stdio: "ignore",
  });
  const code = await new Promise((resolve, reject) => {
    proc.on("exit", resolve);
    setTimeout(() => reject(new Error("relay did not exit")), 10000);
  });
  assert.notEqual(code, 0);
});
test("repeated bad WebSocket tokens lock the IP out (close 4429)", async () => {
  const { proc, base } = await spawnLockoutRelay(PORT + 3);
  try {
    const codes = [];
    for (let i = 0; i < 4; i++) {
      const code = await new Promise((resolve, reject) => {
        const ws = new WebSocket(
          base.replace("http://", "ws://") + "/ws?s=nope&t=nope");
        ws.on("close", resolve);
        ws.on("error", () => { /* close follows */ });
        setTimeout(() => reject(new Error("ws did not close")), 5000);
      });
      codes.push(code);
    }
    assert.deepEqual(codes.slice(0, 3), [4401, 4401, 4401]);
    assert.equal(codes[3], 4429);
  } finally {
    proc.kill("SIGTERM");
  }
});
