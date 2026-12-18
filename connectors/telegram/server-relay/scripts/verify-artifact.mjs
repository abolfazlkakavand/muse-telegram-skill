// Verify the prebuilt relay artifact against ARTIFACT.sha256
// (language-exec stage 13). Run on the owner's server by
// hooks/browser-relay-update.sh after `git pull` + `npm ci` and
// BEFORE the relay restarts: a mismatch means the checked-out
// generated JS is not the artifact that was built from src/**,
// so the update fails and rolls back instead of restarting
// into unknown code. Also runnable by hand:
//   node scripts/verify-artifact.mjs
// Exit 0 = every listed file matches and no generated file is
// missing from (or extra to) the manifest.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifestPath = path.join(root, "ARTIFACT.sha256");

function expectedFiles() {
  const libJs = fs.readdirSync(path.join(root, "lib"))
    .filter((f) => f.endsWith(".js")).map((f) => `lib/${f}`);
  const publicAssets = fs.readdirSync(path.join(root, "public"))
    .filter((f) => f.endsWith(".js") || f.endsWith(".html"))
    .map((f) => `public/${f}`);
  return ["server.js", ...libJs, ...publicAssets].sort();
}

const problems = [];
let manifest;
try {
  manifest = fs.readFileSync(manifestPath, "utf8");
} catch {
  console.error("verify-artifact: ARTIFACT.sha256 is missing");
  process.exit(1);
}
const listed = new Map();
for (const line of manifest.split("\n")) {
  if (!line || line.startsWith("#")) continue;
  const m = line.match(/^([0-9a-f]{64})  (.+)$/);
  if (!m) { problems.push(`unparsable manifest line: ${line}`); continue; }
  listed.set(m[2], m[1]);
}
const expected = expectedFiles();
for (const rel of expected) {
  if (!listed.has(rel)) problems.push(`not in manifest: ${rel}`);
}
for (const [rel, want] of listed) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) { problems.push(`missing file: ${rel}`); continue; }
  const got = crypto.createHash("sha256")
    .update(fs.readFileSync(file)).digest("hex");
  if (got !== want) problems.push(`checksum mismatch: ${rel}`);
  if (!expected.includes(rel)) {
    problems.push(`unexpected file in manifest: ${rel}`);
  }
}
if (problems.length > 0) {
  for (const p of problems) console.error(`verify-artifact: ${p}`);
  process.exit(1);
}
console.log(`verify-artifact: OK (${listed.size} files match ARTIFACT.sha256)`);
