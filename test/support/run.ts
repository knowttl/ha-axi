import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export type Run = { code: number | null; stdout: string; stderr: string };
export type CliPool = {
  run(args: readonly string[], env?: NodeJS.ProcessEnv, input?: string | Buffer): Promise<Run>;
  close(): Promise<void>;
};

const workerMessage = z.union([
  z.object({ ready: z.literal(true) }),
  z.object({ id: z.number(), code: z.number().nullable(), stdout: z.string(), stderr: z.string() }),
]);

function envRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])));
}

const STARTUP_KEYS = ["NODE_EXTRA_CA_CERTS", "NODE_OPTIONS"] as const;

export async function startCliPool(baseEnv?: NodeJS.ProcessEnv): Promise<CliPool> {
  const child = spawn(process.execPath, [join(import.meta.dirname, "cli-worker.ts")], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    ...(baseEnv === undefined ? {} : { env: baseEnv }),
  });
  const startupEnv = baseEnv ?? { ...process.env };
  let workerStderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { workerStderr += chunk.toString(); });
  let nextId = 1;
  const pending = new Map<number, { readonly resolve: (run: Run) => void; readonly reject: (error: Error) => void }>();
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const failAll = (error: Error): void => {
    rejectReady?.(error);
    resolveReady = undefined;
    rejectReady = undefined;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.on("message", (raw: unknown) => {
    const reply = workerMessage.parse(raw);
    if ("ready" in reply) {
      resolveReady?.();
      resolveReady = undefined;
      rejectReady = undefined;
      return;
    }
    const waiter = pending.get(reply.id);
    if (waiter === undefined) return;
    pending.delete(reply.id);
    waiter.resolve({ code: reply.code, stdout: reply.stdout, stderr: reply.stderr });
  });
  child.on("error", failAll);
  const closed = new Promise<void>((resolve) => {
    child.on("close", (code) => {
      if (rejectReady !== undefined || pending.size > 0) {
        failAll(new Error(`CLI worker exited with code ${String(code)}: ${workerStderr}`));
      }
      resolve();
    });
  });
  await ready;
  return {
    run(args, env, input) {
      return new Promise((resolve, reject) => {
        if (!child.connected) {
          reject(new Error(`CLI worker is not connected: ${workerStderr}`));
          return;
        }
        const fixed = env === undefined ? undefined : STARTUP_KEYS.find((key) => env[key] !== startupEnv[key]);
        if (fixed !== undefined) {
          reject(new Error(`the CLI worker read ${fixed} at startup and cannot change it; use a fresh process`));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        const inputBase64 =
          input === undefined ? undefined : (Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8")).toString("base64");
        child.send({ id, args: [...args], ...(env === undefined ? {} : { env: envRecord(env) }), ...(inputBase64 === undefined ? {} : { inputBase64 }) });
      });
    },
    async close() {
      if (child.connected) child.send({ close: true });
      else child.kill();
      await closed;
    },
  };
}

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
