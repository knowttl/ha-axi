import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Run = { code: number | null; stdout: string; stderr: string };

export function runNode(args: readonly string[], env?: NodeJS.ProcessEnv, input?: string | Buffer): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { stdio: "pipe", ...(env === undefined ? {} : { env }) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

export const runCli = (args: readonly string[], env?: NodeJS.ProcessEnv, input?: string | Buffer): Promise<Run> =>
  runNode(["src/cli.ts", ...args], env, input);

export function isolatedEnv(home: string, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([key]) => !/^(?:HA_AXI_|XDG_|APPDATA$|LOCALAPPDATA$|USERPROFILE$|HOME$|NODE_EXTRA_CA_CERTS$|NODE_TLS_REJECT_UNAUTHORIZED$)/i.test(key));
  return { ...Object.fromEntries(inherited), HOME: home, USERPROFILE: home, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"), ...extra };
}

export const writeLog = (home: string): string => join(home, ".local", "state", "ha-axi", "writes.log");

export function writeProfile(home: string, origin: string, writes: { allowWrites: boolean; operations: readonly string[] }): void {
  const dir = join(home, ".config", "ha-axi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "home", profiles: { home: { origin, writes } } }), { mode: 0o600 });
}
