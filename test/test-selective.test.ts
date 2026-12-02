import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOCS_ONLY_EXACT_FILES,
  FEATURE_TESTS,
  FULL_SUITE_EXACT_FILES,
  FULL_SUITE_PREFIXES,
  listTestFiles,
  selectTests,
} from "../scripts/test-selective.ts";
import { runNode } from "./support/run.ts";

const REPO_ROOT = process.cwd();
const ALL_TESTS = listTestFiles(REPO_ROOT);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function git(args: readonly string[], cwd: string): void {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function initGitFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-selective-"));
  tempDirs.push(dir);
  git(["init", "-b", "main"], dir);
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "src/features/dashboards"), { recursive: true });
  mkdirSync(join(dir, "src/core/transport"), { recursive: true });
  mkdirSync(join(dir, "test/integration"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module" }));
  writeFileSync(join(dir, "vitest.config.ts"), 'export default { test: { include: ["test/**/*.test.ts"] } };\n');
  writeFileSync(join(dir, "docs/guide.md"), "initial\n");
  writeFileSync(join(dir, "src/features/dashboards/commands.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "src/core/transport/rest.ts"), "export const y = 1;\n");
  writeFileSync(join(dir, "test/dashboards.test.ts"), "export {};\n");
  writeFileSync(join(dir, "test/integration/extra-importer.test.ts"), 'import { x } from "../../src/features/dashboards/commands.ts";\nexport const seen = x;\n');
  writeFileSync(join(dir, "test/cli.test.ts"), "export {};\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  git(["add", "."], dir);
  git(["commit", "-m", "init"], dir);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"], dir);
  return dir;
}

describe("test:selective selection policy", () => {
  it("maps every feature directory under src/features/ to existing test files", () => {
    const features = readdirSync(join(REPO_ROOT, "src/features"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(Object.keys(FEATURE_TESTS).sort()).toEqual(features);
    for (const tests of Object.values(FEATURE_TESTS)) {
      expect(tests.length).toBeGreaterThan(0);
      for (const testFile of tests) {
        expect(ALL_TESTS).toContain(testFile);
      }
    }
  });

  it("returns mode none for an empty diff", () => {
    expect(selectTests([], ALL_TESTS)).toEqual({
      mode: "none",
      reason: "no changed files",
      changedFiles: [],
      tests: [],
    });
  });

  it.each([
    ...DOCS_ONLY_EXACT_FILES.map((file) => [file]),
    ["docs/testing.md"],
    ["docs/design/design.md", "README.md"],
  ])("skips tests for docs-only diff %j", (...files) => {
    const plan = selectTests(files, ALL_TESTS);
    expect(plan.mode).toBe("docs-only");
    expect(plan.tests).toEqual([]);
  });

  it("selects only the feature test for a leaf feature source file", () => {
    const plan = selectTests(["src/features/dashboards/commands.ts"], ALL_TESTS);
    expect(plan.mode).toBe("selective");
    expect(plan.tests).toEqual(["test/dashboards.test.ts"]);
  });

  it("unions Vitest dependency-graph matches including nested tests with indirect feature tests", () => {
    const plan = selectTests(["src/features/dashboards/commands.ts"], ALL_TESTS, ["test/integration/extra-importer.test.ts"]);
    expect(plan.mode).toBe("selective");
    expect(plan.tests).toEqual(["test/dashboards.test.ts", "test/integration/extra-importer.test.ts"]);
  });

  it("adds CLI and Artium contract tests when a feature descriptor changes", () => {
    const plan = selectTests(["src/features/dashboards/feature.ts"], ALL_TESTS);
    expect(plan.mode).toBe("selective");
    expect(plan.tests).toEqual(["test/artium.test.ts", "test/cli.test.ts", "test/dashboards.test.ts"]);
  });

  it("selects only the offline commissioning tests for commissioning script edits", () => {
    const plan = selectTests(["scripts/commissioning/probes.ts"], ALL_TESTS);
    expect(plan.mode).toBe("selective");
    expect(plan.tests.length).toBeGreaterThan(0);
    expect(plan.tests.every((test) => test.startsWith("test/live-commissioning"))).toBe(true);
  });

  it("selects only the edited test file when a single test file changes", () => {
    const plan = selectTests(["test/helpers.test.ts"], ALL_TESTS);
    expect(plan.mode).toBe("selective");
    expect(plan.tests).toEqual(["test/helpers.test.ts"]);
  });

  it("ignores docs files when mixed with a leaf source file", () => {
    const plan = selectTests(["README.md", "src/features/helpers/types.ts"], ALL_TESTS);
    expect(plan.mode).toBe("selective");
    expect(plan.tests).toEqual(["test/helpers.test.ts"]);
  });

  it.each(FULL_SUITE_EXACT_FILES)("falls back to the full suite when %s changes", (file) => {
    const plan = selectTests([file], ALL_TESTS);
    expect(plan.mode).toBe("full");
    expect(plan.tests).toEqual(ALL_TESTS);
  });

  it.each(FULL_SUITE_PREFIXES)("falls back to the full suite when a file under %s changes", (prefix) => {
    const plan = selectTests([`${prefix}example.ts`], ALL_TESTS);
    expect(plan.mode).toBe("full");
    expect(plan.tests).toEqual(ALL_TESTS);
  });

  it.each([
    "scripts/check.ts",
    "scripts/checks/boundaries.ts",
    "scripts/test-selective.ts",
    ".github/workflows/release-please.yml",
    "src/features/unknown/commands.ts",
    "src/features/constructor/commands.ts",
    "src/features/toString/commands.ts",
    "src/features/__proto__/commands.ts",
    "test/deleted-suite.test.ts",
  ])("falls back to the full suite for build, gate, inherited-key or unmapped file %s", (file) => {
    const plan = selectTests([file], ALL_TESTS);
    expect(plan.mode).toBe("full");
    expect(plan.tests).toEqual(ALL_TESTS);
  });

  it("falls back to the full suite when a leaf file and a shared file both change", () => {
    const plan = selectTests(["src/features/dashboards/commands.ts", "src/core/transport/rest.ts"], ALL_TESTS);
    expect(plan.mode).toBe("full");
    expect(plan.tests).toEqual(ALL_TESTS);
  });
});

describe("test:selective CLI against a git repo", () => {
  it("detects leaf with transitive imports, shared, docs-only and missing-base diffs", async () => {
    const dir = initGitFixture();

    const clean = await runNode(["scripts/test-selective.ts", "--dry-run", "--cwd", dir]);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain("test:selective [none]");

    writeFileSync(join(dir, "docs/guide.md"), "updated\n");
    const docs = await runNode(["scripts/test-selective.ts", "--dry-run", "--cwd", dir]);
    expect(docs.code).toBe(0);
    expect(docs.stdout).toContain("test:selective [docs-only]");
    expect(docs.stdout).toContain("skipping typecheck, lint and tests");

    writeFileSync(join(dir, "src/features/dashboards/commands.ts"), "export const x = 2;\n");
    const leaf = await runNode(["scripts/test-selective.ts", "--dry-run", "--cwd", dir]);
    expect(leaf.code).toBe(0);
    expect(leaf.stdout).toContain("test:selective [selective]");
    expect(leaf.stdout).toContain("test:selective: running test/dashboards.test.ts test/integration/extra-importer.test.ts");

    writeFileSync(join(dir, "src/core/transport/rest.ts"), "export const y = 2;\n");
    const shared = await runNode(["scripts/test-selective.ts", "--dry-run", "--cwd", dir]);
    expect(shared.code).toBe(0);
    expect(shared.stdout).toContain("test:selective [full]");
    expect(shared.stdout).toContain("shared path changed: src/core/transport/rest.ts");

    const missingBase = await runNode(["scripts/test-selective.ts", "--dry-run", "--base", "origin/does-not-exist", "--cwd", dir]);
    expect(missingBase.code).toBe(0);
    expect(missingBase.stdout).toContain("test:selective [full]");
    expect(missingBase.stdout).toContain("unable to diff against origin/does-not-exist");
  });

  it("falls back to the full suite when a shared file is renamed into docs/", async () => {
    const dir = initGitFixture();
    git(["mv", "src/core/transport/rest.ts", "docs/rest.ts"], dir);

    const renamed = await runNode(["scripts/test-selective.ts", "--dry-run", "--cwd", dir]);
    expect(renamed.code).toBe(0);
    expect(renamed.stdout).toContain("test:selective [full]");
    expect(renamed.stdout).toContain("shared path changed: src/core/transport/rest.ts");
  });
});
