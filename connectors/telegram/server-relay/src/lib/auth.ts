// Auth helpers for the relay: failure counting with temporary lockout,
// and per-session token expiry.
//
// Pure functions plus a small stateful limiter, kept in their own module
// so they can be unit-tested without starting the relay.
//
// Lockout policy: N failed attempts from one key inside a rolling window
// locks that key out for a while. The key is an IP (HTTP Bearer failures,
// WebSocket token failures) or a session id (repeated bad tokens aimed at
// one session). A locked key gets 429 (HTTP) or a 4429 close (WebSocket)
// instead of another 401/4401 — guessing stops being free.
//
// The state map is pruned: an entry with no recent failure and no
// active lock is dead and dropped (at most once a minute, so the
// sweep never taxes the hot path), and a hard cap drops the oldest
// entries first — a flood of distinct keys (e.g. forged IPs) cannot
// grow memory without bound (row 12).
// Defaults: 5 failures in 5 minutes -> locked out for 15 minutes.

export interface AuthLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  lockMs?: number;
  maxEntries?: number;
  pruneIntervalMs?: number;
}

export interface AuthLimiter {
  isLocked(key: string, now?: number): boolean;
  recordFailure(key: string, now?: number): void;
  size(): number;
}

interface AuthLimiterState {
  failures: number[];
  lockedUntil: number;
}

export function createAuthLimiter({
  maxFailures = 5,
  windowMs = 5 * 60 * 1000,
  lockMs = 15 * 60 * 1000,
  maxEntries = 10000,
  pruneIntervalMs = 60 * 1000,
}: AuthLimiterOptions = {}): AuthLimiter {
  const states = new Map<string, AuthLimiterState>();
  let lastPrune = 0;
  function prune(now: number = Date.now()): void {
    // The expiry sweep runs at most once a minute (never on the hot
    // path); the cap is enforced on every call — it is a no-op while
    // the map is under the cap.
    if (now - lastPrune >= pruneIntervalMs) {
      lastPrune = now;
      for (const [key, s] of states) {
        const fresh = s.failures.some((t) => now - t < windowMs);
        if (!fresh && s.lockedUntil <= now) states.delete(key);
      }
    }
    // Safety valve: never let a flood of distinct keys grow the map
    // without bound — drop the oldest entries first (Map keeps
    // insertion order, so the first key is the oldest).
    while (states.size > maxEntries) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
  }
  return {
    isLocked(key: string, now: number = Date.now()): boolean {
      prune(now);
      const s = states.get(key);
      return !!s && s.lockedUntil > now;
    },
    recordFailure(key: string, now: number = Date.now()): void {
      prune(now);
      let s = states.get(key);
      if (!s) { s = { failures: [], lockedUntil: 0 }; states.set(key, s); }
      s.failures = s.failures.filter((t) => now - t < windowMs);
      s.failures.push(now);
      if (s.failures.length >= maxFailures) {
        s.lockedUntil = now + lockMs;
        s.failures = [];
      }
      prune(now); // enforce the cap after the insert
    },
    // Live entry count (for tests and diagnostics).
    size(): number { return states.size; },
  };
}

// A session token is short-lived on purpose: it is checked at every
// (re)connect, and a fresh one is issued by POST /sessions/<id>/refresh-token
// (which the bot calls when the owner reopens the WebApp). A missing
// tokenIssuedAt fails closed — every session created by this code has one.
export interface SessionTokenInfo {
  tokenIssuedAt?: unknown;
}

export function isTokenExpired(
  session: SessionTokenInfo | null | undefined,
  ttlMs: number,
  now: number = Date.now(),
): boolean {
  if (!session || typeof session.tokenIssuedAt !== "number") return true;
  return (now - session.tokenIssuedAt) > ttlMs;
}
