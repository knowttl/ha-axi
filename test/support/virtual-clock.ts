import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export type VirtualClock = {
  readonly env: Readonly<Record<string, string>>;
  epochSeconds(): number;
  advance(ms: number): Promise<void>;
};

const preload = `--import=${pathToFileURL(join(import.meta.dirname, "clock-preload.ts")).href}`;

function acknowledged(file: string): number | undefined {
  try {
    return Number(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function virtualClock(dir: string, startMs: number = Date.now()): VirtualClock {
  const file = join(dir, "virtual-clock");
  let now = startMs;
  const publish = (): void => {
    writeFileSync(`${file}.tmp`, String(now));
    renameSync(`${file}.tmp`, file);
  };
  publish();
  return {
    env: { VIRTUAL_CLOCK_FILE: file, NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} ${preload}`.trim() },
    epochSeconds: () => Math.floor(now / 1000),
    advance: async (ms) => {
      now += ms;
      publish();
      while (acknowledged(`${file}.ack`) !== now) await delay(2);
    },
  };
}
