import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pnpm } from "./run.ts";

const INVENTORY = "tools/inventories/ha-axi.json";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function checkout(repo: string): { path: string } | { missing: string } {
  let path: string;
  try {
    path = realpathSync.native(repo);
  } catch {
    return { missing: "ARTIUM_AXI_REPO does not point to an artium-axi checkout (cannot resolve directory)" };
  }
  if (!isFile(join(path, "package.json"))) return { missing: "ARTIUM_AXI_REPO does not point to an artium-axi checkout (no package.json)" };
  if (!isFile(join(path, INVENTORY))) return { missing: `ARTIUM_AXI_REPO has no ${INVENTORY} (check out the artium-axi ha-axi onboarding branch)` };
  return { path };
}

const configured = process.env["ARTIUM_AXI_REPO"] ?? "";
const repo = checkout(configured);
if (configured === "") {
  process.stdout.write(`skip artium: ARTIUM_AXI_REPO is not set; this opt-in check runs Artium's pnpm check only when ARTIUM_AXI_REPO names an artium-axi checkout with ${INVENTORY}\n`);
} else if ("path" in repo) {
  const result = await pnpm(["run", "check"], repo.path);
  process.stdout.write(
    result.code === 0
      ? "pass artium: pnpm check in ARTIUM_AXI_REPO\n"
      : `FAIL artium\n  ARTIUM_CHECK_FAILED pnpm check in ARTIUM_AXI_REPO exited ${String(result.code)}\n${result.output.replace(/^/gm, "  ")}`,
  );
  process.exitCode = result.code === 0 ? 0 : 1;
} else {
  process.stdout.write(`FAIL artium\n  ARTIUM_PREREQUISITE_MISSING ${repo.missing}\n`);
  process.exitCode = 1;
}
