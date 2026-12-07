// Unit tests for lib/ssrf.js: blocked ranges and navigation checks.
// IP-literal and localhost cases need no network; the one public-host
// case resolves example.com (a stable public name).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlockedIp, assertSafeNavigationUrl } from "../lib/ssrf.js";

test("isBlockedIp blocks loopback, private, link-local and metadata", () => {
  for (const ip of [
    "127.0.0.1", "127.53.1.2", "10.0.0.5", "10.255.255.255",
    "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.168.0.1",
    "169.254.169.254", "169.254.0.1", "0.0.0.0",
    "::1", "::", "fe80::1", "fe90::1", "fc00::1", "fd00::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1",
  ]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
});

test("isBlockedIp allows public addresses", () => {
  for (const ip of [
    "8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.0.1", "169.253.0.1",
    "2606:4700:4700::1111", "2001:4860:4860::8888",
  ]) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
});

test("assertSafeNavigationUrl refuses private URLs and odd schemes", async () => {
  for (const url of [
    "http://127.0.0.1:3000/health",
    "http://10.1.2.3/",
    "http://192.168.1.1/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://172.16.5.5/",
    "http://localhost:9222/json",
    "http://[::1]/",
    "ftp://example.com/file",
    "file:///etc/passwd",
    "javascript:alert(1)",
  ]) {
    await assert.rejects(assertSafeNavigationUrl(url), url);
  }
});

test("assertSafeNavigationUrl refuses the relay's own host", async () => {
  await assert.rejects(
    assertSafeNavigationUrl("https://browser.example.com/app/", {
      blockedHosts: ["browser.example.com"],
    }));
});

test("assertSafeNavigationUrl allows a public URL", async () => {
  const u = await assertSafeNavigationUrl("https://example.com/");
  assert.equal(u.hostname, "example.com");
});
