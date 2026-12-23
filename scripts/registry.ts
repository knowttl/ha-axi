import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { credentialSchemaJson } from "../src/core/registry/credential.ts";
import { type Command, featureSchema, type FeatureDefinition } from "../src/core/registry/types.ts";
import { report, rootArg } from "./checks/source.ts";

const REGISTRY_FILE = "src/generated/registry.ts";
const INVENTORY_FILE = "artium-inventory.json";
const CREDENTIAL_SCHEMA_FILE = "axi-credential.schema.json";
const moduleSchema = z.object({ feature: z.unknown() });

function command(parsed: z.infer<typeof featureSchema>["commands"][number]): Command {
  if (parsed.effect !== "write") return parsed;
  const { name, effect, grantId, callEffects, hosted, summary } = parsed;
  const blocked = hosted === undefined ? {} : { hosted };
  if (grantId !== undefined) return { name, effect, grantId, ...blocked, summary };
  if (callEffects !== undefined) return { name, effect, callEffects, ...blocked, summary };
  throw new Error(`${parsed.name} declares neither a grantId nor callEffects`);
}

async function loadFeatures(root: string): Promise<{ features: FeatureDefinition[]; diagnostics: string[] }> {
  const featuresDir = join(root, "src/features");
  const names = existsSync(featuresDir)
    ? readdirSync(featuresDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : [];
  const features: FeatureDefinition[] = [];
  const diagnostics: string[] = [];
  for (const name of names) {
    const file = `src/features/${name}/feature.ts`;
    if (!existsSync(join(root, file))) {
      diagnostics.push(`REGISTRY_INVALID ${file} is missing`);
      continue;
    }
    const loaded: unknown = await import(pathToFileURL(join(root, file)).href);
    const parsed = featureSchema.safeParse(moduleSchema.parse(loaded).feature);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const code = issue.path.includes("grantId") ? "MISSING_GRANT_ID" : "REGISTRY_INVALID";
        diagnostics.push(`${code} ${file} at ${issue.path.join(".")}: ${issue.message}`);
      }
      continue;
    }
    if (parsed.data.name !== name) diagnostics.push(`REGISTRY_INVALID ${file} declares name "${parsed.data.name}"`);
    features.push({ ...parsed.data, commands: parsed.data.commands.map(command) });
  }
  const commands = features.flatMap((feature) => feature.commands.map((command) => command.name));
  for (const duplicate of new Set(commands.filter((command, index) => commands.indexOf(command) !== index))) {
    diagnostics.push(`REGISTRY_INVALID command "${duplicate}" is declared more than once`);
  }
  return { features, diagnostics };
}

function render(features: readonly FeatureDefinition[]): Map<string, string> {
  const commands = features.flatMap((feature) => feature.commands);
  const inventory = {
    tool: "ha-axi",
    commands: commands.map((command) => Object.fromEntries(Object.entries(command).filter(([key]) => key !== "hosted"))),
    confirmedWrites: [...new Set(commands.flatMap((c) => (c.effect === "write" && c.grantId !== undefined ? [c.grantId] : [])))].sort(),
    blockedCommands: commands.flatMap((c) => (c.hosted === "blocked" ? [c.name] : [])),
  };
  const registry = JSON.stringify({ features }, null, 2);
  return new Map([
    [REGISTRY_FILE, `import type { Registry } from "../core/registry/types.ts";\n\nexport const registry: Registry = ${registry};\n`],
    [INVENTORY_FILE, `${JSON.stringify(inventory, null, 2)}\n`],
    [CREDENTIAL_SCHEMA_FILE, `${JSON.stringify(credentialSchemaJson(), null, 2)}\n`],
  ]);
}

const root = rootArg(process.argv);
const { features, diagnostics } = await loadFeatures(root);
if (diagnostics.length === 0) {
  for (const [file, content] of render(features)) {
    const path = join(root, file);
    if (process.argv.includes("--write")) writeFileSync(path, content);
    else if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
      diagnostics.push(`REGISTRY_DRIFT ${file} is stale; run pnpm run registry:generate`);
    }
  }
}
report(diagnostics);
