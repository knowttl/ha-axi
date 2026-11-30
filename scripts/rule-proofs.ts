import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pnpm, type RunResult } from "./run.ts";

type Variant = { dir?: string; files?: Record<string, string>; prepare?: string; expect?: string };
type Proof = { id: string; script: string; clean: Variant; violations: Variant[] };

const ROOT = process.cwd();
const SKIP = new Set(["node_modules", ".git", "dist", "coverage"]);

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

const tmpRoot = mkdtempSync(join(tmpdir(), "ha-axi-rule-proofs-"));

async function seed(variant: Variant): Promise<string> {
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

async function prove(proof: Proof): Promise<string[]> {
  const failures: string[] = [];
  const clean = await pnpm(["run", "--silent", proof.script], await seed(proof.clean));
  if (clean.code !== 0) failures.push(`${proof.id} clean fixture failed ${proof.script}:\n${clean.output}`);
  for (const violation of proof.violations) {
    const expect = violation.expect ?? "";
    const dir = await seed(violation);
    const direct = await pnpm(["run", "--silent", proof.script], dir);
    const gate = await pnpm(["run", "--silent", "check"], dir, { ...process.env, RULE_PROOF_NESTED: "1" });
    const label = `${proof.id} ${violation.dir ?? "generated violation"}`;
    if (!rejected(direct, expect)) failures.push(`${label}: ${proof.script} did not report ${expect}:\n${direct.output}`);
    if (!rejected(gate, expect)) failures.push(`${label}: pnpm run check did not report ${expect}:\n${gate.output}`);
    if (rejected(direct, expect) && rejected(gate, expect)) {
      process.stdout.write(`proved ${label}: ${expect} via ${proof.script} and pnpm run check\n`);
    }
  }
  return failures;
}

const queue = [...PROOFS];
const failures: string[] = [];
const worker = async (): Promise<void> => {
  for (let proof = queue.shift(); proof !== undefined; proof = queue.shift()) failures.push(...(await prove(proof)));
};
try {
  await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 4)) }, worker));
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
for (const failure of failures) process.stdout.write(`RULE_PROOF_FAILED ${failure}\n`);
process.stdout.write(`rule-proofs: ${String(PROOFS.length - new Set(failures.map((f) => f.split(" ")[0])).size)}/${String(PROOFS.length)} rules proved\n`);
process.exitCode = failures.length === 0 ? 0 : 1;
