// Mini-app dashboard ("panel") state + authorization (capability
// stage 6, item 17). Pure logic only — server.js owns the HTTP routes.
//
// Why a panel token AND initData? Telegram signs initData with a key
// derived from the bot token (see lib/initdata.js). The skill never
// sees the bot token (only a credential surrogate the runtime swaps
// in for api.telegram.org), so it cannot derive that key, and the
// relay must never hold the token itself. The sound design that
// works without extra server configuration:
//
//   1. The owner taps /panel in their private chat. The watchman
//      (zero tokens) mints a random panel token, pushes the status
//      snapshot + the token's SHA-256 hash + the paired owner id to
//      this relay over the authenticated relay channel (Bearer
//      RELAY_SECRET), and sends the owner a WebApp button carrying
//      the token. Only the hash is stored here, in memory only.
//   2. The panel page POSTs {init_data, panel_token} to
//      /panel/data. Authorization requires ALL of:
//        - the token hash matches (timing-safe) and is unexpired
//          (2 hours; a fresh /panel rotates it and retires the old);
//        - initData is present, fresh (auth_date within 2 hours),
//          and its user id is exactly the registered owner id (and
//          TELEGRAM_OWNER_ID too, when that env is set);
//        - TELEGRAM_INITDATA_SECRET_HEX is configured on the relay
//          (mandatory since v3.9.27: without it the panel fails
//          closed — an unsigned initData user claim is never enough)
//          and Telegram's HMAC signature over initData verifies
//          (1-hour window) — a forged or replayed-stale initData is
//          rejected even with a valid panel token. The browser relay
//          itself keeps running without the secret; only /panel
//          data/refresh are disabled until it is configured.
//      Possession of the token proves the request came through the
//      owner's private chat; the initData owner check binds it to
//      the owner's Telegram account inside the Mini App. Neither
//      alone is enough.
//   3. The snapshot is refreshed by the skill (on /panel and every
//      few minutes from the watchman, zero model tokens). The panel
//      shows the snapshot age honestly; there is no live ticking.
//   4. Refresh tap = genuinely fresh data: the page POSTs
//      /panel/refresh (same authorization), which records a refresh
//      request here; the watchman polls GET /panel/refresh-status
//      (Bearer relay secret) each loop and pushes a brand-new
//      snapshot at once when a request is pending; the page polls
//      /panel/data until snapshot_at is newer than its request, then
//      renders + shows the checkmark. If the skill never answers,
//      the page says so honestly and keeps the old data. Requests
//      are debounced: taps within 3s of a still-pending request join
//      that request instead of queueing duplicates.
//
// The snapshot is minimized by the skill before it is pushed: no
// chat contents, no memory text, no tokens, no relay secret. This
// module additionally caps its size and shape so a bad push cannot
// turn the relay into a file store.

import crypto from "node:crypto";
import { verifyInitData } from "./initdata.js";

export const PANEL_SNAPSHOT_MAX_BYTES = 64 * 1024;
export const PANEL_TOKEN_MAX_TTL_MS = 3 * 60 * 60 * 1000; // skill mints 2h
export const PANEL_INITDATA_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const PANEL_INITDATA_SIGNED_MAX_AGE_MS = 60 * 60 * 1000;

export interface PanelState {
  snapshot: Record<string, unknown> | null;
  snapshotAt: number;
  ownerId: string;
  tokenHash: string;
  tokenExpiresAt: number;
  refreshRequestedAt: number;
  refreshSeq: number;
}

export type PanelPushResult =
  | { ok: true }
  | { ok: false; error: string };

export interface AuthorizePanelOptions {
  initDataSecretHex?: unknown;
  envOwnerId?: unknown;
  nowMs?: number;
}

export type AuthorizePanelResult =
  | { ok: true; userId: number }
  | { ok: false; status: number; error: string };

export interface ParsedInitData {
  userId: number;
  authDate: number;
}

export interface PanelRefreshResult {
  seq: number;
  requestedAt: number;
  deduped: boolean;
}

export interface PanelRefreshStatus {
  pending: boolean;
  seq: number;
  requestedAt: number | null;
  snapshotAt: number | null;
}

// Untrusted request-body shapes: every field is validated at runtime.
interface PanelPushBody {
  owner_id?: unknown;
  snapshot?: unknown;
  panel_token_hash?: unknown;
  panel_token_expires_at?: unknown;
}

interface PanelAuthorizeBody {
  panel_token?: unknown;
  init_data?: unknown;
}

export function blankPanel(): PanelState {
  return {
    snapshot: null,        // last pushed snapshot object
    snapshotAt: 0,         // ms epoch when the relay received it
    ownerId: "",           // paired owner id registered by the skill
    tokenHash: "",         // sha256 hex of the live panel token
    tokenExpiresAt: 0,     // ms epoch
    refreshRequestedAt: 0, // ms epoch of the last refresh tap
    refreshSeq: 0,         // increments per accepted refresh request
  };
}

function safeEqualStr(a: unknown, b: unknown): boolean {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export function panelTokenHash(token: unknown): string {
  return crypto.createHash("sha256").update(String(token || ""), "utf8")
    .digest("hex");
}

// Validate + apply one authenticated snapshot push from the skill.
// Body: {owner_id, snapshot, panel_token_hash?, panel_token_expires_at?}
// The token fields are present only when the skill mints a fresh
// token (the /panel tap); a periodic snapshot refresh omits them and
// must not rotate or clear the live token. Returns {ok} or
// {ok:false, error}. Mutates `panel` only on success.
export function applyPanelPush(panel: PanelState, body: unknown,
                               nowMs: number = Date.now(),
                               ): PanelPushResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "panel push needs an object body" };
  }
  const fields = body as PanelPushBody;
  const ownerId = fields.owner_id;
  if (typeof ownerId !== "number" || !Number.isInteger(ownerId)
      || ownerId <= 0) {
    return { ok: false, error: "owner_id must be a positive integer" };
  }
  const snapshot = fields.snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { ok: false, error: "snapshot must be an object" };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(snapshot);
  } catch {
    return { ok: false, error: "snapshot is not JSON-serializable" };
  }
  if (!serialized || Buffer.byteLength(serialized, "utf8")
      > PANEL_SNAPSHOT_MAX_BYTES) {
    return { ok: false, error: "snapshot too large" };
  }
  const hasHash = fields.panel_token_hash !== undefined
    && fields.panel_token_hash !== null;
  const hasExpiry = fields.panel_token_expires_at !== undefined
    && fields.panel_token_expires_at !== null;
  if (hasHash !== hasExpiry) {
    return { ok: false,
             error: "panel_token_hash and panel_token_expires_at go together" };
  }
  let tokenHash = panel.tokenHash;
  let tokenExpiresAt = panel.tokenExpiresAt;
  if (hasHash) {
    if (typeof fields.panel_token_hash !== "string"
        || !/^[0-9a-f]{64}$/.test(fields.panel_token_hash)) {
      return { ok: false, error: "panel_token_hash must be sha256 hex" };
    }
    const exp = Number(fields.panel_token_expires_at);
    if (!Number.isFinite(exp) || exp <= nowMs
        || exp > nowMs + PANEL_TOKEN_MAX_TTL_MS) {
      return { ok: false, error: "panel_token_expires_at out of range" };
    }
    tokenHash = fields.panel_token_hash;
    tokenExpiresAt = exp;
  }
  // A different owner registering (re-pair) retires any token minted
  // for the previous owner unless this same push mints a fresh one.
  if (panel.ownerId && panel.ownerId !== String(ownerId) && !hasHash) {
    tokenHash = "";
    tokenExpiresAt = 0;
  }
  panel.snapshot = snapshot as Record<string, unknown>;
  panel.snapshotAt = nowMs;
  panel.ownerId = String(ownerId);
  panel.tokenHash = tokenHash;
  panel.tokenExpiresAt = tokenExpiresAt;
  return { ok: true };
}

// Parse (without trusting) the user id + auth_date out of initData.
// The signature check, when configured, is verifyInitData's job.
export function parseInitData(initData: unknown): ParsedInitData | null {
  if (typeof initData !== "string" || !initData
      || initData.length > 8192) {
    return null;
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return null;
  }
  let user: unknown = null;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
  if (!user || typeof user !== "object") return null;
  const userId = (user as { id?: unknown }).id;
  if (typeof userId !== "number" || !Number.isInteger(userId)
      || userId <= 0) return null;
  const authDate = Number(params.get("auth_date") || "0");
  if (!Number.isFinite(authDate) || authDate <= 0) return null;
  return { userId, authDate };
}

// Authorize one /panel/data request. `opts`: {initDataSecretHex,
// envOwnerId, nowMs}. Returns {ok:true, userId} or
// {ok:false, status, error} — error strings are stable and carry no
// detail an attacker could use to tell which check failed beyond
// "not ready" vs "unauthorized".
export function authorizePanel(panel: PanelState, body: unknown,
                               opts: AuthorizePanelOptions = {},
                               ): AuthorizePanelResult {
  const nowMs = opts.nowMs ?? Date.now();
  if (!panel.snapshot || !panel.ownerId) {
    return { ok: false, status: 404, error: "panel_not_ready" };
  }
  const deny: AuthorizePanelResult = {
    ok: false, status: 401, error: "unauthorized" };
  if (!body || typeof body !== "object" || Array.isArray(body)) return deny;
  const fields = body as PanelAuthorizeBody;
  const token = fields.panel_token;
  if (typeof token !== "string" || !token || token.length > 256) return deny;
  if (!panel.tokenHash || panel.tokenExpiresAt <= nowMs) return deny;
  if (!safeEqualStr(panelTokenHash(token), panel.tokenHash)) return deny;
  const parsed = parseInitData(fields.init_data);
  if (!parsed) return deny;
  if (String(parsed.userId) !== panel.ownerId) return deny;
  const envOwnerId = String(opts.envOwnerId || "").trim();
  if (envOwnerId && String(parsed.userId) !== envOwnerId) return deny;
  const ageMs = nowMs - parsed.authDate * 1000;
  if (ageMs > PANEL_INITDATA_MAX_AGE_MS || ageMs < -5 * 60 * 1000) {
    return deny;
  }
  const secretHex = String(opts.initDataSecretHex || "").trim();
  // Mandatory (v3.9.27): no configured HMAC secret => fail closed.
  // The unsigned initData user id is a client-supplied claim; the
  // panel token alone must not turn it into authorization.
  if (!/^[0-9a-fA-F]{64}$/.test(secretHex)) return deny;
  const v = verifyInitData(fields.init_data, secretHex, panel.ownerId,
                           nowMs, PANEL_INITDATA_SIGNED_MAX_AGE_MS);
  if (!v.ok) return deny;
  return { ok: true, userId: parsed.userId };
}

export const PANEL_REFRESH_DEBOUNCE_MS = 3000;

// Record one authorized refresh tap. Debounce: a tap while an
// earlier request is still pending (no snapshot pushed since it)
// and younger than the debounce window joins that request — same
// seq, same requested_at — so double-taps never queue duplicates,
// while a tap after the previous refresh landed (or after the
// window) always starts a real new request.
export function requestPanelRefresh(panel: PanelState,
                                    nowMs: number = Date.now(),
                                    ): PanelRefreshResult {
  const pending = panel.refreshRequestedAt > panel.snapshotAt;
  if (pending && nowMs - panel.refreshRequestedAt
        < PANEL_REFRESH_DEBOUNCE_MS) {
    return { seq: panel.refreshSeq,
             requestedAt: panel.refreshRequestedAt, deduped: true };
  }
  panel.refreshSeq += 1;
  panel.refreshRequestedAt = nowMs;
  return { seq: panel.refreshSeq, requestedAt: nowMs, deduped: false };
}

// What the skill's watchman reads (Bearer-authenticated route):
// a refresh is pending when the last tap is newer than the last
// snapshot the relay received.
export function panelRefreshStatus(panel: PanelState): PanelRefreshStatus {
  return {
    pending: panel.refreshRequestedAt > panel.snapshotAt,
    seq: panel.refreshSeq,
    requestedAt: panel.refreshRequestedAt || null,
    snapshotAt: panel.snapshotAt || null,
  };
}
