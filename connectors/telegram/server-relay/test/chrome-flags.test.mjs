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
    `#!/bin/sh\necho "$@" > ${argvFile}\necho "DISPLAY=$DISPLAY" >> ${argvFile}\necho "TZ=$TZ" >> ${argvFile}\necho "LIBGL_ALWAYS_SOFTWARE=$LIBGL_ALWAYS_SOFTWARE" >> ${argvFile}\necho "LP_NUM_THREADS=$LP_NUM_THREADS" >> ${argvFile}\nsleep 30\n`);
  fs.chmodSync(recorder, 0o755);
  const childEnv = {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: recorder,
      CHROME_PORT: String(chromePort),
      CHROME_PROFILE: path.join(dir, "profile"),
      // Row 72: headed is the default now, but whether Xvfb exists
      // depends on the runner — pin headless here so the row-8
      // assertions are deterministic; the row-72 tests below opt
      // back into headed explicitly. DISPLAY is cleared for the
      // same reason (a runner with a real display would go headed).
      CHROME_HEADED: "0",
      DISPLAY: "",
      // Row 73: deterministic timezone default regardless of runner.
      CHROME_TIMEZONE: "",
      TZ: "",
      ...extraEnv,
  };
  for (const [k, v] of Object.entries(childEnv)) {
    if (v === undefined) delete childEnv[k];
  }
  const child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: childEnv,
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

// Row 72: Google sign-in refuses headless Chrome ("This browser or
// app may not be secure"), so Chrome launches HEADED under a virtual
// display by default. A fake Xvfb (creates the display socket, then
// sleeps) proves the relay spawns it and launches Chrome headed
// with DISPLAY set; a missing Xvfb must fall back to headless so a
// server without the xvfb package keeps working.
test("row 72: headed by default — Xvfb spawned, no --headless, DISPLAY set", async () => {
  const port = 18774;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-xvfb-"));
  const fakeXvfb = path.join(dir, "Xvfb");
  // Unique display number so a real Xvfb on :99 cannot collide.
  const display = ":187";
  const xvfbArgvFile = path.join(dir, "xvfb-argv.txt");
  fs.writeFileSync(fakeXvfb,
    `#!/bin/sh\necho "$@" > ${xvfbArgvFile}\nmkdir -p /tmp/.X11-unix\ntouch /tmp/.X11-unix/X187\nsleep 30\n`);
  fs.chmodSync(fakeXvfb, 0o755);
  const argvFile = spawnRelay(port, 18994, {
    CHROME_HEADED: "1",
    CHROME_XVFB_BIN: fakeXvfb,
    CHROME_DISPLAY: display,
    LIBGL_ALWAYS_SOFTWARE: undefined,
    LP_NUM_THREADS: undefined,
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.doesNotMatch(argv, /--headless/);
  assert.match(argv, /--no-first-run/);
  assert.match(argv, /--window-size=1280,900/);
  assert.match(argv, new RegExp(`DISPLAY=${display}`));
  // Row 78: performance-first stock headed Chrome — no ANGLE flag
  // and no Mesa env pins by default (WebGL never came up live and
  // the stack pressured the 2-vCPU server). TZ still matches IP.
  assert.doesNotMatch(argv, /--use-angle=/);
  assert.doesNotMatch(argv, /enable-unsafe-swiftshader/);
  assert.match(argv, /TZ=America\/New_York/);
  assert.match(argv, /^LIBGL_ALWAYS_SOFTWARE=$/m);
  assert.match(argv, /^LP_NUM_THREADS=$/m);
  assert.match(argv, /--disable-gpu-compositing/);
  assert.match(argv, /--num-raster-threads=2/);
  // Row 76: headed Chrome reports webdriver=false by itself, so
  // the AutomationControlled flag is NOT passed headed (stock
  // launch); the headless fallback keeps it (asserted below).
  assert.doesNotMatch(argv, /AutomationControlled/);
  // Row 78: Xvfb is 1366x1024 (plausible desktop, 21% fewer
  // framebuffer pixels than 1680x1050, still contains the window).
  const xvfbArgv = await waitForFile(xvfbArgvFile);
  assert.match(xvfbArgv, /1366x1024x24/);
  try { fs.unlinkSync("/tmp/.X11-unix/X187"); } catch { /* ignore */ }
});

test("row 72: missing Xvfb falls back to headless, browser still launches", async () => {
  const port = 18775;
  const argvFile = spawnRelay(port, 18995, {
    CHROME_HEADED: "1",
    CHROME_XVFB_BIN: "/nonexistent/Xvfb",
    CHROME_DISPLAY: ":188",
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.match(argv, /--headless=new/);
  // Row 76: headless fallback keeps AutomationControlled (there
  // it is what stops navigator.webdriver reporting true).
  assert.match(argv, /--disable-blink-features=AutomationControlled/);
});

// Row 76/78: CHROME_ANGLE is the explicit one-variable WebGL A/B
// knob (stock default; gl-egl where GLX fails under Xvfb/Mesa).
test("row 76: CHROME_ANGLE=gl-egl reaches Chrome headed", async () => {
  const port = 18778;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-angle-"));
  const fakeXvfb = path.join(dir, "Xvfb");
  fs.writeFileSync(fakeXvfb,
    `#!/bin/sh\nmkdir -p /tmp/.X11-unix\ntouch /tmp/.X11-unix/X189\nsleep 30\n`);
  fs.chmodSync(fakeXvfb, 0o755);
  const argvFile = spawnRelay(port, 18998, {
    CHROME_HEADED: "1",
    CHROME_XVFB_BIN: fakeXvfb,
    CHROME_DISPLAY: ":189",
    CHROME_ANGLE: "gl-egl",
    LIBGL_ALWAYS_SOFTWARE: undefined,
    LP_NUM_THREADS: undefined,
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.match(argv, /--use-angle=gl-egl/);
  assert.match(argv, /LIBGL_ALWAYS_SOFTWARE=1/);
  assert.match(argv, /LP_NUM_THREADS=2/);
  assert.doesNotMatch(argv, /AutomationControlled/);
  try { fs.unlinkSync("/tmp/.X11-unix/X189"); } catch { /* ignore */ }
});

// Row 73: CHROME_TIMEZONE=off is the explicit escape hatch —
// Chrome inherits the server's own zone (no TZ injected).
test("row 73: CHROME_TIMEZONE=off injects no TZ", async () => {
  const port = 18776;
  const argvFile = spawnRelay(port, 18996, { CHROME_TIMEZONE: "off" });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.match(argv, /^TZ=$/m);
});

// Row 73: an operator zone (server elsewhere) wins over the
// America/New_York default.
test("row 73: CHROME_TIMEZONE=<zone> is passed as TZ", async () => {
  const port = 18777;
  const argvFile = spawnRelay(port, 18997,
    { CHROME_TIMEZONE: "Europe/Berlin" });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  fireSessionCreate(base);
  const argv = await waitForFile(argvFile);
  assert.match(argv, /TZ=Europe\/Berlin/);
});
