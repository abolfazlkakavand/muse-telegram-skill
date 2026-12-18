// Relay module (language-exec stages 11+13): sleep/log/safeEqual/client-IP/loopback helpers.
// TypeScript source (stage 13); lib/util.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.

import crypto from "node:crypto";
import type { RelayRequest } from "./types.js";

export const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
export const now = (): string => new Date().toISOString();
export const log = (msg: string): void => console.log(`[${now()}] ${msg}`);

export function safeEqual(a: unknown, b: unknown): boolean {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Forwarded headers (CF-Connecting-IP, X-Forwarded-For) are only
// believed when a proxy you control is in front: set TRUST_PROXY=1
// when nginx or Cloudflare terminates in front of the relay. The
// relay is directly exposed (0.0.0.0 + direct TLS, no nginx — see
// docs/server-browser-setup.md), so by default they are ignored:
// anyone on the internet can forge them, and a forged header used to
// pick the lockout key, so an attacker could lock the owner out with
// the correct secret (row 12). The direct socket address is the key
// unless TRUST_PROXY says a proxy is in front.
const TRUST_PROXY = process.env.TRUST_PROXY === "1"
  || process.env.TRUST_PROXY === "true";

// The client IP for auth logging and rate limiting. Without a trusted
// proxy in front this is the direct socket address — the only value
// the client cannot forge.
export function getClientIp(req: RelayRequest): string {
  if (TRUST_PROXY) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf) return cf.split(",")[0].trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}


export const LOOPBACK_HOSTS: Set<string> = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackAddr(addr: unknown): boolean {
  const a = String(addr || "").replace(/^::ffff:/, "").toLowerCase();
  return LOOPBACK_HOSTS.has(a);
}
