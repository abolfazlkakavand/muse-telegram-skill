import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDownloads, sanitizeName } from "../lib/downloads.js";

test("sanitizeName strips traversal", () => {
  assert.equal(sanitizeName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeName("a/b\\c.txt"), "c.txt");
});

test("registry completes, lists without paths, deletes file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
  const d = createDownloads({ dir });
  const p = path.join(dir, "guid1");
  fs.writeFileSync(p, "hello");
  d.willBegin("guid1", "report.pdf");
  d.progress("guid1", 5, 5, "completed", p);
  const list = d.list();
  assert.equal(list[0].state, "completed");
  assert.equal(list[0].name, "report.pdf");
  assert.equal(list[0].filePath, undefined);
  assert.equal(d.remove("guid1"), true);
  assert.equal(fs.existsSync(p), false);
});

test("path outside spool is rejected; cap and prune work", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
  const d = createDownloads({ dir, maxBytes: 10, ttlMs: 1000 });
  d.willBegin("g2", "x.bin", 0);
  d.progress("g2", 11, 11, "completed", "/etc/passwd", 0);
  assert.equal(d.get("g2").filePath, null);
  assert.equal(d.overCap("g2"), true);
  assert.equal(d.prune(5000), 1);
});
