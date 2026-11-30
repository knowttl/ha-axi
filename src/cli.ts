#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { encode } from "@toon-format/toon";
import { z } from "zod";
import { registry } from "./generated/registry.ts";

const packageSchema = z.object({ version: z.string() });

function version(): string {
  const raw: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return packageSchema.parse(raw).version;
}

function help(): string {
  const commands = registry.features.flatMap((feature) =>
    feature.commands.map((command) => ({ name: command.name, effect: command.effect, summary: command.summary })),
  );
  return encode({
    tool: "ha-axi",
    description: "Home Assistant OS core admin AXI CLI",
    commands,
    help: ["Run `ha-axi --version` to print the installed version"],
  });
}

function main(args: readonly string[]): number {
  const [first, ...rest] = args;
  if (rest.length === 0 && (first === undefined || first === "help" || first === "--help" || first === "-h")) {
    process.stdout.write(`${help()}\n`);
    return 0;
  }
  if (rest.length === 0 && first === "--version") {
    process.stdout.write(`ha-axi ${version()}\n`);
    return 0;
  }
  const error = { code: "INVALID_ARGUMENT", message: `Unknown command or flag: ${args.join(" ")}` };
  process.stdout.write(`${encode({ error, help: ["Run `ha-axi --help` to list commands"] })}\n`);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
