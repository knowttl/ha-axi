import { z } from "zod";
import { AxiError } from "./errors.ts";
import { configPath, type Environment, type Host, type Located, pathApi } from "./paths.ts";
import type { PrivateFiles } from "./private-file.ts";
import type { Redactor } from "./redact.ts";

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SECRET_REF_HINT =
  'must be a SecretRef {"env": "NAME"} or {"file": "/absolute/path"}; inline secret values and {"stored": true} are not accepted';

const secretRefSchema = z.union([
  z.strictObject({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
  z.strictObject({ file: z.string().min(1) }),
]);
const writesSchema = z.strictObject({ allowWrites: z.boolean(), operations: z.array(z.string()).optional() });
const profileSchema = z.strictObject({
  origin: z.string(),
  token: secretRefSchema.optional(),
  allowInsecureHttp: z.boolean().optional(),
  writes: writesSchema.optional(),
  showSecrets: z.boolean().optional(),
});
const configSchema = z.strictObject({
  version: z.literal(1),
  defaultProfile: z.string().regex(PROFILE_NAME).optional(),
  profiles: z.record(z.string().regex(PROFILE_NAME), profileSchema),
});

export type SecretRef = z.infer<typeof secretRefSchema>;
export type Writes = z.infer<typeof writesSchema>;
export type Profile = z.infer<typeof profileSchema>;
export type Config = z.infer<typeof configSchema>;
export type SelectedBy = "flag" | "HA_AXI_PROFILE" | "env-profile" | "defaultProfile" | "sole";
export type Selection = {
  readonly name: string;
  readonly selectedBy: SelectedBy;
  readonly config: Located;
  readonly fromFile: boolean;
  readonly origin: string;
  readonly allowInsecureHttp: boolean;
  readonly token: SecretRef;
  readonly writes: Writes;
  readonly readOnly: boolean;
  readonly hosted: boolean;
  readonly showSecrets: boolean | undefined;
};

export const DEFAULT_TOKEN: SecretRef = { env: "HA_AXI_TOKEN" };
const READ_ONLY_WRITES: Writes = { allowWrites: false, operations: [] };
const ALL_WRITES: Writes = { allowWrites: true };
const defaultWrites = (hosted: boolean): Writes => (hosted ? READ_ONLY_WRITES : ALL_WRITES);

const invalid = (message: string, help: readonly string[] = []): AxiError => new AxiError("CONFIG_INVALID", message, help);

export const optionalEnvBoolean = (env: Environment, name: string): boolean | undefined =>
  env[name] === undefined || env[name] === "" ? undefined : envBoolean(env, name);

export const hostedRun = (env: Environment): boolean => optionalEnvBoolean(env, "HA_AXI_HOSTED") ?? false;

export function envBoolean(env: Environment, name: string): boolean {
  const value = env[name]?.toLowerCase();
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw invalid(`${name} must be 1, true, 0 or false`);
}

function privateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.startsWith("[")) {
    const ip = host.slice(1, -1);
    return ip === "::1" || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
  }
  const octets = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (octets !== null) {
    const a = Number(octets[1]);
    const b = Number(octets[2]);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return host === "localhost" || host.endsWith(".local") || !host.includes(".");
}

export function originProblem(origin: string, allowInsecureHttp: boolean): string | undefined {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "is not a valid URL";
  }
  if (!/^[a-z][a-z\d+.-]*:\/\/[^/\\?#@\s]+$/i.test(origin) || /\p{Cc}/u.test(origin)) return "must be a bare origin such as https://ha.example.com:8123, with no path, query, userinfo, fragment or trailing slash";
  if (url.protocol === "https:") return undefined;
  if (url.protocol !== "http:") return "must use https://";
  if (!allowInsecureHttp) return "uses http://, which needs allowInsecureHttp: true and a local or private host";
  if (!privateHost(url.hostname)) {
    return "uses http:// with a host that is not loopback, RFC 1918, link-local, IPv6 ULA, .local or a single-label LAN name";
  }
  return undefined;
}

function filePathProblem(path: string, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(path) ? undefined : "must be an absolute drive path such as C:\\secrets\\ha-token; relative, UNC and device paths are refused";
  }
  return pathApi(platform).isAbsolute(path) ? undefined : "must be an absolute path";
}

export function profileProblems(profile: Profile, platform: NodeJS.Platform): string[] {
  const problems: string[] = [];
  const origin = originProblem(profile.origin, profile.allowInsecureHttp ?? false);
  if (origin !== undefined) problems.push(`origin ${origin}`);
  if (profile.token !== undefined && "file" in profile.token) {
    const file = filePathProblem(profile.token.file, platform);
    if (file !== undefined) problems.push(`token.file ${file}`);
  }
  return problems;
}

function issueText(error: z.ZodError): string {
  const [issue] = error.issues;
  const path = issue?.path.map(String).join(".") ?? "";
  const tokenField = issue?.path.at(-1) === "token" && (issue.path.length === 1 || issue.path.length === 3);
  const message = tokenField ? SECRET_REF_HINT : (issue?.message ?? "is invalid");
  return `field ${path === "" ? "(root)" : path}: ${message}`;
}

export function parseConfig(raw: string, location: string, platform: NodeJS.Platform): Config {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw invalid(`${location} is not valid JSON`);
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) throw invalid(`${location} ${issueText(parsed.error)}`);
  const config = parsed.data;
  for (const [name, profile] of Object.entries(config.profiles)) {
    const [problem] = profileProblems(profile, platform);
    if (problem !== undefined) throw invalid(`${location} field profiles.${name}.${problem}`);
  }
  if (config.defaultProfile !== undefined && !Object.hasOwn(config.profiles, config.defaultProfile)) {
    throw invalid(`${location} field defaultProfile names a profile that does not exist`);
  }
  return config;
}

export function loadConfig(location: Located, files: PrivateFiles, platform: NodeJS.Platform, verify = false): Config {
  const raw = files.read(location.path, "config", verify);
  if (raw !== undefined) return parseConfig(raw, location.path, platform);
  if (location.source !== "default") throw invalid(`${location.path} (selected by ${location.source === "flag" ? "--config" : "HA_AXI_CONFIG"}) does not exist`);
  return { version: 1, profiles: {} };
}

type Flags = { readonly readOnly: boolean; readonly hosted: boolean };

function fromFile(config: Config, location: Located, name: string, selectedBy: SelectedBy, { readOnly, hosted }: Flags): Selection {
  const profile = Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
  if (profile === undefined) {
    throw new AxiError("PROFILE_NOT_FOUND", `Profile ${name} is not defined in ${location.path}`, ["Run `ha-axi profile list` to see the defined profiles"]);
  }
  if (hosted && profile.writes !== undefined && profile.writes.operations === undefined) {
    throw invalid(`${location.path} field profiles.${name}.writes.operations: Invalid input: expected array, received undefined`);
  }
  return {
    name,
    selectedBy,
    config: location,
    fromFile: true,
    origin: profile.origin,
    allowInsecureHttp: profile.allowInsecureHttp ?? false,
    token: profile.token ?? DEFAULT_TOKEN,
    writes: profile.writes ?? defaultWrites(hosted),
    readOnly,
    hosted,
    showSecrets: profile.showSecrets,
  };
}

export function selectProfile(options: { config?: string; profile?: string }, host: Host, files: PrivateFiles): Selection {
  const flags = { readOnly: envBoolean(host.env, "HA_AXI_READ_ONLY"), hosted: hostedRun(host.env) };
  const location = configPath(host, options.config);
  const envName = host.env["HA_AXI_PROFILE"];
  const requested = options.profile ?? (envName === "" ? undefined : envName);
  if (requested !== undefined) {
    const selectedBy = options.profile === undefined ? "HA_AXI_PROFILE" : "flag";
    if (!PROFILE_NAME.test(requested)) {
      const code = selectedBy === "flag" ? "INVALID_ARGUMENT" : "CONFIG_INVALID";
      throw new AxiError(code, `${selectedBy === "flag" ? "--profile" : "HA_AXI_PROFILE"} must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`);
    }
    return fromFile(loadConfig(location, files, host.platform, true), location, requested, selectedBy, flags);
  }
  const origin = host.env["HA_AXI_ORIGIN"];
  const allowInsecureHttp = envBoolean(host.env, "HA_AXI_ALLOW_INSECURE_HTTP");
  if (origin !== undefined && origin !== "") {
    if ((host.env["HA_AXI_TOKEN"] ?? "") === "") {
      throw invalid("The environment profile is incomplete: set both HA_AXI_ORIGIN and HA_AXI_TOKEN, or unset HA_AXI_ORIGIN");
    }
    const problem = originProblem(origin, allowInsecureHttp);
    if (problem !== undefined) throw invalid(`HA_AXI_ORIGIN ${problem}`);
    const showSecrets = optionalEnvBoolean(host.env, "HA_AXI_SHOW_SECRETS");
    return {
      name: "env", selectedBy: "env-profile", config: location, fromFile: false, origin, allowInsecureHttp, token: DEFAULT_TOKEN,
      writes: defaultWrites(flags.hosted), ...flags, showSecrets,
    };
  }
  const config = loadConfig(location, files, host.platform, true);
  if (config.defaultProfile !== undefined) return fromFile(config, location, config.defaultProfile, "defaultProfile", flags);
  const names = Object.keys(config.profiles);
  const [sole] = names;
  if (names.length === 1 && sole !== undefined) return fromFile(config, location, sole, "sole", flags);
  const help = ["Run `ha-axi profile set <name> --origin <url> --token-env <VAR>`, or pass --profile <name>"];
  if (names.length === 0) throw new AxiError("PROFILE_REQUIRED", `No profile is configured in ${location.path} or the environment`, help);
  throw new AxiError("PROFILE_AMBIGUOUS", `${location.path} defines ${String(names.length)} profiles and no defaultProfile`, help);
}

export const secretSource = (ref: SecretRef): string => ("env" in ref ? `env:${ref.env}` : `file:${ref.file}`);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MIN_REDACT_LENGTH = 8;

export function registerFlowSecret(redactor: Redactor, value: string): void {
  if (value.length >= MIN_REDACT_LENGTH) redactor.register(value);
  else redactor.registerShort(value);
}

export function resolveFlowSecret(ref: SecretRef, host: Host, files: PrivateFiles, redactor: Redactor): string {
  if ("env" in ref) {
    if (!ENV_NAME.test(ref.env)) {
      throw new AxiError("INVALID_ARGUMENT", `Invalid environment variable name ${ref.env}`);
    }
    if (ref.env.toUpperCase().startsWith("HA_AXI_")) {
      throw new AxiError("INVALID_ARGUMENT", `Environment variable ${ref.env} is refused: HA_AXI_* variables cannot be bound to flow fields`);
    }
    const value = host.env[ref.env];
    if (value === undefined || value === "") {
      throw new AxiError("INVALID_ARGUMENT", `No secret found at env:${ref.env}`);
    }
    registerFlowSecret(redactor, value);
    return value;
  }
  const problem = filePathProblem(ref.file, host.platform);
  if (problem !== undefined) {
    throw new AxiError("INVALID_ARGUMENT", `--secret-file ${ref.file} ${problem}`);
  }
  const raw = files.read(ref.file, "secret", true);
  if (raw === undefined) {
    throw new AxiError("INVALID_ARGUMENT", `Secret file ${ref.file} does not exist`);
  }
  const value = raw.replace(/\r?\n$/, "");
  if (value === "") {
    throw new AxiError("INVALID_ARGUMENT", `Secret file ${ref.file} is empty`);
  }
  registerFlowSecret(redactor, value);
  return value;
}

export function resolveToken(ref: SecretRef, host: Host, files: PrivateFiles, redactor: Redactor, verify = false): string {
  const source = secretSource(ref);
  const raw = "env" in ref ? host.env[ref.env] : files.read(ref.file, "secret", verify)?.replace(/^\uFEFF/, "").trimEnd();
  if (raw === undefined || raw === "") {
    throw new AxiError("AUTH_REQUIRED", `No token found at ${source}`, ["Provide the Home Assistant long-lived access token through the profile's SecretRef"]);
  }
  redactor.registerOwn(raw);
  if (!/^[\x21-\x7e]+$/.test(raw)) throw invalid(`The token from ${source} contains whitespace, control or non-ASCII characters`);
  return raw;
}

const serialize = (config: Config): string => `${JSON.stringify(config, null, 2)}\n`;

export function setProfile(options: { config?: string }, name: string, profile: Profile, host: Host, files: PrivateFiles): Located {
  if (!PROFILE_NAME.test(name)) throw new AxiError("INVALID_ARGUMENT", "Profile names must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$");
  const checked = profileSchema.safeParse(profile);
  if (!checked.success) throw invalid(`Profile ${name} ${issueText(checked.error)}`);
  const [problem] = profileProblems(profile, host.platform);
  if (problem !== undefined) throw invalid(`Profile ${name} field ${problem}`);
  const location = configPath(host, options.config);
  files.update(location.path, location.source === "default", () => {
    const raw = files.read(location.path, "config");
    const config: Config = raw === undefined ? { version: 1, profiles: {} } : parseConfig(raw, location.path, host.platform);
    return serialize({ ...config, profiles: { ...config.profiles, [name]: profile } });
  });
  return location;
}

export function removeProfile(options: { config?: string }, name: string, host: Host, files: PrivateFiles): Located {
  const location = configPath(host, options.config);
  files.update(location.path, location.source === "default", () => {
    const config = loadConfig(location, files, host.platform);
    if (!Object.hasOwn(config.profiles, name)) {
      throw new AxiError("PROFILE_NOT_FOUND", `Profile ${name} is not defined in ${location.path}`, ["Run `ha-axi profile list` to see the defined profiles"]);
    }
    const profiles = Object.fromEntries(Object.entries(config.profiles).filter(([key]) => key !== name));
    const { defaultProfile, ...rest } = config;
    return serialize(defaultProfile === name ? { ...rest, profiles } : { ...config, profiles });
  }, false);
  return location;
}
