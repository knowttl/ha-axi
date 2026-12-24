#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { encode } from "@toon-format/toon";
import { z } from "zod";
import { AxiError } from "./core/credentials/errors.ts";
import { hostedRun } from "./core/credentials/config.ts";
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
import { handlers as integrationsHandlers } from "./features/integrations/commands.ts";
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
  ...integrationsHandlers,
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

const HOSTED_HELP: Readonly<Record<string, { readonly effect: string; readonly summary: string }>> = {
  "actions call": { effect: "write", summary: "Call an action with an optional target and data, reading back targeted entities; hassio actions, restart and stop are refused" },
  "events fire": { effect: "write", summary: "Fire a custom event with optional event data; Home Assistant only acknowledges it" },
  api: { effect: "passthrough", summary: "Send a REST request under /api/; writes pass through unless HA_AXI_READ_ONLY=true, deferred v2 families are refused" },
  ws: { effect: "passthrough", summary: "Send a WebSocket command; writes pass through unless HA_AXI_READ_ONLY=true, deferred v2 families are refused" },
};

function help(hosted: boolean): string {
  const commands = registry.features.flatMap((feature) =>
    feature.commands.map(({ name, effect, summary }) => ({ name, effect, summary, ...(hosted ? HOSTED_HELP[name] : {}) })),
  );
  return encode({
    tool: "ha-axi",
    description: "Home Assistant OS core admin AXI CLI",
    commands,
    help: ["Run `ha-axi` with no command for a home summary", "Run `ha-axi --version` to print the installed version"],
  });
}

export type CliIo = {
  readonly stdin?: () => Promise<Buffer>;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
};

export async function main(args: readonly string[], io: CliIo = {}): Promise<number> {
  const writeOut = io.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const writeErr = io.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const readStdin = io.stdin ?? (() => buffer(process.stdin));
  const [first, ...rest] = args;
  if (rest.length === 0 && first === "--version") {
    writeOut(`ha-axi ${version()}\n`);
    return 0;
  }
  const redactor = new Redactor();
  const name = Object.keys(handlers).find((key) => key.split(" ").every((word, index) => args[index] === word));
  try {
    if (rest.length === 0 && (first === "help" || first === "--help" || first === "-h")) {
      writeOut(`${help(hostedRun(process.env))}\n`);
      return 0;
    }
    const bare = first === undefined || first.startsWith("-");
    const handler = name === undefined ? (bare ? home : undefined) : handlers[name];
    if (handler === undefined) {
      const flag = args.slice(0, 2).find((arg) => arg.startsWith("-"));
      if (flag !== undefined) throw refusedFlag(flag);
      throw new AxiError("INVALID_ARGUMENT", "Unknown command", ["Run `ha-axi --help` to list commands"]);
    }
    const host = currentHost();
    const hosted = hostedRun(host.env);
    redactor.configure({ hosted, showSecrets: undefined });
    const context = { host, hosted, files: new PrivateFiles(), redactor, userAgent: `ha-axi/${version()}`, stdin: readStdin };
    writeOut(render(await handler(args.slice(name === undefined ? 0 : name.split(" ").length), context), redactor));
    return 0;
  } catch (error) {
    if (!(error instanceof AxiError)) {
      writeErr("Unexpected error\n");
      return 1;
    }
    writeOut(render(errorOutput(error), redactor));
    return error.exitCode;
  }
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
