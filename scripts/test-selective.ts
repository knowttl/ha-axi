import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_BASE_REF = "origin/main";

export const FULL_SUITE_EXACT_FILES: readonly string[] = [
  "src/cli.ts",
  "package.json",
  "pnpm-lock.yaml",
  "vitest.config.ts",
  "tsconfig.json",
  "tsconfig.build.json",
  "eslint.config.ts",
  "artium-inventory.json",
  "axi-credential.schema.json",
];

export const FULL_SUITE_PREFIXES: readonly string[] = [
  "src/core/",
  "src/generated/",
  "test/support/",
  "test/fixtures/",
  "test/rule-proofs/",
];

export const DOCS_ONLY_EXACT_FILES: readonly string[] = [
  "README.md",
  "AGENTS.md",
  "CHANGELOG.md",
  "LICENSE",
];

export const DOCS_ONLY_PREFIXES: readonly string[] = ["docs/"];

export const FEATURE_TESTS: Readonly<Record<string, readonly string[]>> = {
  actions: ["test/states-actions.test.ts"],
  automations: ["test/automations.test.ts"],
  core: [
    "test/cli.test.ts",
    "test/core-health.test.ts",
    "test/credentials.test.ts",
    "test/states-actions.test.ts",
    "test/writes.test.ts",
  ],
  dashboards: ["test/dashboards.test.ts"],
  diagnostics: ["test/diagnostics.test.ts"],
  helpers: ["test/helpers.test.ts"],
  raw: ["test/raw-api.test.ts", "test/raw-ws.test.ts", "test/writes.test.ts"],
  registries: ["test/registries.test.ts"],
  states: ["test/states-actions.test.ts"],
  "stored-configs": ["test/stored-configs.test.ts"],
};

export type SelectionPlan =
  | { readonly mode: "none"; readonly reason: string; readonly changedFiles: readonly string[]; readonly tests: readonly string[] }
  | { readonly mode: "docs-only"; readonly reason: string; readonly changedFiles: readonly string[]; readonly tests: readonly string[] }
  | { readonly mode: "selective"; readonly reason: string; readonly changedFiles: readonly string[]; readonly tests: readonly string[] }
  | { readonly mode: "full"; readonly reason: string; readonly changedFiles: readonly string[]; readonly tests: readonly string[] };

export function listTestFiles(root: string): string[] {
  const dir = join(root, "test");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `test/${entry.name}`)
    .sort();
}

function normalizePath(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isDocsOnlyFile(file: string): boolean {
  return DOCS_ONLY_EXACT_FILES.includes(file) || DOCS_ONLY_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function isCommissioningScript(file: string): boolean {
  return file === "scripts/live-commissioning.ts" || file.startsWith("scripts/commissioning/");
}

function fullSuiteReason(file: string): string | undefined {
  if (FULL_SUITE_EXACT_FILES.includes(file)) return `shared file changed: ${file}`;
  for (const prefix of FULL_SUITE_PREFIXES) {
    if (file.startsWith(prefix)) return `shared path changed: ${file}`;
  }
  if (file.startsWith("scripts/") && !isCommissioningScript(file)) {
    return `build or gate script changed: ${file}`;
  }
  return undefined;
}

export function selectTests(
  rawChangedFiles: readonly string[],
  availableTests: readonly string[],
): SelectionPlan {
  const changedFiles = [...new Set(rawChangedFiles.map(normalizePath).filter((file) => file.length > 0))].sort();
  if (changedFiles.length === 0) {
    return { mode: "none", reason: "no changed files", changedFiles, tests: [] };
  }

  if (changedFiles.every(isDocsOnlyFile)) {
    return {
      mode: "docs-only",
      reason: `docs-only diff (${String(changedFiles.length)} file${changedFiles.length === 1 ? "" : "s"})`,
      changedFiles,
      tests: [],
    };
  }

  const availableSet = new Set(availableTests);
  const commissioningTests = availableTests.filter((test) => /^test\/live-commissioning.*\.test\.ts$/.test(test));
  const selected = new Set<string>();

  for (const file of changedFiles) {
    if (isDocsOnlyFile(file)) continue;

    const fallback = fullSuiteReason(file);
    if (fallback !== undefined) {
      return { mode: "full", reason: fallback, changedFiles, tests: [...availableTests] };
    }

    if (isCommissioningScript(file)) {
      if (commissioningTests.length === 0) {
        return { mode: "full", reason: `no commissioning tests found for ${file}`, changedFiles, tests: [...availableTests] };
      }
      for (const test of commissioningTests) selected.add(test);
      continue;
    }

    if (file.startsWith("skills/")) {
      selected.add("test/artium.test.ts");
      continue;
    }

    if (file.startsWith("src/features/")) {
      const feature = file.split("/")[2];
      if (feature === undefined) {
        return { mode: "full", reason: `unmapped feature file: ${file}`, changedFiles, tests: [...availableTests] };
      }
      const mapped = FEATURE_TESTS[feature];
      if (mapped === undefined) {
        return { mode: "full", reason: `unmapped feature file: ${file}`, changedFiles, tests: [...availableTests] };
      }
      for (const test of mapped) selected.add(test);
      if (file === `src/features/${feature}/feature.ts`) {
        selected.add("test/cli.test.ts");
        selected.add("test/artium.test.ts");
      }
      continue;
    }

    if (/^test\/[^/]+\.test\.ts$/.test(file)) {
      if (availableSet.has(file)) {
        selected.add(file);
        continue;
      }
      return { mode: "full", reason: `deleted or missing test file: ${file}`, changedFiles, tests: [...availableTests] };
    }

    return { mode: "full", reason: `unmapped file: ${file}`, changedFiles, tests: [...availableTests] };
  }

  const tests = [...selected].filter((test) => availableSet.has(test)).sort();
  if (tests.length === 0) {
    return { mode: "full", reason: "no matching test files found", changedFiles, tests: [...availableTests] };
  }

  return {
    mode: "selective",
    reason: `${String(tests.length)} test file${tests.length === 1 ? "" : "s"} selected`,
    changedFiles,
    tests,
  };
}

function gitLines(args: readonly string[], cwd: string): string[] {
  const output = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

export function changedFilesSince(baseRef: string, cwd: string): { readonly ok: true; readonly files: string[] } | { readonly ok: false; readonly reason: string } {
  try {
    const mergeBase = execFileSync("git", ["merge-base", baseRef, "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const diffed = gitLines(["diff", "--name-only", mergeBase], cwd);
    const untracked = gitLines(["ls-files", "--others", "--exclude-standard"], cwd);
    return { ok: true, files: [...new Set([...diffed, ...untracked])].sort() };
  } catch {
    return { ok: false, reason: `unable to diff against ${baseRef}` };
  }
}

function parseArgs(argv: readonly string[]): { readonly baseRef: string; readonly dryRun: boolean; readonly cwd: string } {
  let baseRef = DEFAULT_BASE_REF;
  let dryRun = false;
  let cwd = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--base") {
      const value = argv[index + 1];
      if (value !== undefined) {
        baseRef = value;
        index += 1;
      }
    } else if (arg === "--cwd") {
      const value = argv[index + 1];
      if (value !== undefined) {
        cwd = value;
        index += 1;
      }
    }
  }
  return { baseRef, dryRun, cwd };
}

function runPnpm(args: readonly string[], cwd: string): number {
  const result = spawnSync("pnpm", args, { cwd, stdio: "inherit" });
  if (result.error !== undefined) throw result.error;
  return result.status ?? 1;
}

function main(argv: readonly string[]): number {
  const { baseRef, dryRun, cwd } = parseArgs(argv);
  const availableTests = listTestFiles(cwd);
  const diff = changedFilesSince(baseRef, cwd);
  const plan: SelectionPlan = diff.ok
    ? selectTests(diff.files, availableTests)
    : { mode: "full", reason: diff.reason, changedFiles: [], tests: availableTests };

  process.stdout.write(`test:selective [${plan.mode}] ${plan.reason}\n`);
  if (plan.mode === "none" || plan.mode === "docs-only") {
    process.stdout.write("test:selective: skipping typecheck, lint and tests\n");
    return 0;
  }

  if (plan.mode === "selective") {
    process.stdout.write(`test:selective: running ${plan.tests.join(" ")}\n`);
  } else {
    process.stdout.write(`test:selective: running full offline suite (${String(plan.tests.length)} test files)\n`);
  }

  if (dryRun) return 0;

  for (const step of ["typecheck", "lint"]) {
    const code = runPnpm(["run", step], cwd);
    if (code !== 0) return code;
  }

  return plan.mode === "full"
    ? runPnpm(["run", "test"], cwd)
    : runPnpm(["exec", "vitest", "run", ...plan.tests], cwd);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
