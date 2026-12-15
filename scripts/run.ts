import { spawn } from "node:child_process";

export type RunResult = { code: number; output: string };

export function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      !key.startsWith("ARCHON_VALIDATION_EVIDENCE_") && key !== "ARCHON_VALIDATION_BASE_SHA" && key !== "ARCHON_VALIDATION_MODE",
    ),
  );
}

export function pnpm(args: readonly string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", [...args], { cwd, env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, output });
    });
  });
}
