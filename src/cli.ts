#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { encode } from "@toon-format/toon";
import { z } from "zod";
import { AxiError } from "./core/credentials/errors.ts";
import { currentHost } from "./core/credentials/paths.ts";
import { PrivateFiles } from "./core/credentials/private-file.ts";
import { Redactor } from "./core/credentials/redact.ts";
import { errorOutput, type Handler, refusedFlag, render } from "./core/output/command.ts";
import { handlers as actionsHandlers } from "./features/actions/commands.ts";
import { handlers as automationsHandlers } from "./features/automations/commands.ts";
import { handlers as dashboardsHandlers } from "./features/dashboards/commands.ts";
import { handlers as coreHandlers } from "./features/core/commands.ts";
import { home } from "./features/core/home.ts";
import { handlers as diagnosticsHandlers } from "./features/diagnostics/commands.ts";
import { handlers as helpersHandlers } from "./features/helpers/commands.ts";
import { handlers as rawHandlers } from "./features/raw/commands.ts";
import { handlers as registriesHandlers } from "./features/registries/commands.ts";
import { handlers as statesHandlers } from "./features/states/commands.ts";
import { handlers as storedConfigsHandlers } from "./features/stored-configs/commands.ts";
import { registry } from "./generated/registry.ts";

const packageSchema = z.object({ version: z.string() });
const handlers: Readonly<Record<string, Handler>> = {
  ...coreHandlers,
  ...diagnosticsHandlers,
  ...statesHandlers,
  ...actionsHandlers,
  ...automationsHandlers,
  ...storedConfigsHandlers,
  ...registriesHandlers,
  ...helpersHandlers,
  ...dashboardsHandlers,
  ...rawHandlers,
};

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
    help: ["Run `ha-axi` with no command for a home summary", "Run `ha-axi --version` to print the installed version"],
  });
}

async function main(args: readonly string[]): Promise<number> {
  const [first, ...rest] = args;
  if (rest.length === 0 && (first === "help" || first === "--help" || first === "-h")) {
    process.stdout.write(`${help()}\n`);
    return 0;
  }
  if (rest.length === 0 && first === "--version") {
    process.stdout.write(`ha-axi ${version()}\n`);
    return 0;
  }
  const redactor = new Redactor();
  const name = Object.keys(handlers).find((key) => key.split(" ").every((word, index) => args[index] === word));
  try {
    const bare = first === undefined || first.startsWith("-");
    const handler = name === undefined ? (bare ? home : undefined) : handlers[name];
    if (handler === undefined) {
      const flag = args.slice(0, 2).find((arg) => arg.startsWith("-"));
      if (flag !== undefined) throw refusedFlag(flag);
      throw new AxiError("INVALID_ARGUMENT", "Unknown command", ["Run `ha-axi --help` to list commands"]);
    }
    const context = { host: currentHost(), files: new PrivateFiles(), redactor, userAgent: `ha-axi/${version()}`, stdin: () => buffer(process.stdin) };
    process.stdout.write(render(await handler(args.slice(name === undefined ? 0 : name.split(" ").length), context), redactor));
    return 0;
  } catch (error) {
    if (!(error instanceof AxiError)) {
      process.stderr.write("Unexpected error\n");
      return 1;
    }
    process.stdout.write(render(errorOutput(error), redactor));
    return error.exitCode;
  }
}

process.exitCode = await main(process.argv.slice(2));
