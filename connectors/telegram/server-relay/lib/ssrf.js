// SSRF guard: the browser runs on the owner's server, so it must never
// be sent to the server's own network — loopback, private (RFC1918),
// link-local (including the cloud metadata address 169.254.169.254),
// or the relay's own host. A public URL is checked before navigation
// (with DNS resolution, so a hostname pointing at a private address
// is caught too), and the final URL is checked again after navigation
// in case a public page redirected into the private range.
//
// Pure functions plus one async check, kept in their own module so they
// can be unit-tested without starting the relay.

import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_V4 = [
  [[0, 0, 0, 0], 8],      // 0.0.0.0/8 "this network"
  [[10, 0, 0, 0], 8],     // 10/8
  [[127, 0, 0, 0], 8],    // 127/8 loopback
  [[169, 254, 0, 0], 16], // 169.254/16 link-local (incl. metadata)
  [[172, 16, 0, 0], 12],  // 172.16/12
  [[192, 168, 0, 0], 16], // 192.168/16
];

function v4Blocked(octets) {
  for (const [prefix, bits] of BLOCKED_V4) {
    const fullBytes = Math.floor(bits / 8);
    let match = true;
    for (let i = 0; i < fullBytes; i++) {
      if (octets[i] !== prefix[i]) { match = false; break; }
    }
    if (match && bits % 8 !== 0) {
      const mask = 0xff << (8 - (bits % 8)) & 0xff;
      if ((octets[fullBytes] & mask) !== (prefix[fullBytes] & mask)) match = false;
    }
    if (match) return true;
  }
  return false;
}

export function isBlockedIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    return v4Blocked(ip.split(".").map(Number));
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fe8") || lower.startsWith("fe9")
        || lower.startsWith("fea") || lower.startsWith("feb")) return true; // fe80::/10
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7
    if (lower.startsWith("::ffff:")) {
      // IPv4-mapped IPv6: judge the embedded IPv4 address.
      return isBlockedIp(lower.slice("::ffff:".length));
    }
  }
  return false;
}

// Throws when the URL must not be opened in the browser. blockedHosts
// are hostnames to refuse (e.g. the relay's own public host).
export async function assertSafeNavigationUrl(urlString, { blockedHosts = [] } = {}) {
  if (typeof urlString !== "string" || urlString.length === 0
      || urlString.length > 2048) {
    throw new Error("bad url");
  }
  let u;
  try {
    u = new URL(urlString);
  } catch {
    throw new Error("bad url");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("only http(s) allowed");
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("blocked host");
  }
  for (const b of blockedHosts) {
    if (host === String(b).toLowerCase()) throw new Error("blocked host");
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error("blocked address");
    return u;
  }
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new Error("cannot resolve host");
  }
  if (!addrs || addrs.length === 0) throw new Error("cannot resolve host");
  for (const a of addrs) {
    if (isBlockedIp(a.address)) throw new Error("blocked address");
  }
  return u;
}
