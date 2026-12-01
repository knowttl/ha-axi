import { readFileSync, writeFileSync } from "node:fs";

const file = process.env["VIRTUAL_CLOCK_FILE"];

function read(path: string): number | undefined {
  try {
    return Number(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function acknowledge(path: string, value: number): void {
  try {
    writeFileSync(path, String(value));
  } catch {
    return;
  }
}

const epochOrigin = file === undefined ? undefined : read(file);

if (file !== undefined && epochOrigin !== undefined) {
  const monotonicOrigin = performance.now();
  let applied = epochOrigin;
  let pending = false;
  Date.now = () => applied;
  performance.now = () => monotonicOrigin + (applied - epochOrigin);
  setInterval(() => {
    const requested = read(file);
    if (pending || requested === undefined || requested === applied) return;
    pending = true;
    setImmediate(() => {
      applied = requested;
      pending = false;
      acknowledge(`${file}.ack`, applied);
    });
  }, 1).unref();
}
