import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runCli } from "./support/run.ts";

const CANARY = "canary-ha-token-7c41e2";
const VERSION = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;
const CORE_CONFIG = { "GET /api/config": { json: loadFixture("core-config.json") } };
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-health-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(routes: Readonly<Record<string, Reply>>, options: { token?: string; tls?: boolean; cloudflareBlocksAll?: boolean } = {}): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes, ...options });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });

const sent = (ha: FakeHa) => ha.requests.map((request) => [request.method, request.url, request.headers.authorization, request.headers["user-agent"]]);

describe("AC-001 doctor and status", () => {
  it("doctor reports the version, state and component count from one GET /api/config", async () => {
    const ha = await serve(CORE_CONFIG);
    const result = await runCli(["doctor"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({
      profile: "env",
      origin: ha.origin,
      token: "env:HA_AXI_TOKEN",
      homeAssistant: { version: "2026.11.3", state: "RUNNING", components: 6 },
    });
    expect(result.stdout).not.toContain(CANARY);
    expect(sent(ha)).toEqual([["GET", "/api/config", `Bearer ${CANARY}`, `ha-axi/${VERSION}`]]);
  });

  it("status reports the instance summary", async () => {
    const ha = await serve(CORE_CONFIG);
    const result = await runCli(["status"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({
      version: "2026.11.3",
      state: "RUNNING",
      location: "Example Home",
      timeZone: "Etc/UTC",
      configSource: "storage",
      components: 6,
    });
  });

  it("maps a rejected token to AUTH_FAILED without printing it", async () => {
    const ha = await serve(CORE_CONFIG, { token: "a-different-token" });
    const result = await runCli(["doctor"], env(ha));
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("code: AUTH_FAILED");
    expect(result.stdout).not.toContain(CANARY);
  });

  it("maps a Cloudflare Error 1010 block to FORBIDDEN with a User-Agent hint", async () => {
    const ha = await serve(CORE_CONFIG, { cloudflareBlocksAll: true });
    const result = await runCli(["doctor"], env(ha));
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("code: FORBIDDEN");
    expect(result.stdout).toContain("Error 1010");
  });

  it("warns when the profile uses the standalone LAN HTTP deviation", async () => {
    const ha = await serve(CORE_CONFIG, { tls: false });
    const result = await runCli(["doctor"], env(ha, { HA_AXI_ALLOW_INSECURE_HTTP: "true" }));
    expect(result.code).toBe(0);
    expect(z.object({ warnings: z.array(z.string()) }).parse(decode(result.stdout)).warnings).toEqual([
      expect.stringContaining("allowInsecureHttp is on"),
    ]);
  });

  it("verifies the TLS certificate and refuses an untrusted one", async () => {
    const ha = await serve(CORE_CONFIG);
    const result = await runCli(["doctor"], env(ha, { NODE_EXTRA_CA_CERTS: "" }));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_UNREACHABLE");
    expect(result.stdout).toContain("NODE_EXTRA_CA_CERTS");
    expect(ha.requests).toEqual([]);
  });
});

describe("CRED-004 REST bearer from a file SecretRef", () => {
  it("authenticates with a private token file that has a BOM and trailing CRLF", async () => {
    const ha = await serve(CORE_CONFIG);
    const token = join(home, "token");
    writeFileSync(token, `\uFEFF${CANARY}\r\n`);
    chmodSync(token, 0o600);
    const config = join(home, ".config", "ha-axi", "config.json");
    mkdirSync(join(home, ".config", "ha-axi"), { recursive: true, mode: 0o700 });
    writeFileSync(config, JSON.stringify({ version: 1, profiles: { home: { origin: ha.origin, token: { file: token } } } }));
    chmodSync(config, 0o600);
    const result = await runCli(["doctor"], isolatedEnv(home, { NODE_EXTRA_CA_CERTS: ha.caFile }));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ profile: "home", token: `file:${token}` });
    expect(sent(ha)).toEqual([["GET", "/api/config", `Bearer ${CANARY}`, `ha-axi/${VERSION}`]]);
  });
});

describe("TYPE-003 runtime validation of /api/config", () => {
  it.each([
    ["a wrong field type", { json: { ...z.object({}).loose().parse(loadFixture("core-config.json")), components: "api" } }, "at components"],
    ["a non-JSON body", { text: "<html>proxy error</html>" }, "did not return JSON"],
  ])("returns INVALID_RESPONSE for %s", async (_case, reply, message) => {
    const ha = await serve({ "GET /api/config": reply });
    const result = await runCli(["status"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: INVALID_RESPONSE");
    expect(result.stdout).toContain(message);
  });

  it("keeps the 16 MiB response bound for typed reads", async () => {
    const ha = await serve({ "GET /api/config": { text: " ".repeat(16 * 1024 * 1024 + 1), contentType: "application/json" } });
    const result = await runCli(["status"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: INVALID_RESPONSE");
    expect(result.stdout).toContain("exceeded the response size bound");
  });
});

describe("AC-002 config check", () => {
  it("reports a valid configuration through a read-only POST even when HA_AXI_READ_ONLY=true", async () => {
    const ha = await serve({ "POST /api/config/core/check_config": { json: loadFixture("check-config-valid.json") } });
    const result = await runCli(["config", "check"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ result: "valid", errors: null, warnings: null });
    expect(sent(ha)).toEqual([["POST", "/api/config/core/check_config", `Bearer ${CANARY}`, `ha-axi/${VERSION}`]]);
  });
});
