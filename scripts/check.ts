import { pnpm } from "./run.ts";

const STEPS = [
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

const results = await Promise.all(STEPS.map(async (step) => ({ step, ...(await pnpm(["run", "--silent", step], process.cwd())) })));
for (const { step, code, output } of results) {
  process.stdout.write(`${code === 0 ? "pass" : "FAIL"} ${step}\n`);
  if (code !== 0) process.stdout.write(output.replace(/^/gm, "  "));
}
let failed = results.some((result) => result.code !== 0);
if (!failed && process.env["RULE_PROOF_NESTED"] !== "1") {
  const proofs = await pnpm(["run", "--silent", "rule-proofs"], process.cwd());
  process.stdout.write(proofs.output);
  failed = proofs.code !== 0;
}
process.stdout.write(failed ? "check failed\n" : "check passed\n");
process.exitCode = failed ? 1 : 0;
