// CHROME_EXTERNAL=1: Chrome belongs to muse-chrome.service under the
// dedicated firewall user. If it is down, the relay must fail the
// session honestly and NEVER spawn a fallback Chrome as the relay
// user (that process would bypass the egress firewall).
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
let relay = null;
after(() => { if (relay) relay.kill("SIGTERM"); });

test("external Chrome down: session fails, no fallback spawn", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ext-"));
  const marker = path.join(dir, "spawned.txt");
  const recorder = path.join(dir, "chrome-recorder.sh");
  fs.writeFileSync(recorder, `#!/bin/sh\necho spawned > ${marker}\nsleep 30\n`);
  fs.chmodSync(recorder, 0o755);
  const port = 18791;
  relay = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(port),
      RELAY_SECRET: SECRET,
      CHROME_BIN: recorder,
      CHROME_PORT: "19991",
      CHROME_PROFILE: path.join(dir, "profile"),
      CHROME_EXTERNAL: "1",
      CHROME_EXTERNAL_WAIT_MS: "600",
      DISPLAY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relay.stdout.resume(); relay.stderr.resume();
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const res = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url: "http://93.184.216.34/" }),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, "chrome_unavailable");
  assert.equal(fs.existsSync(marker), false,
    "relay spawned a fallback Chrome outside the firewall user");
});
