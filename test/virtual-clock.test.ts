import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runNode } from "./support/run.ts";
import { virtualClock } from "./support/virtual-clock.ts";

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
    const child = spawn(process.execPath, ["--input-type=module", "-e", "setInterval(() => console.log(Date.now()), 5)"], { env: { ...process.env, ...clock.env }, stdio: ["ignore", "pipe", "ignore"] });
    const exited = new Promise<void>((resolve) => child.once("close", () => { resolve(); }));
    let seen = "";
    child.stdout.on("data", (chunk: Buffer) => (seen += chunk.toString()));
    try {
      while (!seen.includes("1800000000000")) await delay(5);
      await clock.advance(5_000, exited);
      const mark = seen.length;
      while (seen.length === mark) await delay(5);
      expect(Number(seen.slice(mark).trim().split("\n")[0])).toBe(1_800_000_005_000);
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
