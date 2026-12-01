import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { onTestFinished } from "vitest";

export type VirtualClock = {
  readonly env: Readonly<Record<string, string>>;
  epochSeconds(): number;
  advance(ms: number, exited: Promise<unknown>): Promise<void>;
};

const preload = `--import=${pathToFileURL(join(import.meta.dirname, "clock-preload.ts")).href}`;
const POLL_MS = 2;

function acknowledged(file: string): number | undefined {
  try {
    return Number(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function virtualClock(dir: string, startMs: number = Date.now()): VirtualClock {
  const file = join(dir, "virtual-clock");
  const cleanup = new AbortController();
  onTestFinished(() => {
    cleanup.abort();
  });
  let now = startMs;
  const publish = (): void => {
    writeFileSync(`${file}.tmp`, String(now));
    renameSync(`${file}.tmp`, file);
  };
  publish();
  return {
    env: { VIRTUAL_CLOCK_FILE: file, NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} ${preload}`.trim() },
    epochSeconds: () => Math.floor(now / 1000),
    advance: (ms, exited) => {
      now += ms;
      publish();
      const target = now;
      const applied = (): boolean => acknowledged(`${file}.ack`) === target;
      return new Promise<void>((resolve, reject) => {
        const timer = setInterval(() => {
          if (applied()) settle();
        }, POLL_MS);
        timer.unref();
        const settle = (error?: Error): void => {
          clearInterval(timer);
          cleanup.signal.removeEventListener("abort", onAbort);
          if (error === undefined) resolve();
          else reject(error);
        };
        const onAbort = (): void => {
          settle(new Error("virtual clock advance was cancelled because the test finished"));
        };
        cleanup.signal.addEventListener("abort", onAbort, { once: true });
        void exited.then(
          () => {
            settle(applied() ? undefined : new Error("process exited before acknowledging the virtual clock advance"));
          },
          () => {
            settle(applied() ? undefined : new Error("process failed before acknowledging the virtual clock advance"));
          },
        );
      });
    },
  };
}
