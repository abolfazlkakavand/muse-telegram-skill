// Row 54 readiness-wait tests for the relay: Notte hands a session
// back before its Chrome is ready, so POST /sessions waits (bounded)
// until the remote tab's document is complete before returning —
// the bot only says "open" once the browser can actually show a
// page. A slow boot never becomes an error: on timeout the session
// is still returned and the WebApp shows its "starting" state
// (see app-starting-state.test.mjs). Runs against a real relay
// process backed by the fake Chrome in ./fake-chrome.mjs:
// readyAfterMs makes its tabs start "loading" and only become
// "complete" after a delay, so the wait has something real to wait
// for. Run with `npm test`.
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
const SECRET = "test-secret-1234567890";

let dns = null;

before(async () => {
  // Same sandbox-DNS workaround as remote-cdp.test.mjs: the sandbox
  // maps public hostnames to 198.18/15, which the SSRF guard blocks
  // (row 13) — the relays resolve through the fake DNS instead.
  dns = await startFakeDns(PUBLIC_TEST_DNS);
  process.env.SSRF_DNS_SERVERS = dns.address;
});

after(async () => {
  await dns?.close();
});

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ready-"));
  const child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PORT: "9222",
      CHROME_PROFILE: path.join(dir, "profile"),
      SCREENCAST_STALL_MS: "60000",
      SCREENCAST_IDLE_MS: "60000",
      ALLOW_LOCAL_CDP_URL: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

// One fake Chrome + one relay for a test, torn down after it. The
// configs differ per test (ready vs slow-booting Chrome, default
// vs short readiness budget), so they cannot share one pair.
async function withPair(port, fakeOpts, relayEnv, fn) {
  const fake = await startFakeChrome(fakeOpts);
  const relay = spawnRelay(port, relayEnv);
  try {
    await waitForHealth(`http://127.0.0.1:${port}`);
    await fn(fake, `http://127.0.0.1:${port}`);
  } finally {
    relay.kill();
    await fake.close();
  }
}

function readyProbes(fake) {
  return fake.calls.filter((c) => c.method === "Runtime.evaluate"
    && c.params && typeof c.params.expression === "string"
    && c.params.expression.includes("readyState"));
}

async function createRemote(base, fake) {
  const started = Date.now();
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(
      { url: "https://example.com", cdp_url: fake.browserUrl }),
  });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200, `create remote session: ${res.status}`);
  const created = await res.json();
  assert.equal(created.remote, true);
  return { created, elapsed };
}

// A Chrome that is ready at once: the session comes back fast, and
// the relay still probed readiness before returning it.
test("a ready remote tab returns fast and was probed for readiness", async () => {
  await withPair(18761, {}, {}, async (fake, base) => {
    const { created, elapsed } = await createRemote(base, fake);
    assert.ok(elapsed < 5000,
      `a ready tab must not wait: took ${elapsed}ms`);
    assert.ok(readyProbes(fake).length >= 1,
      "the relay must probe the tab's readyState before returning");
    const state = await fetch(`${base}/sessions/${created.session_id}`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.equal(state.status, 200, "the session must be usable");
  });
});

// A Chrome that is still booting (tabs start "loading", complete
// after 1.5s): the create call waits for readiness instead of
// returning at once — but well under the full 10s budget, because
// it stops as soon as the tab is ready.
test("a booting remote tab is waited for, then returned once ready", async () => {
  await withPair(18762, { readyAfterMs: 1500 }, {}, async (fake, base) => {
    const { created, elapsed } = await createRemote(base, fake);
    assert.ok(elapsed >= 1200,
      `the create must wait for the booting tab: took ${elapsed}ms`);
    assert.ok(elapsed < 9000,
      `the wait must stop once ready, not run the full budget: ${elapsed}ms`);
    assert.ok(readyProbes(fake).length >= 2,
      "the relay must poll readiness while the tab is loading");
    const state = await fetch(`${base}/sessions/${created.session_id}`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.equal(state.status, 200, "the session must be usable");
  });
});

// A Chrome that never becomes ready: the wait is bounded (1s budget
// here) and the session is still returned — a slow boot is not an
// error; the WebApp's "starting" state covers the rest.
test("a tab that never becomes ready is still returned after the bounded wait", async () => {
  await withPair(18763, { readyAfterMs: 60000 },
    { REMOTE_READY_MS: "1000", REMOTE_READY_POLL_MS: "400" },
    async (fake, base) => {
      const { created, elapsed } = await createRemote(base, fake);
      assert.ok(elapsed >= 900,
        `the create must wait the budget out: took ${elapsed}ms`);
      assert.ok(elapsed < 6000,
        `the wait must be bounded, not hang: took ${elapsed}ms`);
      assert.ok(readyProbes(fake).length >= 1,
        "the relay must have probed readiness");
      const state = await fetch(`${base}/sessions/${created.session_id}`, {
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      assert.equal(state.status, 200,
        "the session must be returned even when the tab never readied");
    });
});
