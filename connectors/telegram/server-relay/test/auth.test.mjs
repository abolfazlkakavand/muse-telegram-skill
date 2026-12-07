// Unit tests for lib/auth.js: lockout counting and token expiry.
// Pure functions — no relay process needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAuthLimiter, isTokenExpired } from "../lib/auth.js";

test("lockout engages after N failures in the window", () => {
  const lim = createAuthLimiter({ maxFailures: 3, windowMs: 60_000, lockMs: 60_000 });
  assert.equal(lim.isLocked("ip"), false);
  lim.recordFailure("ip", 1000);
  lim.recordFailure("ip", 2000);
  assert.equal(lim.isLocked("ip", 3000), false);
  lim.recordFailure("ip", 3000);
  assert.equal(lim.isLocked("ip", 3000), true);
  assert.equal(lim.isLocked("other-ip", 3000), false);
});

test("lockout expires and old failures slide out of the window", () => {
  const lim = createAuthLimiter({ maxFailures: 3, windowMs: 1000, lockMs: 2000 });
  lim.recordFailure("ip", 0);
  lim.recordFailure("ip", 100);
  lim.recordFailure("ip", 200);
  assert.equal(lim.isLocked("ip", 200), true);
  assert.equal(lim.isLocked("ip", 2200), false); // lock expired
  lim.recordFailure("ip", 5000); // failures at 0/100/200 are outside the window
  assert.equal(lim.isLocked("ip", 5000), false);
});

test("isTokenExpired: fresh ok, old expired, missing fails closed", () => {
  const ttl = 2 * 60 * 60 * 1000;
  assert.equal(isTokenExpired({ tokenIssuedAt: 1000 }, ttl, 1000 + ttl - 1), false);
  assert.equal(isTokenExpired({ tokenIssuedAt: 1000 }, ttl, 1000 + ttl + 1), true);
  assert.equal(isTokenExpired({}, ttl, 1000), true);
  assert.equal(isTokenExpired(null, ttl, 1000), true);
});
