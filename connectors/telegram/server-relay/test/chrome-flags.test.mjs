// Row 8: Chrome used to always launch with --no-sandbox, even though
// the relay service runs as a normal user (ubuntu) and does not need
// it. Now --no-sandbox is only added when the relay itself runs as
// root (Chrome refuses to start as root with the sandbox on), and
// CHROME_NO_SANDBOX=0 forces it off (CHROME_NO_SANDBOX=1 forces it
// on). The test proves it with a recorder script as CHROME_BIN: it
// writes Chrome's argv to a file instead of starting a browser. Run
// with `npm test`.
//
// The default behaviour depends on the runner's UID, so the test
// asserts the flag MATCHES the UID instead of assuming root: it
// passes both as root and as a non-root user (GitHub Actions runs
// UID 1001 — the old test asserted getuid() === 0 and failed CI
// on every run while passing locally as root).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const SECRET = "test-secret-1234567890";

const relays = [];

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

async function waitForFile(file, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = fs.readFileSync(file, "utf8");
      if (content.length > 0) return content;
    } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`recorder file ${file} never appeared`);
}

// A relay whose "Chrome" is a recorder script: it writes its argv to
// a file and sleeps, so the test can read the flags Chrome would
// have been launched with. CHROME_PORT points at a dead port, so the
// relay really tries to spawn Chrome (instead of reusing one).
function spawnRelay(port, chromePort, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-flags-"));
  const argvFile = path.join(dir, "argv.txt");
  const recorder = path.join(dir, "chrome-recorder.sh");
  fs.writeFileSync(recorder,
    `#!/bin/sh\necho "$@" > ${argvFile}\nsleep 30\n`);
  fs.chmodSync(recorder, 0o755);
  const child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: recorder,
      CHROME_PORT: String(chromePort),
      CHROME_PROFILE: path.join(dir, "profile"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  relays.push(child);
  return argvFile;
}

after(() => {
  for (const relay of relays) relay.kill("SIGTERM");
});

function fireSessionCreate(base) {
  // Not awaited: creating a session spawns Chrome (the recorder)
  // and then waits up to 20s for a DevTools port that never answers.
  // The test only needs the argv file the recorder wrote.
  // A literal public IP passes the SSRF guard with no DNS involved.
  void fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url: "http://93.184.216.34/" }),
  }).catch(() => {});
}

test("row 8: by default, --no-sandbox follows the runner's UID", async () => {
  const isRoot = typeof process.getuid === "function"
    && process.getuid() === 0;
  const port = 18771;
  const argvFile = spawnRelay(port, 18991, {});
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  if (isRoot) {
    assert.match(argv, /(^|\s)--no-sandbox(\s|$)/,
      "as root Chrome must launch with --no-sandbox");
  } else {
    assert.doesNotMatch(argv, /--no-sandbox/,
      "as a non-root user Chrome must launch with the sandbox on");
  }
  // The rest of the flags are untouched.
  assert.match(argv, /--headless=new/);
  assert.match(argv, /--remote-debugging-port=18991/);
});

test("row 8: CHROME_NO_SANDBOX=1 forces --no-sandbox even as non-root", async () => {
  const port = 18773;
  const argvFile = spawnRelay(port, 18993, { CHROME_NO_SANDBOX: "1" });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.match(argv, /(^|\s)--no-sandbox(\s|$)/);
  assert.match(argv, /--headless=new/);
  assert.match(argv, /--remote-debugging-port=18993/);
});

test("row 8: CHROME_NO_SANDBOX=0 launches Chrome with the sandbox on", async () => {
  const port = 18772;
  const argvFile = spawnRelay(port, 18992, { CHROME_NO_SANDBOX: "0" });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.doesNotMatch(argv, /--no-sandbox/);
  assert.match(argv, /--headless=new/);
  assert.match(argv, /--remote-debugging-port=18992/);
});
