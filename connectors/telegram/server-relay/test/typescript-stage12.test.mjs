// Stage 12: TypeScript sources exist for the sensitive libs and the
// panel/WebApp clients, and the shipped JS is the prebuilt output
// (owner's server never installs a compiler).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pairs = [
  ["src/lib/auth.ts", "lib/auth.js"],
  ["src/lib/initdata.ts", "lib/initdata.js"],
  ["src/lib/ssrf.ts", "lib/ssrf.js"],
  ["src/lib/panel.ts", "lib/panel.js"],
  ["src/lib/downloads.ts", "lib/downloads.js"],
  ["src/client/app.ts", "public/app.js"],
  ["src/client/panel.ts", "public/panel.js"],
];

test("stage12 TS sources and generated JS headers", () => {
  for (const [src, out] of pairs) {
    assert.ok(fs.existsSync(path.join(root, src)), `missing ${src}`);
    const body = fs.readFileSync(path.join(root, out), "utf8");
    assert.ok(body.startsWith("// GENERATED from TypeScript source"),
      `${out} is not marked generated; run npm run build`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(pkg.devDependencies.typescript, "typescript must be a pinned devDependency");
  assert.equal(pkg.dependencies.typescript, undefined,
    "compiler must not be a runtime dependency on the owner's server");
});
