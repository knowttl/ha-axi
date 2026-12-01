import { readFileSync } from "node:fs";

const file = process.env["VIRTUAL_CLOCK_FILE"];

if (file !== undefined) {
  const read = (): number => Number(readFileSync(file, "utf8"));
  const epochOrigin = read();
  const monotonicOrigin = performance.now();
  Date.now = read;
  performance.now = () => monotonicOrigin + (read() - epochOrigin);
}
