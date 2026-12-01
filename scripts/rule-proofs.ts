import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const RULE_INPUTS = ["scripts", "test/rule-proofs", "src/core/registry", "package.json", "pnpm-lock.yaml", "tsconfig.json", "eslint.config.ts"];

function inputHash(snapshot: string, installed: Buffer): string {
  const hash = createHash("sha256").update(`node ${process.version}\0`).update(installed).update("\0");
  for (const entry of readdirSync(snapshot, { recursive: true, encoding: "utf8" }).sort()) {
    const path = join(snapshot, entry);
    hash.update(`${entry}\0`);
    if (statSync(path).isDirectory()) {
      hash.update("directory\0");
    } else {
      const contents = readFileSync(path);
      hash.update(`file ${String(contents.length)}\0`).update(contents);
    }
  }
  return hash.digest("hex");
}

const root = process.cwd();
const tmpRoot = mkdtempSync(join(tmpdir(), "ha-axi-rule-proofs-"));
try {
  const snapshot = join(tmpRoot, "inputs");
  for (const input of RULE_INPUTS) {
    const target = join(snapshot, input);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, input), target, { recursive: true, dereference: true });
  }
  const dependencies = join(root, "node_modules");
  const record = join(dependencies, ".cache/ha-axi-rule-proofs", inputHash(snapshot, readFileSync(join(dependencies, ".pnpm/lock.yaml"))));
  const result = spawnSync(process.execPath, ["scripts/rule-proof-cases.ts", dependencies, record], {
    cwd: snapshot,
    stdio: "inherit",
  });
  if (result.error !== undefined) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
