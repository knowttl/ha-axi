import { runStep, STEPS, summarize } from "./gate.ts";
import { writeValidationEvidence } from "./validation-evidence.ts";

const tail = ["rule-proofs", "check:artium"] as const;
const results = await Promise.all(STEPS.map((step) => runStep(step, process.cwd())));
const steps = summarize(results);
process.stdout.write(steps.output);
let failed = steps.code !== 0;
for (const step of tail) {
  if (failed) break;
  const result = await runStep(step, process.cwd());
  results.push(result);
  process.stdout.write(result.output);
  failed = result.code !== 0;
}
await writeValidationEvidence(results, tail);
process.stdout.write(failed ? "check failed\n" : "check passed\n");
process.exitCode = failed ? 1 : 0;
