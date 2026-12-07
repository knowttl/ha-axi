import { spawn } from "node:child_process";

const HOLDER = [
  'const fs = require("node:fs");',
  "const lock = process.argv[1];",
  'const mine = lock + "." + process.pid;',
  "fs.writeFileSync(mine, String(process.pid));",
  "fs.renameSync(mine, lock);",
  'process.stdout.write("held\\n");',
  "process.stdin.resume();",
  'process.stdin.on("end", () => {',
  '  try { if (fs.readFileSync(lock, "utf8") === String(process.pid)) fs.rmSync(lock); } catch {}',
  "  process.exit(0);",
  "});",
].join("\n");

export type LockHolder = { readonly pid: number; readonly release: () => Promise<void> };

export async function holdLock(lock: string): Promise<LockHolder> {
  const child = spawn(process.execPath, ["-e", HOLDER, lock], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => {
    resolve();
  }));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => {
      resolve();
    });
    child.once("error", reject);
    child.once("exit", () => {
      reject(new Error("the lock holder exited before holding the lock"));
    });
  });
  return {
    pid: child.pid ?? 0,
    release: async () => {
      child.stdin.end();
      await exited;
    },
  };
}
