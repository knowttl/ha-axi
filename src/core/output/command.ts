import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { encode } from "@toon-format/toon";
import { z } from "zod";
import { AxiError, errnoCode } from "../credentials/errors.ts";
import type { Host } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import { type Redactor, SECRETS_HINT } from "../credentials/redact.ts";

export type Output = Record<string, unknown>;
export type JsonObject = Readonly<Record<string, unknown>>;
export type Context = {
  readonly host: Host;
  readonly hosted: boolean;
  readonly files: PrivateFiles;
  readonly redactor: Redactor;
  readonly userAgent: string;
  readonly stdin: () => Promise<Buffer>;
};
export type Handler = (args: readonly string[], context: Context) => Output | Promise<Output>;

const SECRET_NAME = /token|secret|passw|key|credential|bearer|auth/i;
const ENTITY_ID = /^[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*\.[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*$/u;
const DOMAIN = /^[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*$/u;
const jsonObjectSchema = z.custom<JsonObject>((value) => typeof value === "object" && value !== null && !Array.isArray(value));

export const CONFIG = { config: { type: "string" } } as const;
export const SELECT = { ...CONFIG, profile: { type: "string" } } as const;
export const PAYLOAD = { "payload-file": { type: "string" }, stdin: { type: "boolean" } } as const;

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

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
const shellQuote = (value: string): string => (SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

export const selectorFlags = (values: { readonly config?: string | undefined; readonly profile?: string | undefined }): string =>
  `${values.profile === undefined ? "" : ` --profile=${shellQuote(values.profile)}`}${values.config === undefined ? "" : ` --config=${shellQuote(values.config)}`}`;

export const isEntityId = (value: string): boolean => ENTITY_ID.test(value);
export const isDomain = (value: string): boolean => DOMAIN.test(value);

function normalizeZero(value: unknown): unknown {
  if (value === 0) return 0;
  if (Array.isArray(value)) return value.map(normalizeZero);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]: [string, unknown]) => [key, normalizeZero(item)]));
  }
  return value;
}

export const recordSchema = z.record(z.string(), z.unknown().transform(normalizeZero));

export const stateSchema = z.object({
  entity_id: z.string().refine(isEntityId, "Expected an entity ID"),
  state: z.string(),
  attributes: recordSchema,
  last_changed: z.iso.datetime({ offset: true }),
});

export const stateFor = (entity: string) =>
  stateSchema.refine(({ entity_id }) => entity_id === entity, { path: ["entity_id"], error: "Does not match the requested entity" });

export function entityId(value: string, flag: string): string {
  if (!isEntityId(value)) throw new AxiError("INVALID_ARGUMENT", `${flag} must be an entity ID such as sun.sun`);
  return value;
}

export const listing = (name: string, rows: readonly Output[], empty: string): Output =>
  rows.length > 0 ? { count: rows.length, [name]: rows } : { count: 0, [name]: `0 results: ${empty}` };

export function readInput(path: string, flag: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new AxiError("INVALID_ARGUMENT", `${flag} ${path} cannot be read (${errnoCode(error) ?? "unknown error"})`);
  }
}

function decimalValue(source: string): string {
  const [coefficient = "", exponent = "0"] = source.toLowerCase().split("e");
  const [integer = "", fraction = ""] = coefficient.replace(/^-/, "").split(".");
  const digits = (integer + fraction).replace(/^0+/, "");
  if (digits === "") return "0";
  const significant = digits.replace(/0+$/, "");
  const scale = BigInt(exponent) + BigInt(digits.length - significant.length - fraction.length);
  return `${coefficient.startsWith("-") ? "-" : ""}${significant}e${String(scale)}`;
}

export function registerInputSecrets(value: unknown, redactor: Redactor): void {
  if (Array.isArray(value)) for (const item of value) registerInputSecrets(item, redactor);
  else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && item !== "" && /passw|secret|token/i.test(key)) {
        if (item.length >= 8) redactor.register(item);
        else redactor.registerShort(item);
      }
      else registerInputSecrets(item, redactor);
    }
  }
}

export async function payload(
  values: { readonly "payload-file"?: string | undefined; readonly stdin?: boolean | undefined },
  stdin: () => Promise<Buffer>,
  mode: "write" | "raw",
  redactor: Redactor,
): Promise<JsonObject | undefined> {
  const file = values["payload-file"];
  if (file !== undefined && values.stdin === true) throw new AxiError("INVALID_ARGUMENT", "Use at most one of --payload-file and --stdin");
  const source = file !== undefined ? readInput(file, "--payload-file") : values.stdin === true ? await stdin() : undefined;
  if (source === undefined) return undefined;
  const flag = file !== undefined ? "--payload-file" : "--stdin";
  if (!isUtf8(source)) throw new AxiError("INVALID_ARGUMENT", `${flag} is not valid UTF-8`);
  let json: unknown;
  try {
    json = JSON.parse(source.toString("utf8"), mode === "raw" ? undefined : (key: string, value: unknown, context?: { source?: string }): unknown => {
      if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) {
        throw new AxiError("INVALID_ARGUMENT", `${flag} must contain only well-formed Unicode in JSON keys and strings`);
      }
      if (typeof value !== "number") return value;
      if (!Number.isFinite(value)) {
        throw new AxiError("INVALID_ARGUMENT", `${flag} must contain only finite numbers`);
      }
      if (context?.source !== undefined && decimalValue(context.source) !== decimalValue(JSON.stringify(value))) {
        throw new AxiError("INVALID_ARGUMENT", `${flag} contains a number that cannot be sent without rounding`);
      }
      return value === 0 ? 0 : value;
    });
  } catch (error) {
    if (error instanceof AxiError) throw error;
    throw new AxiError("INVALID_ARGUMENT", `${flag} is not valid JSON`);
  }
  const parsed = jsonObjectSchema.safeParse(json);
  if (!parsed.success) throw new AxiError("INVALID_ARGUMENT", `${flag} must contain a JSON object`);
  registerInputSecrets(parsed.data, redactor);
  return parsed.data;
}

export function render(value: Output, redactor: Redactor): string {
  const settled = redactor.settle(value);
  const shown = settled.hidden ? { ...settled.value, secrets: { hidden: true, help: SECRETS_HINT } } : settled.value;
  return `${redactor.output(encode(shown))}\n`;
}

export const errorOutput = (error: AxiError): Output => ({
  error: { code: error.code, message: error.message },
  ...(error.help.length > 0 ? { help: error.help } : {}),
});
