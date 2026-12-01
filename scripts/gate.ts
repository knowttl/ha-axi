import { pnpm, type RunResult } from "./run.ts";

export const STEPS: readonly string[] = [
  "check:comments",
  "check:file-length",
  "check:layout",
  "check:boundaries",
  "registry:check",
  "typecheck",
  "lint",
  "build",
  "test",
];

export type StepResult = RunResult & { step: string };

export const runStep = async (step: string, cwd: string): Promise<StepResult> => ({
  step,
  ...(await pnpm(["run", "--silent", step], cwd)),
});

export function summarize(results: readonly StepResult[]): RunResult {
  const output = results
    .map(({ step, code, output }) => `${code === 0 ? "pass" : "FAIL"} ${step}\n${code === 0 ? "" : output.replace(/^/gm, "  ")}`)
    .join("");
  return { code: results.some((result) => result.code !== 0) ? 1 : 0, output };
}
