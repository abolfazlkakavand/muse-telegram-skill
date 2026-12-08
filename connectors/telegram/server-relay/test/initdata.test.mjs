// Unit tests for lib/initdata.js: Telegram WebApp initData validation.
// The test signs its initData exactly the way Telegram does (the
// official Mini App algorithm): the secret key is HMAC-SHA256 with
// key "WebAppData" over the bot token, and the hash is HMAC-SHA256
// of the data-check string with that key. The old code used
// SHA256(bot token) as the key — the login-widget scheme, which does
// NOT verify a Mini App initData — so one test proves the old key
// rejects a genuinely-signed initData (row 10).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { verifyInitData } from "../lib/initdata.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
// Telegram's Mini App secret key: HMAC-SHA256("WebAppData", bot token).
const SECRET_KEY_HEX = crypto.createHmac("sha256", "WebAppData")
  .update(TOKEN, "utf8").digest("hex");
// The old (wrong) key: SHA256(bot token) — the login-widget scheme.
const OLD_TOKEN_HASH = crypto.createHash("sha256").update(TOKEN, "utf8").digest("hex");
const OWNER_ID = "5894848952";

function buildInitData({ userId = 5894848952, authDate = Math.floor(Date.now() / 1000), tamper = null } = {}) {
  const params = new Map([
    ["auth_date", String(authDate)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: userId, first_name: "Abolfazl", username: "test" })],
  ]);
  if (tamper) params.set(tamper[0], tamper[1]);
  const check = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = crypto.createHmac("sha256", Buffer.from(SECRET_KEY_HEX, "hex"))
    .update(check, "utf8").digest("hex");
  const qs = new URLSearchParams([...params.entries(), ["hash", hash]]);
  return qs.toString();
}

test("a genuine Telegram-signed initData verifies, with the owner bound", () => {
  const r = verifyInitData(buildInitData(), SECRET_KEY_HEX, OWNER_ID);
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 5894848952);
});

test("without an owner binding, any genuine Telegram user verifies", () => {
  const r = verifyInitData(buildInitData({ userId: 42 }), SECRET_KEY_HEX, "");
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 42);
});

test("the old SHA256(token) key does NOT verify a genuine initData", () => {
  // Row 10: the old derivation is the login-widget scheme, not the
  // Mini App one — a genuinely-signed initData must fail against it.
  const r = verifyInitData(buildInitData(), OLD_TOKEN_HASH, OWNER_ID);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "bad signature");
});

test("tampering with the user breaks the signature", () => {
  const good = buildInitData();
  const bad = good.replace("Abolfazl", "Mallory");
  assert.equal(verifyInitData(bad, SECRET_KEY_HEX, OWNER_ID).ok, false);
});

test("a different bot token secret does not verify", () => {
  const other = crypto.createHmac("sha256", "WebAppData")
    .update("other-token", "utf8").digest("hex");
  assert.equal(verifyInitData(buildInitData(), other, OWNER_ID).ok, false);
});

test("a stale auth_date is rejected", () => {
  const old = buildInitData({ authDate: Math.floor(Date.now() / 1000) - 2 * 24 * 3600 });
  assert.equal(verifyInitData(old, SECRET_KEY_HEX, OWNER_ID).ok, false);
});

test("the wrong Telegram user is rejected when an owner is bound", () => {
  const r = verifyInitData(buildInitData({ userId: 777 }), SECRET_KEY_HEX, OWNER_ID);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "wrong user");
});

test("missing or malformed initData is rejected", () => {
  assert.equal(verifyInitData("", SECRET_KEY_HEX, OWNER_ID).ok, false);
  assert.equal(verifyInitData("auth_date=1", SECRET_KEY_HEX, OWNER_ID).ok, false);
  assert.equal(verifyInitData(buildInitData(), "not-a-hash", OWNER_ID).ok, false);
});
