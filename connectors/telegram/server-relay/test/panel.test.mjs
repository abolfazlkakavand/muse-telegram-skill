// Mini-app dashboard (stage 6, item 17): lib/panel.js authorization
// plus the /panel HTTP routes on a real relay process (no Chrome
// needed — the panel never touches the browser).
//
// Auth under test: panel token (hash registered by the skill over
// the Bearer channel) + Telegram initData bound to the paired owner
// id, and — when TELEGRAM_INITDATA_SECRET_HEX is configured —
// Telegram's HMAC signature with a 1-hour replay window. Forged,
// expired, wrong-user and rotated-token requests must all fail.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  blankPanel, applyPanelPush, authorizePanel, panelTokenHash,
  requestPanelRefresh, panelRefreshStatus,
} from "../lib/panel.js";

const OWNER = 111222333;
const STRANGER = 999888777;
const TOKEN = "panel-token-for-tests-0123456789abcdef";
const BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const SECRET_HEX = crypto.createHmac("sha256", "WebAppData")
  .update(BOT_TOKEN, "utf8").digest("hex");

function buildInitData({ userId = OWNER,
                         authDate = Math.floor(Date.now() / 1000),
                         sign = true } = {}) {
  const params = new Map([
    ["auth_date", String(authDate)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: userId, first_name: "Owner" })],
  ]);
  const check = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = sign
    ? crypto.createHmac("sha256", Buffer.from(SECRET_HEX, "hex"))
        .update(check, "utf8").digest("hex")
    : "0".repeat(64);
  return new URLSearchParams([...params.entries(), ["hash", hash]]).toString();
}

// v3.9.27: the HMAC secret is mandatory — authorize with it by default.
const authorize = (panel, body, opts = {}) => authorizePanel(panel, body,
  { initDataSecretHex: SECRET_HEX, ...opts });

function pushedPanel(nowMs = Date.now()) {
  const panel = blankPanel();
  const r = applyPanelPush(panel, {
    owner_id: OWNER,
    snapshot: { skill_version: "3.8.0", alarms: [] },
    panel_token_hash: panelTokenHash(TOKEN),
    panel_token_expires_at: nowMs + 2 * 60 * 60 * 1000,
  }, nowMs);
  assert.equal(r.ok, true, JSON.stringify(r));
  return panel;
}

test("panel: owner with token + fresh initData is authorized", () => {
  const panel = pushedPanel();
  const v = authorize(panel,
    { init_data: buildInitData(), panel_token: TOKEN });
  assert.equal(v.ok, true);
  assert.equal(v.userId, OWNER);
});

test("panel: wrong token, missing token and missing initData fail", () => {
  const panel = pushedPanel();
  for (const body of [
    { init_data: buildInitData(), panel_token: "wrong-token" },
    { init_data: buildInitData() },
    { panel_token: TOKEN },
    { init_data: "", panel_token: TOKEN },
    null, "x", [],
  ]) {
    const v = authorize(panel, body);
    assert.equal(v.ok, false, JSON.stringify(body));
    assert.equal(v.status, 401);
  }
});

test("panel: a different Telegram user is rejected even with the token", () => {
  const panel = pushedPanel();
  const v = authorize(panel, {
    init_data: buildInitData({ userId: STRANGER }), panel_token: TOKEN });
  assert.equal(v.ok, false);
  // And when the operator pinned TELEGRAM_OWNER_ID to someone else,
  // the registered owner alone is not enough either.
  const v2 = authorize(panel,
    { init_data: buildInitData(), panel_token: TOKEN },
    { envOwnerId: String(STRANGER) });
  assert.equal(v2.ok, false);
});

test("panel: expired token and stale initData are rejected (replay window)", () => {
  const now = Date.now();
  const panel = pushedPanel(now);
  const later = now + 2 * 60 * 60 * 1000 + 1000;
  assert.equal(authorize(panel,
    { init_data: buildInitData({ authDate: Math.floor(later / 1000) }),
      panel_token: TOKEN }, { nowMs: later }).ok, false);
  const stale = buildInitData({
    authDate: Math.floor(now / 1000) - 3 * 60 * 60 });
  assert.equal(authorize(panel,
    { init_data: stale, panel_token: TOKEN }, { nowMs: now }).ok, false);
});

test("panel: with the initData secret configured, forged initData fails", () => {
  const panel = pushedPanel();
  const opts = { initDataSecretHex: SECRET_HEX };
  assert.equal(authorize(panel,
    { init_data: buildInitData(), panel_token: TOKEN }, opts).ok, true);
  // Forged signature (attacker knows the owner id, not the bot token).
  assert.equal(authorize(panel,
    { init_data: buildInitData({ sign: false }), panel_token: TOKEN },
    opts).ok, false);
  // Genuinely signed but older than the 1-hour signed window: replay
  // of a captured initData must not work while the token still lives.
  const old = buildInitData({
    authDate: Math.floor(Date.now() / 1000) - 90 * 60 });
  assert.equal(authorize(panel,
    { init_data: old, panel_token: TOKEN }, opts).ok, false);
  // Tampered user id breaks the signature.
  const tampered = buildInitData().replace("Owner", "Mallory");
  assert.equal(authorize(panel,
    { init_data: tampered, panel_token: TOKEN }, opts).ok, false);
});

test("panel: without the HMAC secret the panel fails closed", () => {
  const panel = pushedPanel();
  const body = { init_data: buildInitData(), panel_token: TOKEN };
  assert.equal(authorizePanel(panel, body).ok, false);
  assert.equal(authorizePanel(panel, body,
    { initDataSecretHex: "zz" }).ok, false);
  assert.equal(authorize(panel, body).ok, true);
});

test("panel: rotating the token retires the old one; refresh keeps it", () => {
  const panel = pushedPanel();
  // Periodic snapshot refresh without token fields keeps the token.
  assert.equal(applyPanelPush(panel,
    { owner_id: OWNER, snapshot: { skill_version: "3.8.0", n: 2 } }).ok,
    true);
  assert.equal(authorize(panel,
    { init_data: buildInitData(), panel_token: TOKEN }).ok, true);
  // A fresh /panel mint rotates: the old token dies at once.
  const fresh = "fresh-panel-token-0123456789abcdef00";
  assert.equal(applyPanelPush(panel, {
    owner_id: OWNER, snapshot: { skill_version: "3.8.0" },
    panel_token_hash: panelTokenHash(fresh),
    panel_token_expires_at: Date.now() + 60 * 60 * 1000 }).ok, true);
  assert.equal(authorize(panel,
    { init_data: buildInitData(), panel_token: TOKEN }).ok, false);
  assert.equal(authorize(panel,
    { init_data: buildInitData(), panel_token: fresh }).ok, true);
});

test("panel: push validation (shape, size, expiry, owner change)", () => {
  const panel = blankPanel();
  for (const body of [
    null, [], {},
    { owner_id: 0, snapshot: {} },
    { owner_id: "111", snapshot: {} },
    { owner_id: OWNER, snapshot: [] },
    { owner_id: OWNER, snapshot: { blob: "x".repeat(70 * 1024) } },
    { owner_id: OWNER, snapshot: {}, panel_token_hash: "zz" },
    { owner_id: OWNER, snapshot: {},
      panel_token_hash: panelTokenHash(TOKEN) },
    { owner_id: OWNER, snapshot: {},
      panel_token_hash: panelTokenHash(TOKEN),
      panel_token_expires_at: Date.now() - 1000 },
    { owner_id: OWNER, snapshot: {},
      panel_token_hash: panelTokenHash(TOKEN),
      panel_token_expires_at: Date.now() + 10 * 60 * 60 * 1000 },
  ]) {
    assert.equal(applyPanelPush(panel, body).ok, false,
                 JSON.stringify(body).slice(0, 80));
  }
  assert.equal(panel.snapshot, null);
  // Re-pair to a different owner without a fresh mint clears the token.
  const p2 = pushedPanel();
  assert.equal(applyPanelPush(p2,
    { owner_id: STRANGER, snapshot: {} }).ok, true);
  assert.equal(authorize(p2, {
    init_data: buildInitData({ userId: STRANGER }),
    panel_token: TOKEN }).ok, false);
});

test("panel: no snapshot yet is panel_not_ready, not unauthorized", () => {
  const v = authorize(blankPanel(),
    { init_data: buildInitData(), panel_token: TOKEN });
  assert.deepEqual([v.ok, v.status, v.error],
                   [false, 404, "panel_not_ready"]);
});

// --- HTTP routes on a real relay process ---------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(__dirname, "..");
const PORT = 18795;
const SECRET = "test-secret-1234567890";
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;

before(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-panel-"));
  child = spawn("node", ["server.js"], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(PORT),
      RELAY_SECRET: SECRET,
      CHROME_BIN: "definitely-not-a-real-browser",
      CHROME_PROFILE: path.join(tmp, "profile"),
      TELEGRAM_INITDATA_SECRET_HEX: SECRET_HEX,
      TELEGRAM_OWNER_ID: String(OWNER),
    },
    stdio: "ignore",
  });
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("relay did not come up");
    await new Promise((r) => setTimeout(r, 300));
  }
});

after(() => { if (child) child.kill("SIGTERM"); });

test("panel http: page and script are static, carry no data or secrets", async () => {
  const page = await fetch(`${BASE}/panel/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /پنل میوز/);
  assert.doesNotMatch(html, new RegExp(SECRET));
  const js = await fetch(`${BASE}/panel/panel.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /panel\/data/);
  // No other panel paths exist (unknown paths fall to the
  // Bearer-authenticated API and are refused without the secret).
  assert.equal((await fetch(`${BASE}/panel/nope`)).status, 401);
});

test("panel http: data before any push is 404 panel_not_ready", async () => {
  const res = await fetch(`${BASE}/panel/data`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ init_data: buildInitData(), panel_token: TOKEN }),
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "panel_not_ready");
});

test("panel http: snapshot push needs the relay secret", async () => {
  const body = JSON.stringify({
    owner_id: OWNER, snapshot: { skill_version: "3.8.0" },
    panel_token_hash: panelTokenHash(TOKEN),
    panel_token_expires_at: Date.now() + 60 * 60 * 1000 });
  const noAuth = await fetch(`${BASE}/panel/snapshot`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body });
  assert.equal(noAuth.status, 401);
  const ok = await fetch(`${BASE}/panel/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json",
               Authorization: `Bearer ${SECRET}` },
    body });
  assert.equal(ok.status, 200);
  const out = await ok.json();
  assert.equal(out.panel, true);
  assert.equal(out.version, "3.9.49");
});

test("panel http: refresh tap -> watchman status -> fresh snapshot -> data", async () => {
  const post = (path, payload, headers = {}) => fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload) });
  // Owner tap records a pending request.
  const tap = await post("/panel/refresh",
    { init_data: buildInitData(), panel_token: TOKEN });
  assert.equal(tap.status, 200);
  const tapBody = await tap.json();
  assert.equal(tapBody.ok, true);
  assert.ok(tapBody.requested_at);
  // Watchman status (relay secret) shows the pending tap.
  const status = await fetch(`${BASE}/panel/refresh-status`, {
    headers: { Authorization: `Bearer ${SECRET}` } });
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.pending, true);
  assert.equal(statusBody.refresh_seq, tapBody.refresh_seq);
  // Skill pushes a changed snapshot; data now returns it, newer
  // than the request, and pending clears.
  await new Promise((r) => setTimeout(r, 5));
  const push = await post("/panel/snapshot",
    { owner_id: OWNER, snapshot: { skill_version: "3.8.0", n: 99 } },
    { Authorization: `Bearer ${SECRET}` });
  assert.equal(push.status, 200);
  const data = await post("/panel/data",
    { init_data: buildInitData(), panel_token: TOKEN });
  const dataBody = await data.json();
  assert.equal(dataBody.snapshot.n, 99);
  assert.ok(Date.parse(dataBody.snapshot_at)
            > Date.parse(tapBody.requested_at));
  const after = await (await fetch(`${BASE}/panel/refresh-status`, {
    headers: { Authorization: `Bearer ${SECRET}` } })).json();
  assert.equal(after.pending, false);
});

test("panel http: owner reads the snapshot; stranger and bad token cannot", async () => {
  const post = (payload) => fetch(`${BASE}/panel/data`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload) });
  const good = await post({ init_data: buildInitData(), panel_token: TOKEN });
  assert.equal(good.status, 200);
  const data = await good.json();
  assert.equal(data.snapshot.skill_version, "3.8.0");
  assert.equal(data.relay_version, "3.9.49");
  assert.ok(data.snapshot_at);
  // The relay secret and the token hash never come back to the page.
  const raw = JSON.stringify(data);
  assert.doesNotMatch(raw, new RegExp(SECRET));
  assert.doesNotMatch(raw, new RegExp(panelTokenHash(TOKEN)));

  const stranger = await post({
    init_data: buildInitData({ userId: STRANGER }), panel_token: TOKEN });
  assert.equal(stranger.status, 401);
  const badToken = await post({
    init_data: buildInitData(), panel_token: "nope-nope-nope" });
  assert.equal(badToken.status, 401);
  const noInit = await post({ panel_token: TOKEN });
  assert.equal(noInit.status, 401);
});

test("panel ui: refresh feedback overlay + stale-latest guard ship in the static files", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const html = fs.readFileSync(
    path.join(here, "..", "public", "panel.html"), "utf8");
  const js = fs.readFileSync(
    path.join(here, "..", "public", "panel.js"), "utf8");
  // Centered checkmark overlay exists and is wired in the client.
  assert.match(html, /id="feedback"/);
  assert.match(html, /id="feedback-mark"/);
  assert.match(js, /showFeedback\(true, "به‌روز شد"/);
  assert.match(js, /showFeedback\(false,/);
  // A failed refresh keeps the previous data (hasData gate), and a
  // cached latest older than the installed version is never shown.
  assert.match(js, /isRefresh && hasData/);
  assert.match(js, /verCmp\(latest, current\) < 0/);
  assert.match(js, /ahead_of_cache/);
  // Snapshot strings still render via textContent only.
  assert.doesNotMatch(js, /\.innerHTML/);
  // No external assets beyond Telegram's own WebApp script.
  assert.doesNotMatch(html, /https?:\/\/(?!telegram\.org)/);
});

test("panel refresh: every tap requests fresh data; debounce joins pending double-taps", () => {
  const panel = blankPanel();
  const t0 = 1_700_000_000_000;
  applyPanelPush(panel, { owner_id: OWNER, snapshot: { n: 1 } }, t0);
  // First tap: new request, pending until a newer snapshot lands.
  const r1 = requestPanelRefresh(panel, t0 + 10_000);
  assert.equal(r1.deduped, false);
  assert.equal(panelRefreshStatus(panel).pending, true);
  // Double-tap inside the debounce window joins the same request.
  const r2 = requestPanelRefresh(panel, t0 + 11_000);
  assert.equal(r2.deduped, true);
  assert.equal(r2.seq, r1.seq);
  assert.equal(r2.requestedAt, r1.requestedAt);
  // Skill pushes fresh data -> no longer pending.
  applyPanelPush(panel, { owner_id: OWNER, snapshot: { n: 2 } },
                 t0 + 12_000);
  assert.equal(panelRefreshStatus(panel).pending, false);
  assert.equal(panel.snapshot.n, 2);
  // Next tap (even 1s later) is a real new request: repeated
  // refreshes keep returning changed data, never swallowed.
  const r3 = requestPanelRefresh(panel, t0 + 13_000);
  assert.equal(r3.deduped, false);
  assert.equal(r3.seq, r1.seq + 1);
  assert.equal(panelRefreshStatus(panel).pending, true);
  applyPanelPush(panel, { owner_id: OWNER, snapshot: { n: 3 } },
                 t0 + 14_000);
  assert.equal(panel.snapshot.n, 3);
  assert.equal(panelRefreshStatus(panel).pending, false);
  // A tap after the debounce window while still pending (skill
  // slow) re-arms the request instead of joining a stale one.
  const r4 = requestPanelRefresh(panel, t0 + 20_000);
  const r5 = requestPanelRefresh(panel, t0 + 24_000);
  assert.equal(r5.deduped, false);
  assert.equal(r5.seq, r4.seq + 1);
});

// CI retrigger 3.8.1: node suite flake on main (same tree green on claude-phase-4 run 48967230379, local 278/278).
