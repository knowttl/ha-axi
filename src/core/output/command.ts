import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { encode } from "@toon-format/toon";
import { AxiError } from "../credentials/errors.ts";
import type { Host } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import type { Redactor } from "../credentials/redact.ts";

export type Output = Record<string, unknown>;
export type Context = {
  readonly host: Host;
  readonly files: PrivateFiles;
  readonly redactor: Redactor;
  readonly userAgent: string;
  readonly stdin: () => Promise<Buffer>;
};
export type Handler = (args: readonly string[], context: Context) => Output | Promise<Output>;

const SECRET_NAME = /token|secret|passw|key|credential|bearer|auth/i;

export const CONFIG = { config: { type: "string" } } as const;
export const SELECT = { ...CONFIG, profile: { type: "string" } } as const;

export const secretName = (name: string): boolean => SECRET_NAME.test(name);

export function refusedFlag(arg: string): AxiError {
  const flag = arg.split("=")[0] ?? arg;
  return secretName(flag)
    ? new AxiError("INVALID_ARGUMENT", `${flag} is refused: secrets are never accepted as command-line arguments`, [
        "Reference the token with `ha-axi profile set <name> --token-env <VAR>` or `--token-file <path>`",
      ])
    : new AxiError("INVALID_ARGUMENT", `Unknown flag ${flag}`, ["Run `ha-axi --help` to list commands"]);
}

export function parse<T extends ParseArgsOptionsConfig>(args: readonly string[], options: T, positionals: number) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const name = arg.startsWith("--") ? (arg.slice(2).split("=")[0] ?? "") : "";
    const option = Object.hasOwn(options, name) ? options[name] : undefined;
    if (option === undefined) throw refusedFlag(arg);
    const next = args[index + 1];
    if (option.type === "string" && !arg.includes("=") && (next === "-" || !next?.startsWith("-"))) index++;
  }
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new AxiError("INVALID_ARGUMENT", error instanceof Error ? error.message : "Invalid arguments");
  }
  if (parsed.positionals.length !== positionals) {
    throw new AxiError("INVALID_ARGUMENT", `Expected ${String(positionals)} positional argument(s), got ${String(parsed.positionals.length)}`);
  }
  return parsed;
}

export const selector = (values: { readonly config?: string | undefined; readonly profile?: string | undefined }) => ({
  ...(values.config === undefined ? {} : { config: values.config }),
  ...(values.profile === undefined ? {} : { profile: values.profile }),
});

export const render = (value: Output, redactor: Redactor): string => `${redactor.output(encode(value))}\n`;

export const errorOutput = (error: AxiError): Output => ({
  error: { code: error.code, message: error.message },
  ...(error.help.length > 0 ? { help: error.help } : {}),
});
