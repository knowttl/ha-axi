import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { runStep, STEPS, summarize } from "./gate.ts";
import { pnpm, type RunResult } from "./run.ts";

type Variant = { dir?: string; files?: Record<string, string>; prepare?: string; expect?: string };
type Proof = { id: string; script: string; clean: Variant; violations: Variant[] };

const ROOT = process.cwd();
const SKIP = new Set(["node_modules", ".git", "dist", "coverage"]);
const RULE_INPUTS = ["scripts", "test/rule-proofs", "src/core/registry", "package.json", "pnpm-lock.yaml", "tsconfig.json", "eslint.config.ts"];
const RECORDS = join(ROOT, "node_modules/.cache/ha-axi-rule-proofs");
const inventorySchema = z.object({ commands: z.array(z.object({ name: z.string() })) });

const lengthFixture = (codeLines: number, withTrivia: boolean): string =>
  Array.from({ length: codeLines }, (_, i) => `export const line${String(i)} = ${String(i)};`)
    .concat(withTrivia ? ["", "// trivia", "/* block", "trivia */", ""] : [])
    .join("\n");

const PROOFS: Proof[] = [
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

function fixtureCollision(): string | undefined {
  const featureDir = "src/features/proof";
  if (existsSync(join(ROOT, featureDir))) return `${featureDir}/`;
  const inventoryFile = "artium-inventory.json";
  const inventory = inventorySchema.parse(JSON.parse(readFileSync(join(ROOT, inventoryFile), "utf8")));
  const command = inventory.commands.find(({ name }) => name === "proof" || name.startsWith("proof "));
  return command === undefined ? undefined : `${inventoryFile} lists command "${command.name}"`;
}

function inputHash(): string {
  const hash = createHash("sha256").update(`node ${process.version}\0`);
  const files = RULE_INPUTS.flatMap((input) =>
    statSync(join(ROOT, input)).isDirectory()
      ? readdirSync(join(ROOT, input), { recursive: true, encoding: "utf8" })
          .map((entry) => join(input, entry))
          .filter((file) => statSync(join(ROOT, file)).isFile())
      : [input],
  );
  for (const file of files.sort()) hash.update(`${file}\0`).update(readFileSync(join(ROOT, file))).update("\0");
  return hash.digest("hex");
}

async function seed(tmpRoot: string, variant: Variant): Promise<string> {
  const dir = mkdtempSync(join(tmpRoot, "repo-"));
  cpSync(ROOT, dir, { recursive: true, filter: (source) => !SKIP.has(basename(source)) });
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  if (variant.dir !== undefined) cpSync(join(ROOT, "test/rule-proofs", variant.dir), dir, { recursive: true });
  for (const [file, content] of Object.entries(variant.files ?? {})) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  if (variant.prepare !== undefined) await pnpm(["run", "--silent", variant.prepare], dir);
  return dir;
}

const rejected = (result: RunResult, expect: string): boolean => result.code !== 0 && result.output.includes(expect);

async function proveClean(tmpRoot: string, proof: Proof): Promise<string[]> {
  const clean = await runStep(proof.script, await seed(tmpRoot, proof.clean));
  return clean.code === 0 ? [] : [`${proof.id} clean fixture failed ${proof.script}:\n${clean.output}`];
}

async function proveViolation(tmpRoot: string, proof: Proof, violation: Variant): Promise<string[]> {
  const expect = violation.expect ?? "";
  const direct = await runStep(proof.script, await seed(tmpRoot, violation));
  const gate = summarize([direct]);
  const label = `${proof.id} ${violation.dir ?? "generated violation"}`;
  const failures: string[] = [];
  if (!rejected(direct, expect)) failures.push(`${label}: ${proof.script} did not report ${expect}:\n${direct.output}`);
  if (!rejected(gate, expect)) failures.push(`${label}: pnpm run check did not report ${expect}:\n${gate.output}`);
  if (failures.length === 0) process.stdout.write(`proved ${label}: ${expect} via ${proof.script} and pnpm run check\n`);
  return failures;
}

async function proveAll(): Promise<string[]> {
  const failures = PROOFS.filter((proof) => !STEPS.includes(proof.script)).map(
    (proof) => `${proof.id} ${proof.script} is not a pnpm run check step`,
  );
  const tmpRoot = mkdtempSync(join(tmpdir(), "ha-axi-rule-proofs-"));
  const queue = PROOFS.filter((proof) => STEPS.includes(proof.script)).flatMap((proof) => [
    () => proveClean(tmpRoot, proof),
    ...proof.violations.map((violation) => () => proveViolation(tmpRoot, proof, violation)),
  ]);
  const worker = async (): Promise<void> => {
    for (let task = queue.shift(); task !== undefined; task = queue.shift()) failures.push(...(await task()));
  };
  try {
    await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 4)) }, worker));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
  return failures;
}

async function main(): Promise<number> {
  const collision = fixtureCollision();
  if (collision !== undefined) {
    process.stdout.write(`RULE_PROOF_FAILED the feature name "proof" and "proof" commands are reserved for rule-proof fixtures: ${collision}\n`);
    return 1;
  }
  const hash = inputHash();
  const record = join(RECORDS, hash);
  if (existsSync(record)) {
    process.stdout.write(`rule-proofs: ${String(PROOFS.length)}/${String(PROOFS.length)} rules proved; rule inputs unchanged since the last green proof run\n`);
    return 0;
  }
  const failures = await proveAll();
  for (const failure of failures) process.stdout.write(`RULE_PROOF_FAILED ${failure}\n`);
  process.stdout.write(`rule-proofs: ${String(PROOFS.length - new Set(failures.map((f) => f.split(" ")[0])).size)}/${String(PROOFS.length)} rules proved\n`);
  if (inputHash() !== hash) {
    process.stdout.write("rule-proofs: rule inputs changed during the run; no record was written\n");
  } else if (failures.length === 0) {
    mkdirSync(RECORDS, { recursive: true });
    writeFileSync(record, "");
  }
  return failures.length === 0 ? 0 : 1;
}

process.exitCode = await main();
