import { readFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { report, rootArg, sourceFiles } from "./source.ts";

const DEPENDENCIES: Record<string, readonly string[]> = {
  "core/credentials": [],
  "core/registry": [],
  "core/transport": ["core/credentials"],
  "core/output": ["core/credentials"],
  "core/writes": ["core/transport", "core/credentials", "core/registry"],
  features: ["core/writes", "core/transport", "core/output", "core/credentials", "core/registry"],
  generated: ["core/registry"],
};
const MUTATE = "core/transport/mutate";
const ENV_OWNER = "core/credentials";

const root = rootArg(process.argv);
const packageSchema = z.object({ imports: z.record(z.string(), z.string()).optional() });
const aliases = Object.entries(
  packageSchema.parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))).imports ?? {},
);

function area(path: string): string {
  const [top = "", name = ""] = path.split("/");
  return top === "core" || top === "features" ? `${top}/${name}` : top.replace(/\.ts$/, "");
}

function resolve(file: string, specifier: string): string | undefined {
  let target: string | undefined;
  if (specifier.startsWith(".")) target = join(dirname(file), specifier);
  for (const [key, value] of aliases) {
    const prefix = key.replace(/\*$/, "");
    if (specifier.startsWith(prefix)) target = join(value.replace(/\*$/, ""), specifier.slice(prefix.length));
  }
  const rel = target === undefined ? undefined : relative("src", normalize(target)).split(sep).join("/");
  return rel === undefined || rel.startsWith("..") ? undefined : rel;
}

function importAllowed(from: string, to: string): boolean {
  const source = area(from);
  const target = area(to);
  if (to.startsWith(MUTATE)) return source === "core/writes" || source === "core/transport";
  if (source === target || source === "cli") return true;
  const rules = DEPENDENCIES[source.startsWith("features/") ? "features" : source] ?? [];
  return rules.includes(target);
}

function isProcessEnv(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "env" &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "process"
  );
}

function envViolation(node: ts.Node): string | undefined {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name.text.startsWith("HA_AXI_")) return parent.name.text;
  if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    const key = parent.argumentExpression;
    return ts.isStringLiteralLike(key) && !key.text.startsWith("HA_AXI_") ? undefined : key.getText();
  }
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
    const names = parent.name.elements.map((e) => (e.propertyName ?? e.name).getText());
    return names.find((name) => name.startsWith("HA_AXI_"));
  }
  return undefined;
}

const diagnostics: string[] = [];
for (const file of sourceFiles(root, ["src"])) {
  const from = relative("src", file).split(sep).join("/");
  const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
  const fail = (node: ts.Node, message: string): void => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    diagnostics.push(`BOUNDARY_VIOLATION ${file}:${String(line)} ${area(from)} ${message}`);
  };
  const visit = (node: ts.Node): void => {
    const specifier =
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : undefined;
    if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
      const to = resolve(file, specifier.text);
      if (to !== undefined && !importAllowed(from, to)) fail(node, `may not import src/${to}`);
    }
    if (isProcessEnv(node) && area(from) !== ENV_OWNER) {
      const key = envViolation(node);
      if (key !== undefined) fail(node, `may not read process.env ${key}; only src/${ENV_OWNER} reads HA_AXI_* variables`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}
report(diagnostics);
