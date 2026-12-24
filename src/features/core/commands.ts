import { z } from "zod";
import {
  DEFAULT_TOKEN,
  loadConfig,
  optionalEnvBoolean,
  type Profile,
  removeProfile,
  resolveToken,
  secretSource,
  selectProfile,
  setProfile,
} from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { configPath, writeLogPath } from "../../core/credentials/paths.ts";
import { CONFIG, type Context, type Handler, parse, SELECT, selector } from "../../core/output/command.ts";
import { grantIdSchema } from "../../core/registry/types.ts";
import { connect, readJson } from "../../core/transport/rest.ts";
import { handlers as writesHandlers } from "./writes-status.ts";

const INSECURE_HTTP_WARNING = "allowInsecureHttp is on: the token travels unencrypted over the LAN; prefer an https:// origin";
const NEXT_STEPS = ["Run `ha-axi status` for instance details", "Run `ha-axi config check` to validate the configuration"];

const coreConfigSchema = z.object({
  version: z.string(),
  state: z.string(),
  location_name: z.string(),
  time_zone: z.string(),
  config_source: z.string(),
  components: z.array(z.string()),
});
const checkConfigSchema = z.object({
  result: z.enum(["valid", "invalid"]),
  errors: z.string().nullable(),
  warnings: z.string().nullable(),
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
    allowWrites: profile.writes?.allowWrites ?? !(optionalEnvBoolean(host.env, "HA_AXI_HOSTED") ?? false),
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
    ...(operations.length > 0 ? { writes: { allowWrites, operations } } : allowWrites ? { writes: { allowWrites } } : {}),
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

async function instance(args: readonly string[], { host, files, redactor, userAgent }: Context) {
  const { values } = parse(args, SELECT, 0);
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, userAgent);
  return { selection, config: await readJson(session, { method: "GET", path: "/api/config" }, coreConfigSchema) };
}

const doctor: Handler = async (args, context) => {
  const { selection, config } = await instance(args, context);
  const warnings = [
    ...(selection.allowInsecureHttp ? [INSECURE_HTTP_WARNING] : []),
    ...(config.state === "RUNNING" ? [] : [`Home Assistant reports state ${config.state}, not RUNNING`]),
  ];
  return {
    profile: selection.name,
    origin: selection.origin,
    token: secretSource(selection.token),
    homeAssistant: { version: config.version, state: config.state, components: config.components.length },
    ...(warnings.length > 0 ? { warnings } : {}),
    help: NEXT_STEPS,
  };
};

const status: Handler = async (args, context) => {
  const { config } = await instance(args, context);
  return {
    version: config.version,
    state: config.state,
    location: config.location_name,
    timeZone: config.time_zone,
    configSource: config.config_source,
    components: config.components.length,
    help: ["Run `ha-axi config check` to validate the configuration"],
  };
};

const configCheck: Handler = async (args, { host, files, redactor, userAgent }) => {
  const { values } = parse(args, SELECT, 0);
  const session = connect(selectProfile(selector(values), host, files), host, files, redactor, userAgent);
  const check = await readJson(session, { method: "POST", path: "/api/config/core/check_config" }, checkConfigSchema);
  return {
    ...check,
    ...(check.result === "invalid" ? { help: ["Fix the reported errors, then run `ha-axi config check` again"] } : {}),
  };
};

export const handlers: Readonly<Record<string, Handler>> = {
  doctor,
  status,
  "config check": configCheck,
  "auth status": authStatus,
  "profile list": profileList,
  "profile set": profileSet,
  "profile remove": profileRemove,
  "config path": configPathCommand,
  ...writesHandlers,
};
