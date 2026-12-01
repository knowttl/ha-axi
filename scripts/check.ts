import { runStep, STEPS, summarize } from "./gate.ts";
import { pnpm } from "./run.ts";

const steps = summarize(await Promise.all(STEPS.map((step) => runStep(step, process.cwd()))));
process.stdout.write(steps.output);
let failed = steps.code !== 0;
if (!failed) {
  const proofs = await pnpm(["run", "--silent", "rule-proofs"], process.cwd());
  process.stdout.write(proofs.output);
  failed = proofs.code !== 0;
}
if (!failed) {
  const artium = await pnpm(["run", "--silent", "check:artium"], process.cwd());
  process.stdout.write(artium.output);
  failed = artium.code !== 0;
}
process.stdout.write(failed ? "check failed\n" : "check passed\n");
process.exitCode = failed ? 1 : 0;
