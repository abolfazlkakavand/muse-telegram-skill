// Stage 13: the relay core (CDP/WebSocket/session/screencast/
// input modules + the server entry) is TypeScript under src/,
// the shipped JS is the prebuilt artifact, and ARTIFACT.sha256
// covers it so an update can verify before restarting. The
// owner's server never installs a compiler.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const core = ["cdp", "chrome", "config", "guard", "http", "keyboard",
  "page", "runtime-state", "screencast", "session", "stealth",
  "tabs", "util", "ws", "zoom"];

test("stage13 core TS sources and generated JS headers", () => {
  const pairs = [["src/server.ts", "server.js"],
    ...core.map((m) => [`src/lib/${m}.ts`, `lib/${m}.js`]),
    ["src/lib/types.ts", "lib/types.js"]];
  for (const [src, out] of pairs) {
    assert.ok(fs.existsSync(path.join(root, src)), `missing ${src}`);
    const body = fs.readFileSync(path.join(root, out), "utf8");
    assert.ok(body.startsWith("// GENERATED from TypeScript source"),
      `${out} is not marked generated; run npm run build`);
  }
  assert.ok(fs.existsSync(path.join(root, "src/lib/ws-types.d.ts")),
    "missing local ws type declarations");
  // No blanket suppression anywhere in the sources.
  const srcFiles = ["src/server.ts",
    ...fs.readdirSync(path.join(root, "src/lib"))
      .map((f) => `src/lib/${f}`),
    ...fs.readdirSync(path.join(root, "src/client"))
      .map((f) => `src/client/${f}`)];
  for (const rel of srcFiles) {
    const body = fs.readFileSync(path.join(root, rel), "utf8");
    assert.ok(!body.includes("@ts-nocheck"), `${rel} has @ts-nocheck`);
    assert.ok(!body.includes("@ts-ignore"), `${rel} has @ts-ignore`);
  }
});

test("stage13 checksum manifest matches the prebuilt artifact", () => {
  const manifest = fs.readFileSync(
    path.join(root, "ARTIFACT.sha256"), "utf8");
  const listed = new Map();
  for (const line of manifest.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(m, `unparsable manifest line: ${line}`);
    listed.set(m[2], m[1]);
  }
  const expected = ["server.js",
    ...fs.readdirSync(path.join(root, "lib"))
      .filter((f) => f.endsWith(".js")).map((f) => `lib/${f}`),
    ...fs.readdirSync(path.join(root, "public"))
      .filter((f) => f.endsWith(".js") || f.endsWith(".html"))
      .map((f) => `public/${f}`)].sort();
  assert.deepEqual([...listed.keys()].sort(), expected,
    "manifest must cover exactly the generated JS + public assets");
  for (const [rel, want] of listed) {
    const got = crypto.createHash("sha256")
      .update(fs.readFileSync(path.join(root, rel))).digest("hex");
    assert.equal(got, want, `checksum mismatch: ${rel}`);
  }
  assert.ok(fs.existsSync(path.join(root, "scripts/verify-artifact.mjs")),
    "missing artifact verify script");
});

test("stage13 typing levels and compiler stays a devDependency", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(pkg.devDependencies.typescript,
    "typescript must be a pinned devDependency");
  assert.equal(pkg.dependencies.typescript, undefined,
    "compiler must not be a runtime dependency on the owner's server");
  assert.match(pkg.scripts.typecheck, /tsconfig\.core\.json/);
  assert.match(pkg.scripts.verify, /verify-artifact/);
  // Stage-12 libs stay strict; the core is gradual but real.
  const strict = JSON.parse(
    fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
  assert.equal(strict.compilerOptions.strict, true);
  assert.deepEqual(strict.include.sort(), [
    "src/lib/auth.ts", "src/lib/downloads.ts", "src/lib/initdata.ts",
    "src/lib/panel.ts", "src/lib/ssrf.ts"]);
  const coreCfg = JSON.parse(
    fs.readFileSync(path.join(root, "tsconfig.core.json"), "utf8"));
  assert.equal(coreCfg.compilerOptions.noImplicitAny, true);
  assert.equal(coreCfg.compilerOptions.noUncheckedIndexedAccess, true);
  assert.equal(coreCfg.compilerOptions.strictFunctionTypes, true);
  assert.notEqual(coreCfg.compilerOptions.strict, true,
    "core is gradual: strictNullChecks is documented as still off");
});
