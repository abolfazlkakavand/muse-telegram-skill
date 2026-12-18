// Telegram WebApp initData validation (optional, opt-in).
//
// The WebApp runs inside the Telegram client, which gives the page
// `Telegram.WebApp.initData`: a query string signed by Telegram with
// the bot token. Telegram's official Mini App algorithm is:
//   secret_key = HMAC-SHA256(key = "WebAppData", msg = bot token)
//   hash = HMAC-SHA256(key = secret_key, msg = data_check_string)
// where data_check_string is every field except `hash`, sorted
// alphabetically, joined as `key=value` with "\n". Validating it
// proves the socket was really opened from Telegram, by the owner —
// even if a session URL ever leaks, the link alone is not enough.
//
// (This is the Mini App algorithm, NOT the login-widget one: the
// login widget uses SHA256(bot token) as the key, which is a
// different scheme and does NOT verify a Mini App initData.)
//
// The relay must NEVER hold the bot token itself (it could call the Bot
// API). Instead it holds the HMAC value above as hex
// (TELEGRAM_INITDATA_SECRET_HEX): that value IS the HMAC key Telegram's
// scheme uses, so validation works — but it cannot be reversed into
// the token and cannot call the Bot API. TELEGRAM_OWNER_ID binds
// the check to the owner's Telegram user id.
//
// If the env vars are not set, initData validation is off and the
// per-session token alone authenticates the socket (the previous
// behaviour). The HTTP API is unaffected: Muse calls it with the
// Bearer RELAY_SECRET, and initData does not exist there.

import crypto from "node:crypto";

const MAX_AUTH_AGE_MS = 24 * 60 * 60 * 1000; // initData older than a day is stale

export interface TelegramUser {
  id: number;
  [key: string]: unknown;
}

export type VerifyInitDataResult =
  | { ok: true; user: TelegramUser }
  | { ok: false; reason: string };

function safeEqualHex(a: unknown, b: unknown): boolean {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// initData: Telegram's signed query string, e.g.
//   "auth_date=...&hash=<hex>&query_id=...&user=%7B%22id%22%3A...%7D"
// secretKeyHex: hex of HMAC-SHA256(key = "WebAppData", msg = bot token)
// (64 hex chars) — the Telegram Mini App secret key. It is NOT
// SHA256(bot token): that is the login-widget scheme and does not
// verify a Mini App initData.
// ownerId: expected Telegram user id as a string, or "" to skip the binding.
// maxAgeMs: replay window for auth_date (default 24h, the WebApp
// socket's window; the panel passes a tighter 1h).
// Returns { ok: true, user } or { ok: false, reason }.
export function verifyInitData(initData: unknown, secretKeyHex: unknown,
                               ownerId: unknown,
                               nowMs: number = Date.now(),
                               maxAgeMs: number = MAX_AUTH_AGE_MS,
                               ): VerifyInitDataResult {
  if (typeof initData !== "string" || !initData) {
    return { ok: false, reason: "missing initData" };
  }
  if (typeof secretKeyHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(secretKeyHex)) {
    return { ok: false, reason: "bad secret key" };
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { ok: false, reason: "unparsable initData" };
  }
  const hash = params.get("hash") || "";
  if (!hash) return { ok: false, reason: "missing hash" };
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of params) {
    if (k === "hash") continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const secretKey = Buffer.from(secretKeyHex, "hex");
  const expected = crypto.createHmac("sha256", secretKey)
    .update(dataCheckString, "utf8").digest("hex");
  if (!safeEqualHex(expected, hash)) {
    return { ok: false, reason: "bad signature" };
  }
  const authDate = Number(params.get("auth_date") || "0");
  if (!Number.isFinite(authDate) || authDate <= 0
      || (nowMs - authDate * 1000) > maxAgeMs
      || (authDate * 1000 - nowMs) > 5 * 60 * 1000) {
    return { ok: false, reason: "stale auth_date" };
  }
  let user: unknown = null;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    return { ok: false, reason: "bad user" };
  }
  if (!user || typeof user !== "object"
      || typeof (user as { id?: unknown }).id !== "number") {
    return { ok: false, reason: "missing user id" };
  }
  const telegramUser = user as TelegramUser;
  if (ownerId && String(telegramUser.id) !== String(ownerId)) {
    return { ok: false, reason: "wrong user" };
  }
  return { ok: true, user: telegramUser };
}
