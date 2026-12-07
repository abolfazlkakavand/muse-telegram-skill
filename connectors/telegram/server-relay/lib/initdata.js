// Telegram WebApp initData validation (optional, opt-in).
//
// The WebApp runs inside the Telegram client, which gives the page
// `Telegram.WebApp.initData`: a query string signed by Telegram with
// the bot token (HMAC-SHA256, key = SHA256(bot token)). Validating it
// proves the socket was really opened from Telegram, by the owner —
// even if a session URL ever leaks, the link alone is not enough.
//
// The relay must NEVER hold the bot token itself (it could call the Bot
// API). Instead it holds only SHA256(bot token) as hex
// (TELEGRAM_BOT_TOKEN_SHA256): that hash IS the HMAC key Telegram's
// scheme uses, so validation works — but the hash cannot be reversed
// into the token and cannot call the Bot API. TELEGRAM_OWNER_ID binds
// the check to the owner's Telegram user id.
//
// If the env vars are not set, initData validation is off and the
// per-session token alone authenticates the socket (the previous
// behaviour). The HTTP API is unaffected: Muse calls it with the
// Bearer RELAY_SECRET, and initData does not exist there.

import crypto from "node:crypto";

const MAX_AUTH_AGE_MS = 24 * 60 * 60 * 1000; // initData older than a day is stale

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// initData: Telegram's signed query string, e.g.
//   "auth_date=...&hash=<hex>&query_id=...&user=%7B%22id%22%3A...%7D"
// tokenHashHex: hex of SHA256(bot token) (64 hex chars).
// ownerId: expected Telegram user id as a string, or "" to skip the binding.
// Returns { ok: true, user } or { ok: false, reason }.
export function verifyInitData(initData, tokenHashHex, ownerId, nowMs = Date.now()) {
  if (typeof initData !== "string" || !initData) {
    return { ok: false, reason: "missing initData" };
  }
  if (typeof tokenHashHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(tokenHashHex)) {
    return { ok: false, reason: "bad token hash" };
  }
  let params;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { ok: false, reason: "unparsable initData" };
  }
  const hash = params.get("hash") || "";
  if (!hash) return { ok: false, reason: "missing hash" };
  const pairs = [];
  for (const [k, v] of params) {
    if (k === "hash") continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const secretKey = Buffer.from(tokenHashHex, "hex");
  const expected = crypto.createHmac("sha256", secretKey)
    .update(dataCheckString, "utf8").digest("hex");
  if (!safeEqualHex(expected, hash)) {
    return { ok: false, reason: "bad signature" };
  }
  const authDate = Number(params.get("auth_date") || "0");
  if (!Number.isFinite(authDate) || authDate <= 0
      || (nowMs - authDate * 1000) > MAX_AUTH_AGE_MS
      || (authDate * 1000 - nowMs) > 5 * 60 * 1000) {
    return { ok: false, reason: "stale auth_date" };
  }
  let user = null;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    return { ok: false, reason: "bad user" };
  }
  if (!user || typeof user.id !== "number") {
    return { ok: false, reason: "missing user id" };
  }
  if (ownerId && String(user.id) !== String(ownerId)) {
    return { ok: false, reason: "wrong user" };
  }
  return { ok: true, user };
}
