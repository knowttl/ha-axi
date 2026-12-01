import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import {
  DEFAULT_TOKEN,
  loadConfig,
  type Profile,
  removeProfile,
  resolveToken,
  secretSource,
  selectProfile,
  setProfile,
} from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { configPath, type Host, writeLogPath } from "../../core/credentials/paths.ts";
import type { PrivateFiles } from "../../core/credentials/private-file.ts";
import type { Redactor } from "../../core/credentials/redact.ts";
import { grantIdSchema } from "../../core/registry/types.ts";

export type Output = Record<string, unknown>;
export type Context = { readonly host: Host; readonly files: PrivateFiles; readonly redactor: Redactor };
export type Handler = (args: readonly string[], context: Context) => Output;

const SECRET_FLAG = /token|secret|passw|key|credential|bearer|auth/i;
const INSECURE_HTTP_WARNING = "allowInsecureHttp is on: the token travels unencrypted over the LAN; prefer an https:// origin";
const CONFIG = { config: { type: "string" } } as const;
const SELECT = { ...CONFIG, profile: { type: "string" } } as const;

export function refusedFlag(arg: string): AxiError {
  const flag = arg.split("=")[0] ?? arg;
  return SECRET_FLAG.test(flag)
    ? new AxiError("INVALID_ARGUMENT", `${flag} is refused: secrets are never accepted as command-line arguments`, [
        "Reference the token with `ha-axi profile set <name> --token-env <VAR>` or `--token-file <path>`",
      ])
    : new AxiError("INVALID_ARGUMENT", `Unknown flag ${flag}`, ["Run `ha-axi --help` to list commands"]);
}

function parse<T extends ParseArgsOptionsConfig>(args: readonly string[], options: T, positionals: number) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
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

const selector = (values: { readonly config?: string | undefined; readonly profile?: string | undefined }) => ({
  ...(values.config === undefined ? {} : { config: values.config }),
  ...(values.profile === undefined ? {} : { profile: values.profile }),
});

const authStatus: Handler = (args, { host, files, redactor }) => {
  const { values } = parse(args, SELECT, 0);
  const selection = selectProfile(selector(values), host, files);
  resolveToken(selection.token, host, files, redactor, true);
  const fileProtection = selection.fromFile || "file" in selection.token
    ? host.platform === "win32" ? "windows-dacl-verified" : "posix-owner-and-mode"
    : "none";
  return {
    profile: selection.name,
    selectedBy: selection.selectedBy,
    config: selection.config.path,
    origin: selection.origin,
    token: secretSource(selection.token),
    fileProtection,
    readOnly: selection.readOnly,
    writes: selection.writes,
    ...(selection.allowInsecureHttp ? { warnings: [INSECURE_HTTP_WARNING] } : {}),
  };
};

const profileList: Handler = (args, { host, files }) => {
  const { values } = parse(args, CONFIG, 0);
  const location = configPath(host, values.config);
  const config = loadConfig(location, files, host.platform);
  const profiles = Object.entries(config.profiles).map(([name, profile]) => ({
    name,
    origin: profile.origin,
    token: secretSource(profile.token ?? DEFAULT_TOKEN),
    default: config.defaultProfile === name,
    allowWrites: profile.writes?.allowWrites ?? false,
  }));
  const help = profiles.length === 0 ? ["Run `ha-axi profile set <name> --origin <url> --token-env <VAR>` to add a profile"] : [];
  return { config: location.path, count: profiles.length, profiles, ...(help.length > 0 ? { help } : {}) };
};

const profileSet: Handler = (args, { host, files }) => {
  const options = {
    ...CONFIG,
    origin: { type: "string" },
    "token-env": { type: "string" },
    "token-file": { type: "string" },
    "allow-insecure-http": { type: "boolean" },
    "allow-writes": { type: "boolean" },
    "allow-op": { type: "string", multiple: true },
  } as const;
  const { values, positionals } = parse(args, options, 1);
  const [name = ""] = positionals;
  if (values.origin === undefined) throw new AxiError("INVALID_ARGUMENT", "--origin <url> is required");
  const tokenEnv = values["token-env"];
  const tokenFile = values["token-file"];
  const token = tokenEnv !== undefined && tokenFile === undefined ? { env: tokenEnv }
    : tokenFile !== undefined && tokenEnv === undefined ? { file: tokenFile } : undefined;
  if (token === undefined) {
    throw new AxiError("INVALID_ARGUMENT", "Use exactly one of --token-env and --token-file");
  }
  const operations = values["allow-op"] ?? [];
  for (const operation of operations) {
    if (!grantIdSchema.safeParse(operation).success) {
      throw new AxiError("INVALID_ARGUMENT", `--allow-op ${operation} is not a write grant ID`, [`Grant IDs: ${grantIdSchema.options.join(", ")}`]);
    }
  }
  const allowWrites = values["allow-writes"] ?? false;
  const profile: Profile = {
    origin: values.origin,
    token,
    ...(values["allow-insecure-http"] === true ? { allowInsecureHttp: true } : {}),
    ...(allowWrites || operations.length > 0 ? { writes: { allowWrites, operations } } : {}),
  };
  const location = setProfile(selector(values), name, profile, host, files);
  return {
    profile: name,
    config: location.path,
    origin: profile.origin,
    token: secretSource(token),
    ...(profile.allowInsecureHttp === true ? { warnings: [INSECURE_HTTP_WARNING] } : {}),
    help: [`Run \`ha-axi auth status --profile ${name}\` to check it`],
  };
};

const profileRemove: Handler = (args, { host, files }) => {
  const { values, positionals } = parse(args, CONFIG, 1);
  const [name = ""] = positionals;
  const location = removeProfile(selector(values), name, host, files);
  return { removed: name, config: location.path };
};

const configPathCommand: Handler = (args, { host }) => {
  const { values } = parse(args, CONFIG, 0);
  const location = configPath(host, values.config);
  return { config: location.path, source: location.source, writeLog: writeLogPath(host) };
};

export const handlers: Readonly<Record<string, Handler>> = {
  "auth status": authStatus,
  "profile list": profileList,
  "profile set": profileSet,
  "profile remove": profileRemove,
  "config path": configPathCommand,
};
