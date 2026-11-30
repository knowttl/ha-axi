import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const SOURCE_EXTENSIONS = /\.(?:[cm]?ts|[cm]?js)$/;
const SKIPPED = new Set(["node_modules", "dist", "coverage", ".git"]);

export function rootArg(argv: readonly string[]): string {
  const index = argv.indexOf("--root");
  const value = index === -1 ? undefined : argv[index + 1];
  return value ?? process.cwd();
}

export function sourceFiles(root: string, dirs: readonly string[] = ["src", "test", "scripts", "."]): string[] {
  const files = new Set<string>();
  const walk = (dir: string, recurse: boolean): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const rel = relative(root, path).split(sep).join("/");
      if (SKIPPED.has(entry.name) || rel.startsWith("test/rule-proofs")) continue;
      if (entry.isDirectory() && recurse) walk(path, true);
      if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name)) files.add(rel);
    }
  };
  for (const dir of dirs) walk(join(root, dir), dir !== ".");
  return [...files].sort();
}

export type Scan = { comments: { line: number; text: string }[]; codeLines: number };

export function scan(root: string, file: string): Scan {
  const text = readFileSync(join(root, file), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const ranges = new Map<number, ts.CommentRange>();
  const lines = new Set<number>();
  const lineOf = (pos: number): number => source.getLineAndCharacterOfPosition(pos).line;
  const visit = (node: ts.Node): void => {
    for (const range of ts.getLeadingCommentRanges(text, node.pos) ?? []) ranges.set(range.pos, range);
    for (const range of ts.getTrailingCommentRanges(text, node.end) ?? []) ranges.set(range.pos, range);
    const children = node.getChildren(source);
    if (children.length === 0 && node.kind !== ts.SyntaxKind.EndOfFileToken) {
      for (let line = lineOf(node.getStart(source)); line <= lineOf(node.end); line += 1) lines.add(line);
    }
    for (const child of children) visit(child);
  };
  visit(source);
  const comments = [...ranges.values()]
    .sort((a, b) => a.pos - b.pos)
    .map((range) => ({ line: lineOf(range.pos) + 1, text: text.slice(range.pos, range.end) }));
  return { comments, codeLines: lines.size };
}

export function report(diagnostics: readonly string[]): void {
  for (const diagnostic of diagnostics) process.stdout.write(`${diagnostic}\n`);
  process.exitCode = diagnostics.length === 0 ? 0 : 1;
}
