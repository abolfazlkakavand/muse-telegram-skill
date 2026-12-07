// Unit tests for lib/initdata.js: Telegram WebApp initData validation.
// The test builds its own signed initData from a fake bot token, exactly
// the way Telegram does, then checks the verifier accepts and rejects.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { verifyInitData } from "../lib/initdata.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const TOKEN_HASH = crypto.createHash("sha256").update(TOKEN, "utf8").digest("hex");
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
  const hash = crypto.createHmac("sha256", Buffer.from(TOKEN_HASH, "hex"))
    .update(check, "utf8").digest("hex");
  const qs = new URLSearchParams([...params.entries(), ["hash", hash]]);
  return qs.toString();
}

test("a genuine Telegram-signed initData verifies, with the owner bound", () => {
  const r = verifyInitData(buildInitData(), TOKEN_HASH, OWNER_ID);
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 5894848952);
});

test("without an owner binding, any genuine Telegram user verifies", () => {
  const r = verifyInitData(buildInitData({ userId: 42 }), TOKEN_HASH, "");
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 42);
});

test("tampering with the user breaks the signature", () => {
  const good = buildInitData();
  const bad = good.replace("Abolfazl", "Mallory");
  assert.equal(verifyInitData(bad, TOKEN_HASH, OWNER_ID).ok, false);
});

test("a different bot token hash does not verify", () => {
  const other = crypto.createHash("sha256").update("other-token", "utf8").digest("hex");
  assert.equal(verifyInitData(buildInitData(), other, OWNER_ID).ok, false);
});

test("a stale auth_date is rejected", () => {
  const old = buildInitData({ authDate: Math.floor(Date.now() / 1000) - 2 * 24 * 3600 });
  assert.equal(verifyInitData(old, TOKEN_HASH, OWNER_ID).ok, false);
});

test("the wrong Telegram user is rejected when an owner is bound", () => {
  const r = verifyInitData(buildInitData({ userId: 777 }), TOKEN_HASH, OWNER_ID);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "wrong user");
});

test("missing or malformed initData is rejected", () => {
  assert.equal(verifyInitData("", TOKEN_HASH, OWNER_ID).ok, false);
  assert.equal(verifyInitData("auth_date=1", TOKEN_HASH, OWNER_ID).ok, false);
  assert.equal(verifyInitData(buildInitData(), "not-a-hash", OWNER_ID).ok, false);
});
