import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runNode } from "./support/run.ts";
import { virtualClock } from "./support/virtual-clock.ts";

const REPORTER = "process.stdin.on('data', () => console.log(Date.now(), Math.round(performance.now())))";
const READINGS = "console.log(Date.now(), Math.round(performance.now())); await new Promise((r) => setTimeout(r, 300)); console.log(Date.now(), Math.round(performance.now()))";

describe("virtual clock", () => {
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ha-axi-vclock-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("holds Date.now and performance.now still across real elapsed time", async () => {
    const clock = virtualClock(home, 1_800_000_000_000);
    const run = await runNode(["--input-type=module", "-e", READINGS], { ...process.env, ...clock.env });
    const [first = [], second = []] = run.stdout.trim().split("\n").map((line) => line.split(" ").map(Number));
    expect(first[0]).toBe(1_800_000_000_000);
    expect(second).toEqual(first);
  });

  it("moves both clocks by exactly the advanced time once the process acknowledges", async () => {
    const clock = virtualClock(home, 1_800_000_000_000);
    const child = spawn(process.execPath, ["--input-type=module", "-e", REPORTER], { env: { ...process.env, ...clock.env }, stdio: ["pipe", "pipe", "ignore"] });
    const exited = new Promise<void>((resolve) => child.once("close", () => { resolve(); }));
    const lines: string[] = [];
    const waiting: (() => void)[] = [];
    let buffered = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const complete = buffered.split("\n");
      buffered = complete.pop() ?? "";
      lines.push(...complete);
      for (const wake of waiting.splice(0)) wake();
    });
    const reading = async (): Promise<readonly number[]> => {
      child.stdin.write("report\n");
      while (lines.length === 0) {
        await Promise.race([
          new Promise<void>((resolve) => waiting.push(resolve)),
          exited.then(() => { throw new Error("process exited before reporting its clock"); }),
        ]);
      }
      return (lines.shift() ?? "").split(" ").map(Number);
    };
    try {
      const [dateBefore = 0, monotonicBefore = 0] = await reading();
      expect(dateBefore).toBe(1_800_000_000_000);
      await clock.advance(5_000, exited);
      const [dateAfter = 0, monotonicAfter = 0] = await reading();
      expect([dateAfter - dateBefore, monotonicAfter - monotonicBefore]).toEqual([5_000, 5_000]);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  });

  it("rejects an advance when the process exits before acknowledging it", async () => {
    const clock = virtualClock(home);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { env: { ...process.env, ...clock.env }, stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.once("close", () => { resolve(); }));
    child.kill("SIGKILL");
    await exited;
    await expect(clock.advance(1_000, exited)).rejects.toThrow("process exited before acknowledging the virtual clock advance");
  });
});
