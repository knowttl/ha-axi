import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { STEPS } from "../scripts/gate.ts";

const selected = [...STEPS, "rule-proofs", "check:artium"];
const base = "1234567890abcdef".repeat(2) + "12345678";
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

it("keeps the full check inventory in gate order without duplicates", () => {
  expect(json("checks.inventory.json")).toStrictEqual(selected);
  expect(selected).toHaveLength(11);
  expect(new Set(selected).size).toBe(selected.length);
});

describe("observed validation evidence", () => {
  let root: string;
  let channel: string;
  let evidence: string;
  let report: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ha-axi-validation-"));
    channel = join(root, "channel");
    mkdirSync(channel);
    evidence = join(channel, "observed.json");
    report = join(channel, "checks-report.json");
    copyFileSync("checks.inventory.json", join(root, "checks.inventory.json"));
    writeFileSync(join(root, "pnpm"), `#!/bin/sh
if env | grep -Eq '^ARCHON_VALIDATION_(EVIDENCE_.*|BASE_SHA|MODE)='; then exit 2; fi
echo "$3" >> "$PWD/ran"
test "$3" != "$FAIL_STEP"
`, { mode: 0o755 });
    return () => { rmSync(root, { recursive: true, force: true }); };
  });

  function check(overrides: NodeJS.ProcessEnv = {}) {
    return spawnSync(process.execPath, [resolve("scripts/check.ts")], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH ?? ""}`,
        GIT_DIR: gitDir,
        ARCHON_VALIDATION_EVIDENCE_PATH: evidence,
        ARCHON_VALIDATION_EVIDENCE_EXTRA: "private",
        ARCHON_VALIDATION_BASE_SHA: base,
        ARCHON_VALIDATION_MODE: "full",
        FAIL_STEP: "",
        ...overrides,
      },
    });
  }

  function expectResults(executed: readonly string[], failing?: string) {
    expect(readFileSync(join(root, "ran"), "utf8").trim().split("\n").sort()).toEqual([...executed].sort());
    expect(json(report)).toStrictEqual({
      checks: executed.map((name) => ({ name, status: name === failing ? "failed" : "passed" })),
    });
    const reason: unknown = expect.stringMatching(/\S/);
    expect(json(evidence)).toStrictEqual({
      schema_version: 1,
      mode: "full",
      base_sha: base,
      head_sha: head,
      selected,
      executed,
      skipped: selected.slice(executed.length).map((name) => ({ name, reason })),
      full_fallback: false,
      result: failing === undefined ? "passed" : "failed",
      reports: [{ format: "native", path: "checks-report.json" }],
    });
  }

  it("isolates every child and replaces both files without modifying the old inodes", () => {
    const previous = join(root, "previous");
    writeFileSync(previous, "previous");
    linkSync(previous, evidence);
    linkSync(previous, report);
    const run = check();
    expect(run.status, run.stderr + run.stdout).toBe(0);
    expectResults(selected);
    expect(readFileSync(previous, "utf8")).toBe("previous");
    expect(readdirSync(channel).sort()).toEqual(["checks-report.json", "observed.json"]);
  });

  it.each([
    { failing: "lint", executed: STEPS },
    { failing: "rule-proofs", executed: [...STEPS, "rule-proofs"] },
    { failing: "check:artium", executed: selected },
  ])("reports only the checks run when $failing fails", ({ failing, executed }) => {
    const run = check({ FAIL_STEP: failing, ARCHON_VALIDATION_MODE: undefined });
    expect(run.status, run.stderr).toBe(1);
    expectResults(executed, failing);
  });

  it.each([undefined, ""])("writes no artifacts for a path of %j", (path) => {
    const run = check({ ARCHON_VALIDATION_EVIDENCE_PATH: path });
    expect(run.status, run.stderr + run.stdout).toBe(0);
    expect(readdirSync(root).sort()).toEqual(["channel", "checks.inventory.json", "pnpm", "ran"]);
    expect(readdirSync(channel)).toEqual([]);
  });

  it.each([undefined, "", "  "])("defaults base and mode when supplied as %j", (value) => {
    const run = check({ ARCHON_VALIDATION_BASE_SHA: value, ARCHON_VALIDATION_MODE: value });
    expect(run.status, run.stderr + run.stdout).toBe(0);
    expect(json(evidence)).toMatchObject({ base_sha: head, head_sha: head, mode: "full" });
  });

  it("rejects a malformed non-empty base before publishing either artifact", () => {
    const run = check({ ARCHON_VALIDATION_BASE_SHA: "invalid" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("40-character hexadecimal");
    expect(readdirSync(channel)).toEqual([]);
  });

  it.each([
    { drift: "a missing", inventory: selected.slice(1) },
    { drift: "an extra", inventory: [...selected, "extra"] },
  ])("rejects $drift check ID without leaving evidence or temporary files", ({ inventory }) => {
    writeFileSync(join(root, "checks.inventory.json"), JSON.stringify(inventory));
    const run = check({ ARCHON_VALIDATION_EVIDENCE_PATH: join(channel, "evidence.json") });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("checks.inventory.json must match the full check runner");
    expect(readdirSync(channel)).toEqual([]);
  });

  it("cleans up after a failed report rename without publishing evidence", () => {
    mkdirSync(report);
    expect(check().status).toBe(1);
    expect(readdirSync(channel)).toEqual(["checks-report.json"]);
  });

  it("publishes the report first and cleans up after a failed evidence rename", () => {
    mkdirSync(evidence);
    expect(check().status).toBe(1);
    expect(json(report)).toEqual({ checks: selected.map((name) => ({ name, status: "passed" })) });
    expect(readdirSync(channel).sort()).toEqual(["checks-report.json", "observed.json"]);
  });
});
