import { statSync } from "node:fs";
import { join } from "node:path";
import { pnpm } from "./run.ts";

const INVENTORY = "tools/inventories/ha-axi.json";
const repo = process.env["ARTIUM_AXI_REPO"] ?? "";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function missingPrerequisite(): string | undefined {
  if (repo === "") return "ARTIUM_AXI_REPO is not set";
  if (!isFile(join(repo, "package.json"))) return "ARTIUM_AXI_REPO does not point to an artium-axi checkout (no package.json)";
  if (!isFile(join(repo, INVENTORY))) return `ARTIUM_AXI_REPO has no ${INVENTORY} (check out the artium-axi ha-axi onboarding branch)`;
  return undefined;
}

const missing = missingPrerequisite();
if (missing === undefined) {
  const result = await pnpm(["run", "check"], repo);
  process.stdout.write(
    result.code === 0
      ? "pass artium: pnpm check in ARTIUM_AXI_REPO\n"
      : `FAIL artium\n  ARTIUM_CHECK_FAILED pnpm check in ARTIUM_AXI_REPO exited ${String(result.code)}\n${result.output.replace(/^/gm, "  ")}`,
  );
  process.exitCode = result.code === 0 ? 0 : 1;
} else {
  process.stdout.write(`skip artium: ${missing}; this opt-in check runs Artium's pnpm check only when ARTIUM_AXI_REPO names an artium-axi checkout with ${INVENTORY}\n`);
}
