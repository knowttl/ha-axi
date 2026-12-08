import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const GATE_NAME = /(?<![.\w/-])no-mistakes(?![\w-])/i;
const ROOT_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md"];

function markdownUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join("docs", "design") ? [] : markdownUnder(path);
    return entry.name.endsWith(".md") && !/^CHANGELOG/i.test(entry.name) ? [path] : [];
  });
}

describe("retired gate name", () => {
  it("is absent from instruction files and docs, and its config file is gone", () => {
    const files = [...ROOT_FILES.filter((file) => existsSync(file)), ...markdownUnder("docs")];
    const offenders = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) => (GATE_NAME.test(line) ? [`${file}:${String(index + 1)}`] : [])),
    );
    if (existsSync(".no-mistakes.yaml")) offenders.push(".no-mistakes.yaml exists");
    expect(offenders, `retired gate still referenced: ${offenders.join(", ")}`).toEqual([]);
  });
});
