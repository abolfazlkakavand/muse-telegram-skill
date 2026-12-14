// Unit tests for lib/ssrf.js: blocked ranges and navigation checks.
// IP-literal and localhost cases need no network; the one public-host
// case resolves example.com (a stable public name).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { isBlockedIp, assertSafeNavigationUrl } from "../lib/ssrf.js";
import { startFakeDns, PUBLIC_TEST_DNS } from "./fake-dns.mjs";

// The sandbox DNS maps every public hostname to 198.18/15 (its
// egress NAT range), which the guard now correctly blocks, so the
// public-URL test resolves through the fake DNS instead of the
// system one. See ./fake-dns.mjs.
let dns = null;
before(async () => {
  dns = await startFakeDns(PUBLIC_TEST_DNS);
});
after(async () => {
  if (dns) await dns.close();
});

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
  const u = await assertSafeNavigationUrl("https://example.com/", {
    dnsServers: [dns.address],
  });
  assert.equal(u.hostname, "example.com");
});

// Row 64: a host whose AAAA answer fails with SERVFAIL (not
// ENODATA/ENOTFOUND) must still resolve via its public A records.
// us-east-1.signin.aws has A records but no AAAA records; the AAAA
// answer (CNAME + NODATA) is surfaced by some resolvers as an error
// other than ENODATA, and the old code turned that into "cannot
// resolve host" — the Fetch interceptor then failed the document
// with BlockedByClient (ERR_BLOCKED_BY_CLIENT).
test("row 64: a SERVFAIL AAAA answer does not kill a public A record", async () => {
  const flaky = await startFakeDns({
    "flaky-aaaa.example": { a: "93.184.216.34", aaaaRcode: 2 },
  });
  try {
    const u = await assertSafeNavigationUrl("https://flaky-aaaa.example/", {
      dnsServers: [flaky.address],
    });
    assert.equal(u.hostname, "flaky-aaaa.example");
  } finally {
    await flaky.close();
  }
});

// Row 64 (guard still holds): a hostname whose A records are
// private is still blocked even when its AAAA answer fails.
test("row 64: a private A record is still blocked when AAAA fails", async () => {
  const flaky = await startFakeDns({
    "private-flaky.example": { a: "10.0.0.5", aaaaRcode: 2 },
  });
  try {
    await assert.rejects(
      assertSafeNavigationUrl("https://private-flaky.example/", {
        dnsServers: [flaky.address],
      }),
      /blocked address/);
  } finally {
    await flaky.close();
  }
});

// Row 64 (fail-closed): a hostname with no address in either
// family still fails, even when both families error.
test("row 64: no address in either family still fails closed", async () => {
  const flaky = await startFakeDns({
    "no-addr.example": { aaaaRcode: 2 },
  });
  try {
    await assert.rejects(
      assertSafeNavigationUrl("https://no-addr.example/", {
        dnsServers: [flaky.address],
      }),
      /cannot resolve host/);
  } finally {
    await flaky.close();
  }
});

// Row 64 follow-up: the AWS signup Continue step (us-east-1.signin.aws)
// was still failing the Fetch interceptor even though the navigate
// endpoint allowed the same hostname — the relay's DNS lookup is
// intermittent/slow, and every request re-resolved from scratch, so
// a single glitch blocked the page. The guard now caches DNS
// verdicts, retries a fast empty answer, and distinguishes a
// transient "cannot resolve host" (code "unresolvable", fail-open in
// the Fetch interceptor) from a definitive "blocked" verdict.
// A hostname that DOES resolve to a private address is still
// blocked (code "blocked").

// DNS verdict caching was considered and rejected: it would let the
// guard return a stale public verdict after DNS flips to a private
// address (the row-9 TOCTOU hole, proven by
// ssrf-toctou.test.mjs). The guard re-resolves on every call and
// the Fetch interceptor fails open only on a transient "cannot
// resolve host", so a flaky DNS cannot block a legitimate page.

// Retry: a first A answer with no address (transient glitch) is
// retried once, and the second answer is used.
test("row 64 follow-up: a fast empty A answer is retried once", async () => {
  const dns2 = await startFakeDns({
    "retry.example": { a: [null, "93.184.216.34"] },
  });
  try {
    const u = await assertSafeNavigationUrl("https://retry.example/", {
      dnsServers: [dns2.address],
    });
    assert.equal(u.hostname, "retry.example");
    // First A query returned nothing, the retry got the address.
    assert.equal(dns2.aQueries("retry.example"), 2);
  } finally {
    await dns2.close();
  }
});

// Error codes: the Fetch interceptor fails open only on
// "unresolvable" (transient DNS failure); a definitive block keeps
// code "blocked" and is still failed.
test("row 64 follow-up: cannot-resolve is unresolvable, private is blocked", async () => {
  const dns2 = await startFakeDns({
    "no-addr2.example": { aaaaRcode: 2 },
    "private2.example": { a: "10.0.0.9", aaaaRcode: 2 },
  });
  try {
    await assert.rejects(
      assertSafeNavigationUrl("https://no-addr2.example/", {
        dnsServers: [dns2.address],
      }),
      (err) => err.code === "unresolvable" && /cannot resolve host/.test(err.message));
    await assert.rejects(
      assertSafeNavigationUrl("https://private2.example/", {
        dnsServers: [dns2.address],
      }),
      (err) => err.code === "blocked" && /blocked address/.test(err.message));
  } finally {
    await dns2.close();
  }
});

// Row 68: the URL length cap. The AWS signup "Continue with
// email" step navigates to us-east-1.signin.aws with OAuth
// parameters that push the URL past 2048 characters, so the old
// 2048 cap threw "bad url" (no code) and the Fetch interceptor
// failed the document with BlockedByClient — even though the host
// resolves to public IPs. A short direct navigate to the same
// hostname worked, which made the block look like a DNS problem.
// The cap is now 8192 (see MAX_URL_LENGTH in lib/ssrf.js).
test("row 68: a long authorize-style URL (3000 chars) to a public host is allowed", async () => {
  const longQuery = "state=" + "x".repeat(2900);
  const url = "https://example.com/signup?" + longQuery;
  assert.ok(url.length > 2048, "the test URL must exceed the old 2048 cap");
  assert.ok(url.length < 8192, "the test URL must fit the new 8192 cap");
  const u = await assertSafeNavigationUrl(url, {
    dnsServers: [dns.address],
  });
  assert.equal(u.hostname, "example.com");
});

test("row 68: a URL over 8192 chars is still rejected as bad url", async () => {
  const longQuery = "state=" + "x".repeat(8200);
  const url = "https://example.com/signup?" + longQuery;
  assert.ok(url.length > 8192, "the test URL must exceed the new 8192 cap");
  await assert.rejects(
    assertSafeNavigationUrl(url, { dnsServers: [dns.address] }),
    (err) => err.code === undefined && /bad url/.test(err.message));
});

test("row 68: a long URL to a private address is still blocked", async () => {
  const dns2 = await startFakeDns({
    "private3.example": { a: "10.0.0.9", aaaaRcode: 2 },
  });
  try {
    const longQuery = "state=" + "x".repeat(2900);
    const url = "https://private3.example/signup?" + longQuery;
    assert.ok(url.length > 2048, "the test URL must exceed the old 2048 cap");
    await assert.rejects(
      assertSafeNavigationUrl(url, { dnsServers: [dns2.address] }),
      (err) => err.code === "blocked" && /blocked address/.test(err.message));
  } finally {
    await dns2.close();
  }
});

// Row 13: the blocklist gaps. Each blocked range is probed at its
// edges (first/last address in the range, and the address just
// outside it), plus the concrete metadata addresses.
test("row 13: CGNAT 100.64/10 blocks the Alibaba metadata address", async () => {
  await assert.rejects(
    assertSafeNavigationUrl("http://100.100.100.200/"),
    /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://100.64.0.1/"), /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://100.127.255.255/"), /blocked address/);
  // Just outside CGNAT: allowed.
  assert.equal((await assertSafeNavigationUrl("http://100.63.255.255/")).hostname,
    "100.63.255.255");
  assert.equal((await assertSafeNavigationUrl("http://100.128.0.1/")).hostname,
    "100.128.0.1");
});

test("row 13: multicast, reserved and broadcast ranges are blocked", async () => {
  for (const ip of ["224.0.0.1", "239.255.255.255", "240.0.0.1",
    "249.255.255.255", "255.255.255.255"]) {
    await assert.rejects(
      assertSafeNavigationUrl(`http://${ip}/`), /blocked address/);
  }
  // Just outside: 223.x and 191.x are public.
  assert.equal((await assertSafeNavigationUrl("http://223.255.255.255/")).hostname,
    "223.255.255.255");
});

test("row 13: benchmarking 198.18/15 and IANA special 192.0.0/24 are blocked", async () => {
  await assert.rejects(
    assertSafeNavigationUrl("http://198.18.0.1/"), /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://198.19.255.255/"), /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://192.0.0.1/"), /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://192.0.0.170/"), /blocked address/);
  // Just outside: 198.17.x and 198.20.x, and 192.0.1.x are public.
  assert.equal((await assertSafeNavigationUrl("http://198.17.0.1/")).hostname,
    "198.17.0.1");
  assert.equal((await assertSafeNavigationUrl("http://198.20.0.1/")).hostname,
    "198.20.0.1");
  assert.equal((await assertSafeNavigationUrl("http://192.0.1.1/")).hostname,
    "192.0.1.1");
});

test("row 13: IPv6 loopback and unspecified are blocked in every spelling", async () => {
  for (const ip of ["::1", "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001", "::", "0::0"]) {
    await assert.rejects(
      assertSafeNavigationUrl(`http://[${ip}]/`), /blocked address/);
  }
  // A public IPv6 literal stays allowed.
  assert.equal(
    (await assertSafeNavigationUrl("http://[2606:4700:4700::1111]/")).hostname,
    "[2606:4700:4700::1111]");
});

test("row 13: bracketed IPv6 forms are judged by the blocklist, not rejected by accident", async () => {
  // Bracketed mapped loopback: blocked by the blocklist, with the
  // "blocked address" reason (not "cannot resolve host").
  await assert.rejects(
    assertSafeNavigationUrl("http://[::ffff:127.0.0.1]/"), /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://[::ffff:10.0.0.1]/"), /blocked address/);
  await assert.rejects(
    assertSafeNavigationUrl("http://[::ffff:100.100.100.200]/"), /blocked address/);
  // Bracketed mapped public address: allowed (WHATWG normalises
  // the dotted-quad tail to hex groups in the hostname).
  assert.equal(
    (await assertSafeNavigationUrl("http://[::ffff:8.8.8.8]/")).hostname,
    "[::ffff:808:808]");
});

// Row 74: simultaneous lookups for the same host share one DNS
// query pair (a page load fires dozens of subresource checks to
// one host in parallel), but nothing is cached past the lookup —
// a later check resolves fresh, so no stale public verdict can
// survive a DNS flip to a private address.
test("row 74: concurrent same-host checks coalesce, later checks re-resolve", async () => {
  const coalesceDns = await startFakeDns({
    "coalesce.example": "93.184.216.34",
  });
  try {
    const opts = { dnsServers: [coalesceDns.address] };
    await Promise.all(Array.from({ length: 20 }, () =>
      assertSafeNavigationUrl("https://coalesce.example/x", opts)));
    const afterBurst = coalesceDns.queries("coalesce.example");
    assert.ok(afterBurst <= 2,
      `20 concurrent checks sent ${afterBurst} DNS queries, expected one A+AAAA pair`);
    await assertSafeNavigationUrl("https://coalesce.example/y", opts);
    assert.ok(coalesceDns.queries("coalesce.example") > afterBurst,
      "a check after the burst must resolve fresh (no verdict cache)");
  } finally {
    await coalesceDns.close();
  }
});

// v3.9.27 stage 5: local / single-label / trailing-dot hostnames are
// blocked before DNS (Chrome could expand them via /etc/hosts or
// search domains, which the pure-DNS guard cannot see).
test("stage5: local, single-label and trailing-dot hosts are blocked", async () => {
  for (const url of [
    "http://localhost./admin",
    "http://foo.localhost./",
    "http://ip6-localhost/",
    "http://ip6-loopback/",
    "http://printer.local/",
    "http://db.internal/",
    "http://router.lan/",
    "http://intranet/",
    "http://metadata/",
    "https://example.com./", // trailing dot on a public name: see below
  ]) {
    if (url.includes("example.com")) continue;
    await assert.rejects(
      assertSafeNavigationUrl(url, { dnsServers: [dns.address] }),
      (err) => err.code === "blocked", url);
  }
  // The server's own hostname is blocked even with a public suffix.
  await assert.rejects(
    assertSafeNavigationUrl("https://myserver.example.com/", {
      dnsServers: [dns.address], ownHostname: "myserver.example.com",
    }), (err) => err.code === "blocked");
  // A trailing dot on a genuinely public name still works.
  const u = await assertSafeNavigationUrl("https://example.com./", {
    dnsServers: [dns.address],
  });
  assert.equal(u.hostname, "example.com.");
});

test("stage5: websocket URLs get the same guard", async () => {
  await assert.rejects(
    assertSafeNavigationUrl("ws://127.0.0.1:9222/devtools",
      { allowWebSocket: true }),
    (err) => err.code === "blocked");
  await assert.rejects(
    assertSafeNavigationUrl("wss://localhost./socket",
      { allowWebSocket: true }),
    (err) => err.code === "blocked");
  const u = await assertSafeNavigationUrl("wss://example.com/socket", {
    allowWebSocket: true, dnsServers: [dns.address],
  });
  assert.equal(u.protocol, "wss:");
  // Without allowWebSocket, ws: is still refused for navigation.
  await assert.rejects(assertSafeNavigationUrl("ws://example.com/"));
});

test("stage5: extra IPv6 special ranges are blocked", () => {
  for (const ip of ["ff02::1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1",
                    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
                    "2001:db8::1", "100::1"]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
});

test("stage5: hosts-file answer behind a DNS miss is blocked", async () => {
  const dns2 = await startFakeDns({});
  try {
    await assert.rejects(
      assertSafeNavigationUrl("https://sneaky.example/", {
        dnsServers: [dns2.address],
        systemLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }), (err) => err.code === "blocked");
    const u = await assertSafeNavigationUrl("https://sneaky.example/", {
      dnsServers: [dns2.address],
      systemLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    assert.equal(u.hostname, "sneaky.example");
  } finally {
    await dns2.close();
  }
});
