import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./support/run.ts";

const CANARY = "canary-ha-token-5f1d9c";
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-cred-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const configFile = (): string => join(home, ".config", "ha-axi", "config.json");

function cli(args: readonly string[], extra: Record<string, string> = {}) {
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("HA_AXI_") && !key.startsWith("XDG_"));
  return runCli(args, { ...Object.fromEntries(inherited), HOME: home, ...extra });
}

function writeConfig(config: unknown, mode = 0o600): void {
  mkdirSync(dirname(configFile()), { recursive: true, mode: 0o700 });
  writeFileSync(configFile(), JSON.stringify(config));
  chmodSync(configFile(), mode);
}

function writeSecret(name: string, content: string, mode = 0o600): string {
  const path = join(home, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

const TWO_PROFILES = {
  version: 1,
  defaultProfile: "b",
  profiles: {
    a: { origin: "https://a.example.test", token: { env: "A_TOKEN" } },
    b: { origin: "https://b.example.test", token: { env: "B_TOKEN" } },
  },
};
const TOKENS = { A_TOKEN: `${CANARY}-a`, B_TOKEN: `${CANARY}-b` };

describe("CRED-001 profile resolution", () => {
  it.each([
    ["--profile over HA_AXI_PROFILE", ["--profile", "a"], { HA_AXI_PROFILE: "b" }, "a", "flag", "https://a.example.test", "env:A_TOKEN"],
    ["HA_AXI_PROFILE over the env profile", [], { HA_AXI_PROFILE: "a", HA_AXI_ORIGIN: "https://env.example.test", HA_AXI_TOKEN: CANARY }, "a", "HA_AXI_PROFILE", "https://a.example.test", "env:A_TOKEN"],
    ["complete env profile over defaultProfile", [], { HA_AXI_ORIGIN: "https://env.example.test", HA_AXI_TOKEN: CANARY }, "env", "env-profile", "https://env.example.test", "env:HA_AXI_TOKEN"],
    ["defaultProfile", [], {}, "b", "defaultProfile", "https://b.example.test", "env:B_TOKEN"],
  ])("selects by %s", async (_case, args, env, profile, selectedBy, origin, token) => {
    writeConfig(TWO_PROFILES);
    const result = await cli(["auth", "status", ...args], { ...TOKENS, ...env });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`profile: ${profile}\nselectedBy: ${selectedBy}\n`);
    expect(result.stdout).toContain(`origin: "${origin}"\ntoken: "${token}"\n`);
    expect(result.stdout).not.toContain(CANARY);
  });

  it("selects the sole profile when there is no defaultProfile", async () => {
    writeConfig({ version: 1, profiles: { only: { origin: "https://only.example.test" } } });
    const result = await cli(["auth", "status"], { HA_AXI_TOKEN: CANARY });
    expect(result.stdout).toContain('profile: only\nselectedBy: sole\n');
    expect(result.stdout).toContain('token: "env:HA_AXI_TOKEN"\n');
  });

  it.each([
    ["no profiles", undefined, [], "PROFILE_REQUIRED"],
    ["several profiles without defaultProfile", { ...TWO_PROFILES, defaultProfile: undefined }, [], "PROFILE_AMBIGUOUS"],
    ["an unknown --profile", TWO_PROFILES, ["--profile", "c"], "PROFILE_NOT_FOUND"],
  ])("fails with a profile error for %s", async (_case, config, args, code) => {
    if (config !== undefined) writeConfig(config);
    const result = await cli(["auth", "status", ...args], TOKENS);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain(`code: ${code}\n`);
  });
});

describe("CRED-002 fail closed without echoing secrets", () => {
  const profileWith = (token: unknown) => ({ version: 1, profiles: { a: { origin: "https://a.example.test", token } } });

  it.each([
    ["a partial env profile", undefined, ["auth", "status"], { HA_AXI_ORIGIN: "https://env.example.test" }, "CONFIG_INVALID", "HA_AXI_TOKEN"],
    ["an inline secret", profileWith(CANARY), ["auth", "status"], {}, "CONFIG_INVALID", "profiles.a.token"],
    ["a stored SecretRef", profileWith({ stored: true }), ["auth", "status"], {}, "CONFIG_INVALID", "profiles.a.token"],
    ["an invalid SecretRef env name", profileWith({ env: "1-BAD" }), ["auth", "status"], {}, "CONFIG_INVALID", "profiles.a.token"],
    ["an invalid HA_AXI_READ_ONLY", profileWith({ env: "A_TOKEN" }), ["auth", "status"], { HA_AXI_READ_ONLY: "yes" }, "CONFIG_INVALID", "HA_AXI_READ_ONLY"],
    ["a --token flag", undefined, ["profile", "set", "a", "--origin", "https://a.example.test", "--token", CANARY], {}, "INVALID_ARGUMENT", "--token"],
    ["a --token= flag", undefined, ["profile", "set", "a", "--origin", "https://a.example.test", `--token=${CANARY}`], {}, "INVALID_ARGUMENT", "--token"],
  ])("refuses %s", async (_case, config, args, env, code, field) => {
    if (config !== undefined) writeConfig(config);
    const result = await cli(args, { ...TOKENS, ...env });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain(`code: ${code}\n`);
    expect(result.stdout).toContain(field);
    expect(result.stdout + result.stderr).not.toContain(CANARY);
    expect(existsSync(configFile())).toBe(config !== undefined);
  });
});

describe("CRED-003 no source mixing", () => {
  it("uses only the selected file profile and its SecretRef while competing env profile variables are set", async () => {
    writeConfig({ version: 1, profiles: { prod: { origin: "https://prod.example.test", token: { env: "PROD_TOKEN" } } } });
    const result = await cli(["auth", "status", "--profile", "prod"], {
      PROD_TOKEN: `${CANARY}-prod`,
      HA_AXI_ORIGIN: "https://competing.example.test",
      HA_AXI_TOKEN: CANARY,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('origin: "https://prod.example.test"\ntoken: "env:PROD_TOKEN"\n');
    expect(result.stdout).not.toContain("competing");
  });
});

describe("CRED-004 SecretRef resolution through auth status", () => {
  it("accepts a private token file with a BOM and trailing CRLF", async () => {
    const token = writeSecret("token", `\uFEFF${CANARY}\r\n`);
    writeConfig({ version: 1, profiles: { a: { origin: "https://a.example.test", token: { file: token } } } });
    const result = await cli(["auth", "status"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`token: "file:${token}"\nfileProtection: posix-owner-and-mode\n`);
  });

  it("fails with AUTH_REQUIRED when the referenced env variable is unset", async () => {
    writeConfig(TWO_PROFILES);
    const result = await cli(["auth", "status"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("code: AUTH_REQUIRED\n");
    expect(result.stdout).toContain("env:B_TOKEN");
  });
});

describe("CRED-005 private files", () => {
  const fileProfile = (file: string) => ({ version: 1, profiles: { a: { origin: "https://a.example.test", token: { file } } } });

  it("refuses a token file readable by group or other and names the chmod fix", async () => {
    const token = writeSecret("token", CANARY, 0o644);
    writeConfig(fileProfile(token));
    const result = await cli(["auth", "status"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("code: CONFIG_INSECURE\n");
    expect(result.stdout).toContain(`chmod 600 ${token}`);
    expect(result.stdout).not.toContain(CANARY);
  });

  it("refuses a symlinked token file", async () => {
    const target = writeSecret("target", CANARY);
    const link = join(home, "link");
    symlinkSync(target, link);
    writeConfig(fileProfile(link));
    const result = await cli(["auth", "status"]);
    expect(result.stdout).toContain("code: CONFIG_INSECURE\n");
    expect(result.stdout).toContain(`${link} is a symlink`);
  });

  it("refuses a relative token file path", async () => {
    writeConfig(fileProfile("./token"));
    const result = await cli(["auth", "status"]);
    expect(result.stdout).toContain("code: CONFIG_INVALID\n");
    expect(result.stdout).toContain("profiles.a.token.file must be an absolute path");
  });

  it("refuses a group-writable config.json", async () => {
    writeConfig(TWO_PROFILES, 0o664);
    const result = await cli(["auth", "status"], TOKENS);
    expect(result.stdout).toContain("code: CONFIG_INSECURE\n");
    expect(result.stdout).toContain(`chmod 600 ${configFile()}`);
  });
});

describe("CRED-006 local LAN HTTP deviation", () => {
  it.each([
    ["http://192.168.0.10:8123", "false", false],
    ["http://127.0.0.1:8123", "false", false],
    ["http://192.168.0.10:8123", "true", true],
    ["http://127.0.0.1:8123", "true", true],
    ["http://192.0.2.10:8123", "true", false],
    ["http://public.example.com:8123", "true", false],
  ])("%s with HA_AXI_ALLOW_INSECURE_HTTP=%s accepted=%s", async (origin, allow, accepted) => {
    const result = await cli(["auth", "status"], { HA_AXI_ORIGIN: origin, HA_AXI_TOKEN: CANARY, HA_AXI_ALLOW_INSECURE_HTTP: allow });
    expect(result.code).toBe(accepted ? 0 : 2);
    if (accepted) expect(result.stdout).toContain('warnings[1]: "allowInsecureHttp is on');
    else expect(result.stdout).toMatch(/code: CONFIG_INVALID\n {2}message: "HA_AXI_ORIGIN uses http:\/\//);
  });

  it("refuses to save a public http origin with --allow-insecure-http", async () => {
    const result = await cli(["profile", "set", "lan", "--origin", "http://192.0.2.10:8123", "--allow-insecure-http"]);
    expect(result.stdout).toContain("code: CONFIG_INVALID\n");
    expect(existsSync(configFile())).toBe(false);
  });
});

describe("profile and config commands", () => {
  it("sets, lists and removes profiles in a private config.json", async () => {
    const first = await cli(["profile", "set", "home", "--origin", "https://ha.example.test", "--token-env", "HOME_TOKEN", "--allow-writes", "--allow-op", "states.set"]);
    expect(first.code).toBe(0);
    await cli(["profile", "set", "lab", "--origin", "http://homeassistant.local:8123", "--allow-insecure-http"]);
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(configFile())).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({
      version: 1,
      profiles: {
        home: { origin: "https://ha.example.test", token: { env: "HOME_TOKEN" }, writes: { allowWrites: true, operations: ["states.set"] } },
        lab: { origin: "http://homeassistant.local:8123", allowInsecureHttp: true },
      },
    });
    const listed = await cli(["profile", "list"]);
    expect(listed.stdout).toContain(
      'profiles[2]{name,origin,token,default,allowWrites}:\n  home,"https://ha.example.test","env:HOME_TOKEN",false,true\n  lab,"http://homeassistant.local:8123","env:HA_AXI_TOKEN",false,false\n',
    );
    const removed = await cli(["profile", "remove", "home"]);
    expect(removed.code).toBe(0);
    expect((await cli(["profile", "list"])).stdout).toContain("count: 1\n");
    expect((await cli(["profile", "remove", "home"])).stdout).toContain("code: PROFILE_NOT_FOUND\n");
  });

  it("refuses an unknown write grant ID", async () => {
    const result = await cli(["profile", "set", "home", "--origin", "https://ha.example.test", "--allow-op", "api.raw.write"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("--allow-op api.raw.write is not a write grant ID");
  });

  it("reports an empty profile list definitively", async () => {
    const result = await cli(["profile", "list"]);
    expect(result.stdout).toContain("count: 0\nprofiles: []\n");
  });

  it.each([
    [{}, join(".config", "ha-axi", "config.json"), "default", join(".local", "state", "ha-axi", "writes.log")],
    [{ XDG_CONFIG_HOME: "/xdg/config", XDG_STATE_HOME: "/xdg/state" }, "/xdg/config/ha-axi/config.json", "default", "/xdg/state/ha-axi/writes.log"],
    [{ HA_AXI_CONFIG: "/custom/config.json", HA_AXI_WRITE_LOG: "/custom/writes.log" }, "/custom/config.json", "HA_AXI_CONFIG", "/custom/writes.log"],
  ])("prints the config and write log paths for %j", async (env, config, source, writeLog) => {
    const result = await cli(["config", "path"], env);
    const absolute = (path: string): string => (path.startsWith("/") ? path : join(home, path));
    expect(result.stdout).toBe(`config: ${absolute(config)}\nsource: ${source}\nwriteLog: ${absolute(writeLog)}\n`);
  });
});
