import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { STEPS } from "../scripts/gate.ts";
import { pnpm, type RunResult } from "../scripts/run.ts";

const { packageManager } = z.object({ packageManager: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8")));
const IMPORT = 'import { describe, expect, it } from "vitest";\n';
const PASSING = `${IMPORT}it("runs", () => { expect(1 + 1).toBe(2); });\n`;
const script = (file: string): string => `node ${JSON.stringify(resolve(file))}`;

describe("pnpm run check without Archon evidence", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ha-axi-false-green-"));
    mkdirSync(join(root, "test"));
    mkdirSync(join(root, "node_modules"));
    symlinkSync(resolve("node_modules/vitest"), join(root, "node_modules/vitest"), "dir");
    writeFileSync(
      join(root, "vitest.config.ts"),
      'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["test/**/*.test.ts"], passWithNoTests: true } });\n',
    );
    return () => { rmSync(root, { recursive: true, force: true }); };
  });

  function check(suites: Readonly<Record<string, string>>, overrides: Readonly<Record<string, string | undefined>> = {}): Promise<RunResult> {
    for (const [file, content] of Object.entries(suites)) writeFileSync(join(root, "test", file), content);
    const scripts = {
      ...Object.fromEntries([...STEPS, "rule-proofs", "check:artium"].map((step) => [step, "true"])),
      check: script("scripts/check.ts"),
      test: script("scripts/test-suite.ts"),
      ...overrides,
    };
    writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, type: "module", packageManager, scripts }));
    return pnpm(["run", "check"], root);
  }

  it("passes when every check passes and every suite executes a test", async () => {
    const { code, output } = await check({ "passing.test.ts": PASSING });
    expect(output).toContain("pass test\n");
    expect(output).toContain("check passed\n");
    expect(code).toBe(0);
  }, 60_000);

  it.each([
    ["an empty run", {}, "EMPTY_RUN no test file ran"],
    ["an empty suite beside a passing suite", { "passing.test.ts": PASSING, "empty.test.ts": "export {};\n" }, "EMPTY_SUITE test/empty.test.ts executed no tests"],
    [
      "a suite holding only an empty skipped block beside a passing suite",
      { "passing.test.ts": PASSING, "empty.test.ts": `${IMPORT}describe.skip("block", () => {});\n` },
      "EMPTY_SUITE test/empty.test.ts executed no tests",
    ],
    [
      "an unexpected skip beside passing tests",
      { "passing.test.ts": `${PASSING}describe("block", () => { it.skip("held", () => {}); });\n` },
      "UNEXPECTED_SKIP test/passing.test.ts > block > held",
    ],
    ["a todo beside passing tests", { "passing.test.ts": `${PASSING}it.todo("later");\n` }, "UNEXPECTED_SKIP test/passing.test.ts > later"],
  ])("rejects %s", async (_case, suites, diagnostic) => {
    const { code, output } = await check(suites);
    expect(output).toContain("FAIL test\n");
    expect(output).toContain(diagnostic);
    expect(output).toContain("check failed\n");
    expect(code).toBe(1);
  }, 60_000);

  it.each([
    ["a missing required check", "lint", undefined],
    ["a failing required check", "lint", "exit 3"],
    ["a missing required follow-up check", "rule-proofs", undefined],
    ["a failing required follow-up check", "rule-proofs", "exit 3"],
  ])("rejects %s", async (_case, step, command) => {
    const { code, output } = await check({ "passing.test.ts": PASSING }, { [step]: command });
    expect(output).toContain("pass test\n");
    expect(output).toContain("check failed\n");
    expect(output).not.toContain("check passed");
    expect(code).toBe(1);
  }, 60_000);
});

it("refuses a filtered run so a partial selection never counts as the full suite", async () => {
  const { code, output } = await pnpm(["run", "test", "no-such-suite"], process.cwd());
  expect(output).toContain("FILTERED_RUN");
  expect(code).toBe(1);
}, 60_000);
