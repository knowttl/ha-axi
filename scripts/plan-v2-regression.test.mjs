import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const doc = readFileSync(new URL("../docs/plan-v2.md", import.meta.url), "utf8");
const section = (id) => {
  const start = doc.indexOf(`### ${id} `);
  assert.ok(start >= 0, `missing ${id}`);
  const end = doc.indexOf("\n### ", start + 5);
  const stop = doc.indexOf("\n## ", start + 5);
  const cut = [end, stop].filter((n) => n >= 0).sort((a, b) => a - b)[0];
  return doc.slice(start, cut ?? doc.length);
};

test("R1-F1 hosted secret restrictions gate v2.0 hosting on named Artium adapter checks", () => {
  const s = section("S3.3");
  assert.match(s, /--secret-env.+refused/);
  assert.match(s, /outside the per-call TMPDIR.+refused/);
  assert.match(s, /not be offered through Artium until/);
});

test("R1-F2 menu option exclusivity names only payload and secret flags", () => {
  const s = section("S2.7");
  assert.match(s, /`--menu-option` is exclusive with `--payload-file`, `--stdin`, `--secret-env` and `--secret-file`/);
  assert.ok(!/exclusive with the others/.test(s));
});
