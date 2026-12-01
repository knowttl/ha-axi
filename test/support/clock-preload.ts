import { readFileSync, writeFileSync } from "node:fs";

const file = process.env["VIRTUAL_CLOCK_FILE"];

if (file !== undefined) {
  const read = (): number => Number(readFileSync(file, "utf8"));
  const epochOrigin = read();
  const monotonicOrigin = performance.now();
  let applied = epochOrigin;
  let pending = false;
  Date.now = () => applied;
  performance.now = () => monotonicOrigin + (applied - epochOrigin);
  setInterval(() => {
    if (pending || read() === applied) return;
    pending = true;
    setImmediate(() => {
      applied = read();
      writeFileSync(`${file}.ack`, String(applied));
      pending = false;
    });
  }, 1).unref();
}
