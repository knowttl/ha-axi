import { startVitest, type TestModule } from "vitest/node";

const EXPECTED_SKIPS: ReadonlySet<string> = new Set([
  "test/credentials.test.ts > CRED-005 private files > rejects an inherited config DACL even when the env token is missing",
]);

function inspect(modules: readonly TestModule[]): { summary: string; violations: string[] } {
  const violations = modules.length === 0 ? ["EMPTY_RUN no test file ran"] : [];
  let executed = 0;
  let skipped = 0;
  for (const module of modules) {
    let ran = 0;
    for (const test of module.children.allTests()) {
      const { state } = test.result();
      const name = `${module.relativeModuleId} > ${test.fullName}`;
      if (state === "passed" || state === "failed") ran += 1;
      else if (state === "skipped") {
        skipped += 1;
        if (!EXPECTED_SKIPS.has(name)) violations.push(`UNEXPECTED_SKIP ${name}`);
      } else violations.push(`UNFINISHED_TEST ${name}`);
    }
    if (ran === 0) violations.push(`EMPTY_SUITE ${module.relativeModuleId} executed no tests`);
    executed += ran;
  }
  const summary = `test suites: ${String(modules.length)} files, ${String(executed)} tests executed, ${String(skipped)} skipped\n`;
  return { summary, violations };
}

if (process.argv.length > 2) {
  process.stderr.write("FILTERED_RUN pnpm run test always runs every suite; use pnpm exec vitest run <filter> for a focused run\n");
  process.exitCode = 1;
} else {
  const vitest = await startVitest([], { watch: false, passWithNoTests: false });
  const { summary, violations } = inspect(vitest.state.getTestModules());
  process.stdout.write(summary);
  for (const violation of violations) process.stdout.write(`${violation}\n`);
  if (violations.length > 0) process.exitCode = 1;
  await vitest.exit();
}
