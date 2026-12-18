// SSRF guard: the browser runs on the owner's server, so it must never
// be sent to the server's own network — loopback, private (RFC1918),
// link-local (including the cloud metadata address 169.254.169.254),
// CGNAT (100.64/10, which carries the Alibaba metadata address
// 100.100.100.200), benchmarking (198.18/15), multicast (224/4),
// reserved (240/4, including the 255.255.255.255 broadcast address),
// IANA special (192.0.0/24), or the relay's own host. A public URL is
// checked before navigation (with DNS resolution, so a hostname
// pointing at a private address is caught too), and the final URL is
// checked again after navigation in case a public page redirected
// into the private range.
//
// DNS resolution goes through a Resolver (pure DNS) rather than
// dns.lookup (system getaddrinfo): the guard and the connection must
// be able to share one answer — see pinnedLookupFor (row 9) — and
// tests can point the resolver at a fake DNS server. Default: the
// system DNS servers; SSRF_DNS_SERVERS=host:port,... overrides them.
//
// Pure functions plus one async check, kept in their own module so they
// can be unit-tested without starting the relay.

import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolveHostOptions {
  dnsServers?: string[];
}

export interface PinnedLookupOptions {
  family?: number;
  hints?: number;
  all?: boolean;
  verbatim?: boolean;
}

export type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

export type PinnedLookup = (
  hostname: string,
  options: PinnedLookupOptions | PinnedLookupCallback,
  callback?: PinnedLookupCallback,
) => unknown;

export type SystemLookup = (host: string) => unknown;

export interface AssertSafeNavigationOptions {
  blockedHosts?: readonly string[];
  dnsServers?: string[];
  allowWebSocket?: boolean;
  systemLookup?: SystemLookup;
  ownHostname?: string;
}

export interface SsrfError extends Error {
  code?: string;
}

type Ipv6Groups = [number, number, number, number,
                   number, number, number, number];

const BLOCKED_V4: ReadonlyArray<readonly [readonly number[], number]> = [
  [[0, 0, 0, 0], 8],       // 0.0.0.0/8 "this network"
  [[10, 0, 0, 0], 8],      // 10/8
  [[100, 64, 0, 0], 10],   // 100.64/10 CGNAT (incl. Alibaba 100.100.100.200)
  [[127, 0, 0, 0], 8],     // 127/8 loopback
  [[169, 254, 0, 0], 16],  // 169.254/16 link-local (incl. metadata)
  [[172, 16, 0, 0], 12],   // 172.16/12
  [[192, 0, 0, 0], 24],    // 192.0.0/24 IANA special-purpose
  [[192, 168, 0, 0], 16],  // 192.168/16
  [[198, 18, 0, 0], 15],   // 198.18/15 benchmarking
  [[224, 0, 0, 0], 4],     // 224/4 multicast
  [[240, 0, 0, 0], 4],     // 240/4 reserved (incl. 255.255.255.255)
  [[255, 255, 255, 255], 32], // 255.255.255.255 broadcast (explicit)
];

function v4Blocked(octets: readonly number[]): boolean {
  for (const [prefix, bits] of BLOCKED_V4) {
    const fullBytes = Math.floor(bits / 8);
    let match = true;
    for (let i = 0; i < fullBytes; i++) {
      if (octets[i] !== prefix[i]) { match = false; break; }
    }
    if (match && bits % 8 !== 0) {
      const mask = 0xff << (8 - (bits % 8)) & 0xff;
      if (((octets[fullBytes] ?? 0) & mask)
          !== ((prefix[fullBytes] ?? 0) & mask)) match = false;
    }
    if (match) return true;
  }
  return false;
}

// Parse an IPv6 literal into eight 16-bit groups, or null if it is
// not a valid literal. Handles "::" compression and a dotted-quad
// tail (::ffff:127.0.0.1). String-prefix checks cannot see the
// loopback in its full form (0:0:0:0:0:0:0:1), so the guard works on
// groups, not on the raw string.
function parseIpv6(ip: string): Ipv6Groups | null {
  let s = String(ip).toLowerCase();
  const quad = s.match(/:((?:\d{1,3}\.){3}\d{1,3})$/);
  if (quad) {
    const octets = (quad[1] ?? "").split(".").map(Number);
    if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
    s = s.slice(0, quad.index) + ":"
      + (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16) + ":"
      + (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
  }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : [];
  if (parts.length === 1 && head.length !== 8) return null;
  // "::" must compress at least one group of zeros.
  if (parts.length === 2 && head.length + tail.length > 7) return null;
  const groups: number[] = [];
  for (const g of head) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  for (let i = 0; i < 8 - head.length - tail.length; i++) groups.push(0);
  for (const g of tail) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  if (groups.length !== 8) return null;
  return groups as Ipv6Groups;
}

function v6Blocked(groups: Ipv6Groups): boolean {
  if (groups.every((g) => g === 0)) return true; // :: unspecified
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1 loopback
  if (groups[0] >= 0xfe80 && groups[0] <= 0xfebf) return true; // fe80::/10 link-local
  if (groups[0] >= 0xfc00 && groups[0] <= 0xfdff) return true; // fc00::/7 unique-local
  if (groups[0] >= 0xff00) return true; // ff00::/8 multicast
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 (+ local-use 64:ff9b:1::/48)
  if (groups[0] === 0x2002) return true; // 6to4 2002::/16 (embeds an IPv4)
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true; // Teredo 2001::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation
  if (groups[0] === 0x2001 && (groups[1] & 0xfff0) === 0x0010) return true; // ORCHID
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // discard 100::/64
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d):
  // judge the embedded IPv4 address.
  if (groups.slice(0, 5).every((g) => g === 0)
      && (groups[5] === 0xffff || groups[5] === 0)) {
    return v4Blocked([(groups[6] >> 8) & 0xff, groups[6] & 0xff,
      (groups[7] >> 8) & 0xff, groups[7] & 0xff]);
  }
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    return v4Blocked(ip.split(".").map(Number));
  }
  if (version === 6) {
    const groups = parseIpv6(ip);
    // A literal net.isIP accepts but this parser cannot read is
    // treated as blocked: fail closed, never fail open.
    if (!groups) return true;
    return v6Blocked(groups);
  }
  return false;
}

// Resolve a hostname to all of its addresses (v4 + v6). A name with
// no record of either family resolves to [] (the caller turns that
// into "cannot resolve host").
//
// Row 64: a single family failing must not kill the whole lookup.
// us-east-1.signin.aws has A records but NO AAAA records (the AAAA
// answer is a CNAME + NODATA), and the old code only tolerated
// ENODATA/ENOTFOUND from one family — any other AAAA error
// (SERVFAIL, a resolver timeout, ...) made Promise.all reject, so
// assertSafeNavigationUrl threw "cannot resolve host" and the Fetch
// interceptor failed the document with BlockedByClient
// (ERR_BLOCKED_BY_CLIENT) even though the A records were public.
// Whether the AAAA answer surfaces as ENODATA or as another error
// varies by resolver, so the failure was intermittent: the same
// hostname passed a direct navigate and failed twice in the signup
// flow. Now each family is settled on its own (any error, or a hang
// past DNS_TIMEOUT_MS, contributes no addresses) and the lookup only
// fails when NO address at all could be resolved. Every resolved
// address is still checked against the blocklist by the caller, so
// the guard is not weakened: a hostname that resolves to a
// private/metadata address is still blocked.
// dnsServers (["127.0.0.1:5353"]) overrides the system servers for
// one call; otherwise SSRF_DNS_SERVERS (comma-separated) applies.
// Row 64 (follow-up): a transient DNS failure must not block a
// legitimate page. The Continue step of the AWS signup flow
// (us-east-1.signin.aws) was still failing the Fetch interceptor
// even after the per-family settle: the navigate endpoint (which
// awaits the check with no timeout) allowed the same hostname, but
// the Fetch interceptor (5 s race) failed it — the relay's DNS
// lookup is intermittent/slow (CNAME chain to an ELB, 60 s TTL),
// and a single glitch blocked the page. A real browser does no
// per-request DNS guard. One retry when a lookup returns no
// addresses quickly rescues a fast transient glitch. (No DNS
// verdict caching: caching would let the guard return a stale
// public verdict after DNS flips to a private address — the row-9
// TOCTOU hole. A hostname that DOES resolve to a private/metadata
// address is still blocked (definitive verdict); only "cannot
// resolve host" (we could not determine anything) is left for the
// caller to fail open on — see handleFetchPaused.
const DNS_RETRY_DELAY_MS = 250;
const DNS_RETRY_FAST_MS = 1500;

const DNS_TIMEOUT_MS = 4000;
// Row 74: in-flight coalescing. Every subresource request pauses
// for this check, and a page load fires dozens of requests to the
// same host in parallel — each used to send its own A+AAAA query
// pair and wait for it, serialising page load behind redundant
// DNS on a small server. Simultaneous lookups for the same host
// now share one query. This is NOT a verdict cache: the entry is
// deleted the moment the lookup settles, so the next request
// resolves fresh — no stale public verdict can outlive the lookup
// that produced it (the row-9 TOCTOU hole stays closed).
const inFlightLookups = new Map<string, Promise<ResolvedAddress[]>>();
export async function resolveHost(
  host: string,
  { dnsServers }: ResolveHostOptions = {},
): Promise<ResolvedAddress[]> {
  const serversKey = dnsServers
    ? dnsServers.join(",")
    : (process.env.SSRF_DNS_SERVERS || "");
  const key = `${String(host).toLowerCase()}|${serversKey}`;
  const existing = inFlightLookups.get(key);
  if (existing) return existing;
  const promise = resolveHostUncoalesced(host, { dnsServers });
  inFlightLookups.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlightLookups.get(key) === promise) inFlightLookups.delete(key);
  }
}

async function resolveHostUncoalesced(
  host: string,
  { dnsServers }: ResolveHostOptions = {},
): Promise<ResolvedAddress[]> {
  const lookup = async (): Promise<ResolvedAddress[]> => {
    const resolver = new dns.Resolver();
    const servers = dnsServers
      || (process.env.SSRF_DNS_SERVERS || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (servers.length > 0) resolver.setServers(servers);
    const settleFamily = (promise: Promise<string[]>): Promise<string[]> => {
      const settled = promise.then(
        (addrs) => (Array.isArray(addrs) ? addrs : []),
        (): string[] => [],
      );
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), DNS_TIMEOUT_MS);
        if (typeof timer.unref === "function") timer.unref();
      });
      return Promise.race([settled, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };
    const [v4, v6] = await Promise.all([
      settleFamily(resolver.resolve4(host)),
      settleFamily(resolver.resolve6(host)),
    ]);
    return [
      ...v4.map((address): ResolvedAddress => ({ address, family: 4 })),
      ...v6.map((address): ResolvedAddress => ({ address, family: 6 })),
    ];
  };
  const t0 = Date.now();
  let addrs = await lookup();
  // A fast empty answer is usually a transient glitch (a slow
  // timeout is not retried: it would blow the Fetch race). One
  // retry, then the caller decides (fail open on unresolvable).
  if (addrs.length === 0 && Date.now() - t0 < DNS_RETRY_FAST_MS) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, DNS_RETRY_DELAY_MS);
    });
    addrs = await lookup();
  }
  return addrs;
}

// A dns.lookup-compatible function that answers with the addresses
// the guard already checked, for one hostname — so the connection
// that follows the check cannot be re-routed by a second DNS
// resolution (TOCTOU, row 9). Any other hostname falls through to
// the system resolver. The caller passes the addresses
// assertSafeCdpUrl / assertSafeNavigationUrl accepted.
export function pinnedLookupFor(host: string,
                                addresses: readonly unknown[],
                                ): PinnedLookup {
  const wanted = String(host).toLowerCase();
  const pinned = addresses.map((a) => String(a));
  return (hostname, options, callback) => {
    if (typeof options === "function") { callback = options; options = {}; }
    if (String(hostname).toLowerCase() !== wanted) {
      // dns/promises lookup has no callback overload in the types; the
      // cast keeps this call exactly as it was in the JS original.
      const lookup = dns.lookup as unknown as (
        h: string, o: PinnedLookupOptions, cb: PinnedLookupCallback,
      ) => unknown;
      return lookup(hostname, options, callback as PinnedLookupCallback);
    }
    const family = (options && options.family) || 0;
    const matching = pinned.filter((a) => family === 0 || net.isIP(a) === family);
    if (matching.length === 0) {
      const err = new Error(
        `pinned lookup: no address for family ${family}`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      return callback!(err);
    }
    if (options && options.all) {
      return callback!(null, matching.map((address) => ({
        address, family: net.isIP(address),
      })));
    }
    return callback!(null, matching[0]!, net.isIP(matching[0]!));
  };
}

// Throws when the URL must not be opened in the browser. blockedHosts
// are hostnames to refuse (e.g. the relay's own public host).
// The thrown error carries a code so callers can tell a DEFINITIVE
// block from a transient DNS failure: "blocked" (the hostname or a
// resolved address is on the blocklist — always fail closed) vs
// "unresolvable" (DNS could not resolve the hostname at all — the
// caller may fail open, because Chrome uses the same system DNS and
// cannot connect to an address it cannot resolve either; see
// handleFetchPaused). "bad url" / "only http(s)" carry no code and
// are always fail-closed.
function ssrfError(message: string, code?: string): SsrfError {
  const err = new Error(message) as SsrfError;
  if (code) err.code = code;
  return err;
}

// Row 68: the URL length cap was 2048, which is too low for
// real-world authorize URLs. The AWS signup "Continue with email"
// step navigates to us-east-1.signin.aws with OAuth parameters
// (state, redirect_uri, client_id, ...) that push the URL past
// 2048 characters, so assertSafeNavigationUrl threw "bad url" (no
// code) and the Fetch interceptor failed the document with
// BlockedByClient — even though the hostname resolves to public
// IPs and the DNS check passes. A short direct navigate to the
// same hostname worked, which is what made the block look like a
// DNS problem (rows 64 / 64 follow-up chased DNS; the real cause
// was the length cap). 8192 matches the common practical limit
// (Apache LimitRequestLine 8190, nginx 8k buffers) and leaves
// ample room for authorize URLs while still rejecting absurd
// ones. The length cap is a sanity check only — it never bypasses
// the blocklist: a long URL to a private address is still blocked
// (see the row-68 tests).
const MAX_URL_LENGTH = 8192;


export function normalizeHostname(host: unknown): string {
  let h = String(host || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return h.replace(/\.+$/, "");
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa",
  ".lan", ".intranet", ".corp", ".home", ".localdomain"];
const LOCAL_NAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback",
  "broadcasthost", "localdomain"]);

// Hostnames that must never be resolved by Chrome at all: local names,
// single-label names (which Chrome/NSS can expand through /etc/hosts or
// search domains — the pure-DNS guard cannot see those answers), the
// server's own hostname, and operator-blocked hosts. Trailing dots are
// normalized first, so "localhost." cannot slip past.
export function isLocalOrBlockedHostname(
  host: unknown,
  blockedHosts: readonly unknown[] = [],
  ownHostname: unknown = os.hostname(),
): boolean {
  const h = normalizeHostname(host);
  if (!h) return true;
  if (net.isIP(h)) return isBlockedIp(h);
  if (LOCAL_NAMES.has(h)) return true;
  if (LOCAL_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  if (!h.includes(".")) return true; // single-label: hosts/search-domain risk
  const own = normalizeHostname(ownHostname);
  if (own && (h === own || h === `${own}.local`)) return true;
  return blockedHosts.some((b) => h === normalizeHostname(b));
}

async function systemLookupAddresses(
  host: string,
  injected?: SystemLookup,
): Promise<string[]> {
  const lookup: SystemLookup = injected
    || ((h: string) => dns.lookup(h, { all: true, verbatim: true }));
  try {
    const result: unknown = await Promise.race([
      Promise.resolve().then(() => lookup(host)),
      new Promise<unknown[]>((resolve) => {
        const t = setTimeout(() => resolve([]), 2000);
        if (typeof t.unref === "function") t.unref();
      }),
    ]);
    if (!Array.isArray(result)) return [];
    return (result as unknown[])
      .map((a): unknown => (typeof a === "string" ? a
        : (a as { address?: unknown } | null)?.address))
      .filter((a): a is string => typeof a === "string" && a.length > 0);
  } catch { return []; }
}

export async function assertSafeNavigationUrl(
  urlString: unknown,
  { blockedHosts = [], dnsServers, allowWebSocket = false, systemLookup,
    ownHostname }: AssertSafeNavigationOptions = {},
): Promise<URL> {
  if (typeof urlString !== "string" || urlString.length === 0
      || urlString.length > MAX_URL_LENGTH) {
    throw new Error("bad url");
  }
  let u: URL;
  try {
    u = new URL(urlString);
  } catch {
    throw new Error("bad url");
  }
  const schemes = allowWebSocket
    ? ["http:", "https:", "ws:", "wss:"] : ["http:", "https:"];
  if (!schemes.includes(u.protocol)) {
    throw new Error(allowWebSocket ? "only http(s)/ws(s) allowed" : "only http(s) allowed");
  }
  // WHATWG URLs keep the brackets on an IPv6 literal hostname
  // ("[::1]"); strip them before the IP check, or a loopback
  // literal slips past as an unresolvable name.
  const host = normalizeHostname(u.hostname);
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw ssrfError("blocked address", "blocked");
    return u;
  }
  if (isLocalOrBlockedHostname(host, blockedHosts, ownHostname)) {
    throw ssrfError("blocked host", "blocked");
  }
  let addrs: ResolvedAddress[];
  try {
    addrs = await resolveHost(host, { dnsServers });
  } catch {
    throw ssrfError("cannot resolve host", "unresolvable");
  }
  if (!addrs || addrs.length === 0) {
    // Pure DNS saw nothing, but Chrome uses NSS (/etc/hosts, mDNS,
    // search domains). Mirror that lookup before declaring the name
    // unresolvable, so a hosts-file entry pointing at a private
    // address is a definitive block, not a fail-open. Skipped when a
    // caller pinned explicit DNS servers (tests), unless it injects
    // a system lookup of its own.
    if ((!dnsServers && !process.env.SSRF_DNS_SERVERS) || systemLookup) {
      const sys = await systemLookupAddresses(host, systemLookup);
      if (sys.length > 0) {
        for (const address of sys) {
          if (isBlockedIp(address)) throw ssrfError("blocked address", "blocked");
        }
        return u;
      }
    }
    throw ssrfError("cannot resolve host", "unresolvable");
  }
  for (const a of addrs) {
    if (isBlockedIp(a.address)) throw ssrfError("blocked address", "blocked");
  }
  return u;
}
