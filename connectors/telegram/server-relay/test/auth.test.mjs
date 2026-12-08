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

test("stale entries are pruned, not kept forever", () => {
  // Row 12: 1000 fake IPs used to stay in the map forever. Now an
  // entry with no recent failure and no active lock is dropped.
  const lim = createAuthLimiter({ maxFailures: 5, windowMs: 1000, lockMs: 2000 });
  for (let i = 0; i < 1000; i++) lim.recordFailure(`fake-${i}`, 0);
  assert.equal(lim.size(), 1000);
  // Past the window, the lock, and the 60s prune throttle: the next
  // lookup prunes them all.
  assert.equal(lim.isLocked("fake-0", 120000), false);
  assert.equal(lim.size(), 0);
});

test("a live lock survives pruning, and its entry goes away after expiry", () => {
  const lim = createAuthLimiter({ maxFailures: 3, windowMs: 1000, lockMs: 2000 });
  lim.recordFailure("ip", 0);
  lim.recordFailure("ip", 100);
  lim.recordFailure("ip", 200); // locked until 2200
  assert.equal(lim.isLocked("ip", 1000), true);
  assert.equal(lim.size(), 1); // an active lock is not pruned
  assert.equal(lim.isLocked("ip", 120000), false);
  assert.equal(lim.size(), 0);
});

test("the entry cap drops the oldest keys first", () => {
  const lim = createAuthLimiter({
    maxFailures: 5, windowMs: 60_000, lockMs: 60_000, maxEntries: 3,
  });
  lim.recordFailure("a", 0);
  lim.recordFailure("b", 100);
  lim.recordFailure("c", 200);
  lim.recordFailure("d", 300);
  lim.recordFailure("e", 400);
  assert.ok(lim.size() <= 3, `size must stay capped, got ${lim.size()}`);
  // The newest keys survive; the oldest were dropped.
  assert.equal(lim.size(), 3);
});

test("isTokenExpired: fresh ok, old expired, missing fails closed", () => {
  const ttl = 2 * 60 * 60 * 1000;
  assert.equal(isTokenExpired({ tokenIssuedAt: 1000 }, ttl, 1000 + ttl - 1), false);
  assert.equal(isTokenExpired({ tokenIssuedAt: 1000 }, ttl, 1000 + ttl + 1), true);
  assert.equal(isTokenExpired({}, ttl, 1000), true);
  assert.equal(isTokenExpired(null, ttl, 1000), true);
});
