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

// Defaults: 5 failures in 5 minutes -> locked out for 15 minutes.
export function createAuthLimiter({
  maxFailures = 5,
  windowMs = 5 * 60 * 1000,
  lockMs = 15 * 60 * 1000,
} = {}) {
  const states = new Map(); // key -> { failures: [ms], lockedUntil: ms }
  return {
    isLocked(key, now = Date.now()) {
      const s = states.get(key);
      return !!s && s.lockedUntil > now;
    },
    recordFailure(key, now = Date.now()) {
      let s = states.get(key);
      if (!s) { s = { failures: [], lockedUntil: 0 }; states.set(key, s); }
      s.failures = s.failures.filter((t) => now - t < windowMs);
      s.failures.push(now);
      if (s.failures.length >= maxFailures) {
        s.lockedUntil = now + lockMs;
        s.failures = [];
      }
    },
  };
}

// A session token is short-lived on purpose: it is checked at every
// (re)connect, and a fresh one is issued by POST /sessions/<id>/refresh-token
// (which the bot calls when the owner reopens the WebApp). A missing
// tokenIssuedAt fails closed — every session created by this code has one.
export function isTokenExpired(session, ttlMs, now = Date.now()) {
  if (!session || typeof session.tokenIssuedAt !== "number") return true;
  return (now - session.tokenIssuedAt) > ttlMs;
}
