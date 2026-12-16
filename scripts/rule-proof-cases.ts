import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { runStep, STEPS, summarize } from "./gate.ts";
import { pnpm, type RunResult } from "./run.ts";

type Variant = { dir?: string; files?: Record<string, string>; prepare?: string; expect?: string };
type Proof = { id: string; script: string; clean: Variant; violations: [Variant, ...Variant[]] };

const SNAPSHOT = process.cwd();
const UNPROVED_STEPS = ["build", "test"];

const lengthFixture = (codeLines: number, withTrivia: boolean): string =>
  Array.from({ length: codeLines }, (_, i) => `export const line${String(i)} = ${String(i)};`)
    .concat(withTrivia ? ["", "// trivia", "/* block", "trivia */", ""] : [])
    .join("\n");

const PROOFS: [Proof, ...Proof[]] = [
  { id: "TYPE-001", script: "typecheck", clean: { dir: "type-001/clean" }, violations: [{ dir: "type-001/violation", expect: "TS18048" }] },
  { id: "TYPE-002", script: "typecheck", clean: { dir: "type-002/clean" }, violations: [{ dir: "type-002/violation", expect: "TS2322" }] },
  {
    id: "TYPE-003",
    script: "lint",
    clean: { dir: "type-003/clean" },
    violations: [{ dir: "type-003/violation", expect: "@typescript-eslint/no-unsafe-assignment" }],
  },
  {
    id: "TYPE-004",
    script: "lint",
    clean: { dir: "type-004/clean" },
    violations: [
      { dir: "type-004/violation-any", expect: "@typescript-eslint/no-explicit-any" },
      { dir: "type-004/violation-as", expect: "@typescript-eslint/consistent-type-assertions" },
    ],
  },
  {
    id: "TYPE-005",
    script: "registry:check",
    clean: { dir: "type-005/clean", prepare: "registry:generate" },
    violations: [
      { dir: "type-005/violation-missing-grant", expect: "MISSING_GRANT_ID" },
      { dir: "type-005/violation-drift", expect: "REGISTRY_DRIFT" },
      { dir: "type-005/violation-inventory-drift", expect: "REGISTRY_DRIFT artium-inventory.json" },
      { dir: "type-005/violation-schema-drift", expect: "REGISTRY_DRIFT axi-credential.schema.json" },
    ],
  },
  {
    id: "TYPE-006",
    script: "check:comments",
    clean: { dir: "type-006/clean" },
    violations: [{ dir: "type-006/violation", expect: "NO_COMMENTS_VIOLATION" }],
  },
  {
    id: "TYPE-007",
    script: "check:file-length",
    clean: { files: { "test/rule-proof-length.ts": lengthFixture(1000, true) } },
    violations: [{ files: { "test/rule-proof-length.ts": lengthFixture(1001, false) }, expect: "FILE_TOO_LONG" }],
  },
  {
    id: "TYPE-008",
    script: "check:layout",
    clean: { dir: "type-008/clean", prepare: "registry:generate" },
    violations: [
      { dir: "type-008/violation-misplaced", expect: "LAYOUT_VIOLATION" },
      { dir: "type-008/violation-unregistered", expect: "LAYOUT_VIOLATION" },
    ],
  },
  {
    id: "TYPE-009",
    script: "check:boundaries",
    clean: { dir: "type-009/clean" },
    violations: [
      { dir: "type-009/violation-mutate", expect: "BOUNDARY_VIOLATION" },
      { dir: "type-009/violation-alias", expect: "BOUNDARY_VIOLATION" },
      { dir: "type-009/violation-env", expect: "BOUNDARY_VIOLATION" },
    ],
  },
];

async function createBaseline(dependencies: string): Promise<string> {
  const dir = join(dirname(SNAPSHOT), "baseline");
  cpSync(SNAPSHOT, dir, { recursive: true });
  symlinkSync(dependencies, join(dir, "node_modules"), "dir");
  mkdirSync(join(dir, "src/generated"), { recursive: true });
  cpSync(join(SNAPSHOT, "test/rule-proofs/baseline"), dir, { recursive: true });
  const generation = await pnpm(["run", "--silent", "registry:generate"], dir);
  if (generation.code !== 0) throw new Error(`registry:generate failed in the rule-proof baseline:\n${generation.output}`);
  return dir;
}

async function seed(baseline: string, dependencies: string, variant: Variant): Promise<string> {
  const dir = mkdtempSync(join(dirname(SNAPSHOT), "repo-"));
  cpSync(baseline, dir, { recursive: true, filter: (source) => source !== join(baseline, "node_modules") });
  symlinkSync(dependencies, join(dir, "node_modules"), "dir");
  if (variant.dir !== undefined) cpSync(join(SNAPSHOT, "test/rule-proofs", variant.dir), dir, { recursive: true });
  for (const [file, content] of Object.entries(variant.files ?? {})) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  if (variant.prepare !== undefined) await pnpm(["run", "--silent", variant.prepare], dir);
  return dir;
}

const rejected = (result: RunResult, expect: string): boolean => result.code !== 0 && result.output.includes(expect);

async function proveClean(baseline: string, dependencies: string, proof: Proof): Promise<string[]> {
  const clean = await runStep(proof.script, await seed(baseline, dependencies, proof.clean));
  return clean.code === 0 ? [] : [`${proof.id} clean fixture failed ${proof.script}:\n${clean.output}`];
}

async function proveViolation(baseline: string, dependencies: string, proof: Proof, violation: Variant): Promise<string[]> {
  const expect = violation.expect ?? "";
  const direct = await runStep(proof.script, await seed(baseline, dependencies, violation));
  const gate = summarize(STEPS.map((step) => (step === direct.step ? direct : { step, code: 0, output: "" })));
  const label = `${proof.id} ${violation.dir ?? "generated violation"}`;
  const failures: string[] = [];
  if (!rejected(direct, expect)) failures.push(`${label}: ${proof.script} did not report ${expect}:\n${direct.output}`);
  if (!rejected(gate, expect)) failures.push(`${label}: pnpm run check did not report ${expect}:\n${gate.output}`);
  if (failures.length === 0) process.stdout.write(`proved ${label}: ${expect} via ${proof.script} and pnpm run check\n`);
  return failures;
}

async function proveAll(dependencies: string): Promise<string[]> {
  const failures = PROOFS.filter((proof) => !STEPS.includes(proof.script)).map(
    (proof) => `${proof.id} ${proof.script} is not a pnpm run check step`,
  );
  for (const step of UNPROVED_STEPS.filter((name) => !STEPS.includes(name))) failures.push(`GATE ${step} is not a pnpm run check step`);
  const baseline = await createBaseline(dependencies);
  const queue = PROOFS.filter((proof) => STEPS.includes(proof.script)).flatMap((proof) => [
    () => proveClean(baseline, dependencies, proof),
    ...proof.violations.map((violation) => () => proveViolation(baseline, dependencies, proof, violation)),
  ]);
  const worker = async (): Promise<void> => {
    for (let task = queue.shift(); task !== undefined; task = queue.shift()) failures.push(...(await task()));
  };
  await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 4)) }, worker));
  return failures;
}

async function main(): Promise<number> {
  const [dependencies] = process.argv.slice(2);
  if (dependencies === undefined) throw new Error("Expected the dependency path");
  const failures = await proveAll(dependencies);
  for (const failure of failures) process.stdout.write(`RULE_PROOF_FAILED ${failure}\n`);
  process.stdout.write(`rule-proofs: ${String(PROOFS.filter(({ id }) => !failures.some((failure) => failure.startsWith(id))).length)}/${String(PROOFS.length)} rules proved\n`);
  return failures.length === 0 ? 0 : 1;
}

process.exitCode = await main();
