import { deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { STEPS, type StepResult } from "./gate.ts";
import { childEnvironment } from "./run.ts";

async function publish(path: string, data: unknown): Promise<void> {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(data) + "\n", { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function writeValidationEvidence(results: readonly StepResult[], tail: readonly string[]): Promise<void> {
  const path = process.env.ARCHON_VALIDATION_EVIDENCE_PATH;
  if (!path) return;

  const selected: unknown = JSON.parse(await readFile("checks.inventory.json", "utf8"));
  deepStrictEqual(selected, [...STEPS, ...tail], "checks.inventory.json must match the full check runner");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", env: childEnvironment() }).trim();
  const base = process.env.ARCHON_VALIDATION_BASE_SHA?.trim() || head;
  const sha = /^[0-9a-f]{40}$/i;
  if (!sha.test(head) || !sha.test(base)) throw new Error("Validation requires 40-character hexadecimal head and base SHAs");

  const checks = results.map(({ step, code }) => ({ name: step, status: code === 0 ? "passed" : "failed" }));
  const executed = checks.map(({ name }) => name);
  const skipped = selected.filter((name) => !executed.includes(name)).map((name) => ({ name, reason: "A prerequisite check failed" }));
  const report = "checks-report.json";
  await publish(join(dirname(path), report), { checks });
  await publish(path, {
    schema_version: 1,
    mode: process.env.ARCHON_VALIDATION_MODE?.trim() || "full",
    base_sha: base,
    head_sha: head,
    selected,
    executed,
    skipped,
    full_fallback: false,
    result: skipped.length > 0 || checks.some(({ status }) => status === "failed") ? "failed" : "passed",
    reports: [{ format: "native", path: report }],
  });
}
