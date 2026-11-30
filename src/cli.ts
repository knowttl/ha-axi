#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { encode } from "@toon-format/toon";
import { z } from "zod";
import { AxiError } from "./core/credentials/errors.ts";
import { currentHost } from "./core/credentials/paths.ts";
import { PrivateFiles } from "./core/credentials/private-file.ts";
import { Redactor } from "./core/credentials/redact.ts";
import { handlers } from "./features/core/commands.ts";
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
  const redactor = new Redactor();
  const print = (value: Record<string, unknown>): void => {
    process.stdout.write(`${redactor.text(encode(value))}\n`);
  };
  const name = Object.keys(handlers).find((key) => key.split(" ").every((word, index) => args[index] === word));
  try {
    const handler = name === undefined ? undefined : handlers[name];
    if (name === undefined || handler === undefined) {
      const words = args.slice(0, 2).filter((arg) => !arg.startsWith("-"));
      const target = words.length > 0 ? `command: ${words.join(" ")}` : `flag: ${(first ?? "").split("=")[0] ?? ""}`;
      throw new AxiError("INVALID_ARGUMENT", `Unknown ${target}`, ["Run `ha-axi --help` to list commands"]);
    }
    print(handler(args.slice(name.split(" ").length), { host: currentHost(), files: new PrivateFiles(), redactor }));
    return 0;
  } catch (error) {
    if (!(error instanceof AxiError)) {
      process.stderr.write(`${redactor.text(error instanceof Error ? (error.stack ?? error.message) : String(error))}\n`);
      return 1;
    }
    print({ error: { code: error.code, message: error.message }, ...(error.help.length > 0 ? { help: error.help } : {}) });
    return error.exitCode;
  }
}

process.exitCode = main(process.argv.slice(2));
