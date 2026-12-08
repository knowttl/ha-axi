import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findGateNameOffenders } from "./support/gate-name.ts";

describe("retired gate name", () => {
  it("is absent from instruction files and docs, and its config file is gone", () => {
    const offenders = findGateNameOffenders(".");
    expect(offenders, `retired gate still referenced: ${offenders.join(", ")}`).toEqual([]);
  });

  it("scans guides named like a changelog and every markdown extension", () => {
    const root = mkdtempSync(join(tmpdir(), "ha-axi-gate-"));
    try {
      mkdirSync(join(root, "docs", "design"), { recursive: true });
      writeFileSync(join(root, "docs", "changelogging-guide.md"), "ok\nrun no-mistakes\n");
      writeFileSync(join(root, "docs", "guide.MD"), "no-mistakes gate\n");
      writeFileSync(join(root, "docs", "notes.markdown"), "no-mistakes gate\n");
      writeFileSync(join(root, "docs", "CHANGELOG.md"), "no-mistakes\n");
      writeFileSync(join(root, "docs", "design", "d.md"), "no-mistakes\n");
      expect(findGateNameOffenders(root).sort()).toEqual(["docs/changelogging-guide.md:2", "docs/guide.MD:1", "docs/notes.markdown:1"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
