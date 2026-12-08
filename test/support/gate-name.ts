import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const GATE_NAME = /(?<![.\w/-])no-mistakes(?![\w-])/i;
const ROOT_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md"];

function markdownUnder(root: string, dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join("docs", "design") ? [] : markdownUnder(root, path);
    return /\.(md|markdown)$/i.test(entry.name) && !/^CHANGELOG(\.[^.]+)?$/i.test(entry.name) ? [path] : [];
  });
}

export function findGateNameOffenders(root: string): string[] {
  const files = [...ROOT_FILES.filter((file) => existsSync(join(root, file))), ...markdownUnder(root, "docs")];
  const offenders = files.flatMap((file) =>
    readFileSync(join(root, file), "utf8")
      .split("\n")
      .flatMap((line, index) => (GATE_NAME.test(line) ? [`${file}:${String(index + 1)}`] : [])),
  );
  if (existsSync(join(root, ".no-mistakes.yaml"))) offenders.push(".no-mistakes.yaml exists");
  return offenders;
}
