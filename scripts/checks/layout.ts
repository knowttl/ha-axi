import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { report, rootArg } from "./source.ts";

const SRC_ENTRIES = new Set(["cli.ts", "core/", "features/", "generated/"]);
const CORE_MODULES = new Set(["credentials/", "transport/", "writes/", "output/", "registry/"]);
const GENERATED_FILES = new Set(["registry.ts"]);
const registrySchema = z.object({ registry: z.object({ features: z.array(z.object({ name: z.string() })) }) });

const root = rootArg(process.argv);
const list = (dir: string): string[] =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir), { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    : [];
const outside = (dir: string, allowed: ReadonlySet<string>, rule: string): string[] =>
  list(dir)
    .filter((entry) => !allowed.has(entry))
    .map((entry) => `LAYOUT_VIOLATION ${dir}/${entry} ${rule}`);

const diagnostics = [
  ...outside("src", SRC_ENTRIES, "is outside the feature-folder layout; move it into src/features/<name>/ or src/core/<module>/"),
  ...outside("src/core", CORE_MODULES, "is not a known core module"),
  ...outside("src/generated", GENERATED_FILES, "is not a generated file"),
];
const registryPath = join(root, "src/generated/registry.ts");
const registered = existsSync(registryPath)
  ? registrySchema.parse(await import(pathToFileURL(registryPath).href)).registry.features.map((f) => f.name)
  : [];
for (const entry of list("src/features")) {
  const name = entry.slice(0, -1);
  if (!entry.endsWith("/")) diagnostics.push(`LAYOUT_VIOLATION src/features/${entry} must live in a feature folder`);
  else if (!existsSync(join(root, "src/features", name, "feature.ts"))) {
    diagnostics.push(`LAYOUT_VIOLATION src/features/${entry} has no feature.ts`);
  } else if (!registered.includes(name)) {
    diagnostics.push(`LAYOUT_VIOLATION src/features/${entry} is not in the generated registry; run pnpm run registry:generate`);
  }
}
for (const name of registered.filter((n) => !list("src/features").includes(`${n}/`))) {
  diagnostics.push(`LAYOUT_VIOLATION registry lists feature "${name}" with no src/features/${name}/ folder`);
}
report(diagnostics);
