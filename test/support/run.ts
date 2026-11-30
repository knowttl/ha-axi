import { spawn } from "node:child_process";

export type Run = { code: number | null; stdout: string; stderr: string };

export function runNode(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { stdio: ["ignore", "pipe", "pipe"], ...(env === undefined ? {} : { env }) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

export const runCli = (args: readonly string[], env?: NodeJS.ProcessEnv): Promise<Run> => runNode(["src/cli.ts", ...args], env);
