import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { windowsAcl } from "../src/core/credentials/private-file.ts";
import { isolatedEnv, runCli, runNode } from "./support/run.ts";

const windows = process.platform === "win32";
const shippedJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const credentialSchema = z.fromJSONSchema(z.record(z.string(), z.unknown()).parse(shippedJson("axi-credential.schema.json")));
const HOSTED_PROFILE = {
  origin: "https://ha.example.com:8123",
  token: { env: "ARTIUM_SECRET_0" },
  writes: { allowWrites: true, operations: ["states.set"] },
};
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ha-axi-artium-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writePrivateConfig(config: unknown): void {
  const file = join(dir, windows ? "Roaming" : ".config", "ha-axi", "config.json");
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(config));
  if (windows) windowsAcl.restrict(file, false);
  else chmodSync(file, 0o600);
}

describe("shipped axi-credential.schema.json", () => {
  it.each([
    HOSTED_PROFILE.origin,
    "https://ha.example.com:1",
    "https://xn--bcher-kva.example:8123",
    "https://192.0.2.10:65535",
    "https://[2001:db8::1]",
  ])("accepts the hosted origin %s in both the schema and CLI", async (origin) => {
    const profile = { ...HOSTED_PROFILE, origin };
    expect(credentialSchema.safeParse(profile).success).toBe(true);
    writePrivateConfig({ version: 1, defaultProfile: "artium", profiles: { artium: profile } });
    const result = await runCli(["auth", "status"], isolatedEnv(dir, { ARTIUM_SECRET_0: "canary-artium-token" }));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ profile: "artium", origin });
  });

  it("marks the token as the secret field Artium replaces", () => {
    expect(z.object({ properties: z.object({ token: z.object({ "x-secret": z.literal(true) }) }) }).safeParse(shippedJson("axi-credential.schema.json")).success).toBe(true);
  });

  it.each([
    ["an http:// origin", { origin: "http://192.168.1.10:8123" }],
    ["allowInsecureHttp", { allowInsecureHttp: true }],
    ["an inline token", { token: "canary-inline-token" }],
    ["a stored token", { token: { stored: true } }],
    ["an unknown grant", { writes: { allowWrites: true, operations: ["hassio.write"] } }],
    ["an origin with a path", { origin: "https://ha.example.com/api" }],
    ["port zero", { origin: "https://ha.example.com:0" }],
    ["a port above 65535", { origin: "https://ha.example.com:65536" }],
    ["port 70000", { origin: "https://ha.example.com:70000" }],
  ])("rejects %s in a hosted profile", (_case, change) => {
    expect(credentialSchema.safeParse({ ...HOSTED_PROFILE, ...change }).success).toBe(false);
  });
});

describe("shipped artium-inventory.json", () => {
  it("blocks the local profile commands for hosted Artium", () => {
    const inventory = z
      .object({ commands: z.array(z.object({ name: z.string() })), blockedCommands: z.array(z.string()) })
      .parse(shippedJson("artium-inventory.json"));
    expect(inventory.blockedCommands).toEqual(["profile set", "profile remove"]);
    expect(inventory.commands.map((command) => command.name)).toEqual(expect.arrayContaining(inventory.blockedCommands));
  });

  it("labels every command read, write or local-write, and labels raw calls one by one", () => {
    const commands = z
      .array(z.object({ name: z.string(), effect: z.string(), callEffects: z.unknown().optional() }))
      .parse(z.object({ commands: z.unknown() }).parse(shippedJson("artium-inventory.json")).commands);
    expect(new Set(commands.map((command) => command.effect))).toEqual(new Set(["read", "write", "local-write"]));
    const effect = (name: string) => commands.find((command) => command.name === name)?.effect;
    expect([effect("profile set"), effect("profile remove"), effect("api"), effect("ws")]).toEqual(["local-write", "local-write", "write", "write"]);
    const callEffects = z.object({ otherwise: z.literal("write"), read: z.array(z.record(z.string(), z.unknown())) });
    const api = callEffects.parse(commands.find((command) => command.name === "api")?.callEffects);
    const pattern = new RegExp(z.string().parse(api.read[0]?.["pathPattern"]));
    expect(["/api/states", "/api/config", "/api/error_log", "/api/hassio/supervisor/info"].map((path) => pattern.test(path))).toEqual([true, true, false, false]);
    expect(api.read[1]).toEqual({ method: "POST", paths: ["/api/config/core/check_config", "/api/template"] });
    const ws = callEffects.parse(commands.find((command) => command.name === "ws")?.callEffects);
    expect(ws.read[0]?.["types"]).toEqual(expect.arrayContaining(["get_states", "get_config"]));
    expect(ws.read[0]?.["types"]).not.toEqual(expect.arrayContaining(["call_service"]));
  });
});

describe("npm package", () => {
  it("is @knowttl/ha-axi and ships the files Artium reads", async () => {
    const { stdout } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { shell: windows });
    const [pack] = z.array(z.object({ name: z.string(), files: z.array(z.object({ path: z.string() })) })).parse(JSON.parse(stdout));
    expect(pack?.name).toBe("@knowttl/ha-axi");
    expect(pack?.files.map((file) => file.path)).toEqual(expect.arrayContaining(["artium-inventory.json", "axi-credential.schema.json", "skills/ha-axi/SKILL.md"]));
  });
});

describe("opt-in Artium check", () => {
  const artium = (repo?: string) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "ARTIUM_AXI_REPO"));
    return runNode(["scripts/artium.ts"], repo === undefined ? env : { ...env, ARTIUM_AXI_REPO: repo });
  };
  const fakeArtium = (exitCode: number, checkout = dir): string => {
    mkdirSync(join(checkout, "tools/inventories"), { recursive: true });
    writeFileSync(join(checkout, "tools/inventories/ha-axi.json"), "{}\n");
    const { packageManager } = z.object({ packageManager: z.string() }).parse(shippedJson("package.json"));
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ private: true, packageManager, scripts: { check: `node -e "process.exit(${String(exitCode)})"` } }));
    return checkout;
  };

  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])("prints a named skip and passes when ARTIUM_AXI_REPO is %s", async (_case, repo) => {
    const result = await artium(repo);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("skip artium: ARTIUM_AXI_REPO is not set;");
  });

  it.each([
    ["ARTIUM_AXI_REPO cannot be resolved", "unresolvable", "ARTIUM_AXI_REPO does not point to an artium-axi checkout (cannot resolve directory)"],
    ["ARTIUM_AXI_REPO is not an artium-axi checkout", "", "ARTIUM_AXI_REPO does not point to an artium-axi checkout"],
    ["the checkout lacks the ha-axi inventory", "package-only", "ARTIUM_AXI_REPO has no tools/inventories/ha-axi.json"],
    ["the package manifest is a directory", "package-directory", "ARTIUM_AXI_REPO does not point to an artium-axi checkout"],
    ["the ha-axi inventory is a directory", "inventory-directory", "ARTIUM_AXI_REPO has no tools/inventories/ha-axi.json"],
  ])("fails when %s", async (_case, setup, message) => {
    if (setup === "package-only") writeFileSync(join(dir, "package.json"), "{}");
    if (setup === "package-directory") {
      fakeArtium(3);
      rmSync(join(dir, "package.json"));
      mkdirSync(join(dir, "package.json"));
    }
    if (setup === "inventory-directory") {
      fakeArtium(3);
      const inventory = join(dir, "tools/inventories/ha-axi.json");
      rmSync(inventory);
      mkdirSync(inventory);
    }
    const result = await artium(setup === "unresolvable" ? join(dir, "missing") : dir);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`ARTIUM_PREREQUISITE_MISSING ${message}`);
  });

  it("runs Artium's pnpm check when the prerequisites are present and fails when it fails", async () => {
    const result = await artium(fakeArtium(3));
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("ARTIUM_CHECK_FAILED pnpm check in ARTIUM_AXI_REPO exited 3");
  });

  it("passes when Artium's pnpm check passes", async () => {
    const result = await artium(fakeArtium(0));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("pass artium: pnpm check in ARTIUM_AXI_REPO\n");
  });

  it.skipIf(windows)("executes the checkout reached by resolving a symlink before its parent", async () => {
    const current = join(dir, "projects", "current");
    mkdirSync(current, { recursive: true });
    symlinkSync(current, join(dir, "work"), "dir");
    fakeArtium(7, join(dir, "projects", "artium-axi"));

    const result = await artium(`${dir}/work/../artium-axi`);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("ARTIUM_CHECK_FAILED pnpm check in ARTIUM_AXI_REPO exited 7");
  });
});
