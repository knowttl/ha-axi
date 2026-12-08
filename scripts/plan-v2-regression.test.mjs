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

test("R0-F1 grants unit does not require inventory entries", () => {
  const s = section("S2.1");
  assert.ok(!/artium-inventory/.test(s));
  assert.match(s, /no drift/);
});

test("R0-F2 abort has no entry-id and step lists kind and entry-id", () => {
  const abort = section("S2.8").split("\n").filter((l) => /flows abort/.test(l)).join("\n");
  assert.ok(!/--entry-id/.test(abort));
  const step = section("S2.7");
  assert.match(step, /--kind/);
  assert.match(step, /--entry-id/);
});

test("R0-F3 hosted secret restrictions are not claimed as proven here", () => {
  const s = section("S3.3");
  assert.ok(!/marks the new write commands/.test(s));
  assert.match(s, /Artium adapter/);
  assert.match(doc.slice(doc.indexOf("## Gaps")), /Artium adapter/);
});

test("R0-F4 harness does not load the component before it exists", () => {
  assert.ok(!/ha_axi_probe/.test(section("S4.2")));
  const s = section("S4.4");
  assert.match(s, /ha_axi_probe/);
  assert.match(s, /configuration\.yaml/);
});

test("R0-F5 renderer masks defaults of password selectors", () => {
  const s = section("S2.5");
  assert.match(s, /default/);
  assert.match(s, /pin/);
  assert.match(s, /\[SECRET default\]/);
});
