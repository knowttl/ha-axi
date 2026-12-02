#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { encode } from "@toon-format/toon";
import { z } from "zod";
import { AxiError } from "./core/credentials/errors.ts";
import { currentHost, type Host } from "./core/credentials/paths.ts";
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

export type CliResult = { readonly code: number; readonly stdout: string; readonly stderr: string };
export type CliOptions = { readonly host?: Host; readonly input?: string };

export async function executeCli(args: readonly string[], options: CliOptions = {}): Promise<CliResult> {
  const [first, ...rest] = args;
  if (rest.length === 0 && (first === "help" || first === "--help" || first === "-h")) {
    return { code: 0, stdout: `${help()}\n`, stderr: "" };
  }
  if (rest.length === 0 && first === "--version") {
    return { code: 0, stdout: `ha-axi ${version()}\n`, stderr: "" };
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
    const stdinInput = options.input;
    const stdin = stdinInput === undefined ? () => buffer(process.stdin) : () => Promise.resolve(Buffer.from(stdinInput, "utf8"));
    const context = { host: options.host ?? currentHost(), files: new PrivateFiles(), redactor, userAgent: `ha-axi/${version()}`, stdin };
    return { code: 0, stdout: render(await handler(args.slice(name === undefined ? 0 : name.split(" ").length), context), redactor), stderr: "" };
  } catch (error) {
    if (!(error instanceof AxiError)) {
      return { code: 1, stdout: "", stderr: "Unexpected error\n" };
    }
    return { code: error.exitCode, stdout: render(errorOutput(error), redactor), stderr: "" };
  }
}

async function main(args: readonly string[]): Promise<number> {
  const result = await executeCli(args);
  if (result.stdout.length > 0) process.stdout.write(result.stdout);
  if (result.stderr.length > 0) process.stderr.write(result.stderr);
  return result.code;
}

function isMainModule(): boolean {
  const invokedPath = process.argv[1];
  if (invokedPath === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invokedPath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = await main(process.argv.slice(2));
}
