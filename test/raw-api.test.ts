import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runCli } from "./support/run.ts";

const CANARY = 'canary"raw/tok+9';
const VERSION = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;
const CALENDARS = loadFixture("raw-api-calendars.json");
const EVENT_FIRED = { message: "Event ha_axi_probe fired." };
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-raw-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(routes: Readonly<Record<string, Reply>>): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });

describe("AC-023 raw api reads", () => {
  it("returns the vendor status and body for an allowlisted read under HA_AXI_READ_ONLY=true", async () => {
    const ha = await serve({ "GET /api/calendars": { json: CALENDARS } });
    const result = await runCli(["api", "GET", "/api/calendars"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: "GET /api/calendars", status: 200, body: CALENDARS });
    expect(ha.requests.map((request) => [request.method, request.url, request.headers["user-agent"]])).toEqual([
      ["GET", "/api/calendars", `ha-axi/${VERSION}`],
    ]);
  });

  it("truncates a body larger than --max-bytes with a notice", async () => {
    const ha = await serve({ "GET /api/calendars": { json: CALENDARS } });
    const result = await runCli(["api", "GET", "calendars", "--max-bytes", "16"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ status: 200, body: JSON.stringify(CALENDARS).slice(0, 16), truncated: true });
    expect(result.stdout).toContain("--max-bytes");
  });

  it("sends --query parameters and returns non-2xx vendor statuses as they are", async () => {
    const ha = await serve({});
    const result = await runCli(["api", "GET", "/api/error_log", "--query", "since=1h"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: "GET /api/error_log", status: 404, body: "404: Not Found" });
    expect(ha.requests.map((request) => request.url)).toEqual(["/api/error_log?since=1h"]);
  });
});

describe("CRED-007 raw REST output redaction", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyYXcifQ.c2lnbmF0dXJlLXJhdw";
  const pemBody = "MIIBVAIBADANBgkqhkiG9w0BAQEFAASCAT4wggE6AgEAAkEA";
  const leaks = [CANARY, JSON.stringify(CANARY).slice(1, -1), encodeURIComponent(CANARY), "raw/tok+9", jwt, pemBody, "sasSignature42", "accountKey42"];
  const payload = {
    entity_id: "camera.porch",
    attributes: {
      access_token: "camera-proxy-token-42",
      entity_picture: `/api/camera_proxy/camera.porch?token=${encodeURIComponent(CANARY)}`,
      echo: CANARY,
      jwt,
      pem: `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`,
      blob: "https://example.blob.core.windows.net/c?sv=1&sig=sasSignature42",
      connection: "DefaultEndpointsProtocol=https;AccountKey=accountKey42;EndpointSuffix=core.windows.net",
    },
  };

  it.each([
    ["a JSON body, including secret-named keys", { json: payload }, [...leaks, "camera-proxy-token-42"]],
    ["a JSON-escaped text body", { status: 500, text: JSON.stringify(payload) }, leaks],
  ])("strips every secret form from %s", async (_case, reply, forbidden) => {
    const ha = await serve({ "GET /api/states/camera.porch": reply });
    const result = await runCli(["api", "GET", "/api/states/camera.porch"], env(ha));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[REDACTED]");
    for (const leak of forbidden) expect(result.stdout).not.toContain(leak);
  });
});

describe("AC-024 raw api request validation", () => {
  it.each([
    [["GET", "https://evil.example/api/states"], "full URL"],
    [["GET", "//evil.example/api/states"], "full URL"],
    [["GET", "/api/../auth/token"], "dot segment"],
    [["GET", "/api/%2e%2e/auth/token"], "dot segment"],
    [["GET", "/api/%252e%252e/auth/token"], "dot segment"],
    [["GET", "/api/states?access_token=x"], "contains ?"],
    [["GET", "/auth/token"], "is not under /api/"],
    [["GET", "/api/hassio/supervisor/info"], "deferred to v2"],
    [["POST", "/api/hassio_ingress/abc/start"], "deferred to v2"],
    [["GET", "/api/backup"], "deferred to v2"],
    [["DELETE", "/api/backup/abc"], "deferred to v2"],
    [["GET", "/api/hacs/repositories"], "deferred to v2"],
    [["POST", "/api/config/config_entries/flow"], "deferred to v2"],
    [["POST", "/api/config/config_entries/options/flow/abc"], "deferred to v2"],
    [["POST", "/api/config/config_entries/subentries/flow"], "deferred to v2"],
    [["POST", "/api/services/hassio/addon_start"], "deferred to v2"],
    [["GET", "/api/HASSIO/info"], "deferred to v2"],
    [["GET", "/api//hassio/info"], "deferred to v2"],
    [["GET", "/api/hass%69o/info"], "deferred to v2"],
    [["GET", "/api/states", "--header", "Authorization: Bearer other"], "--header Authorization is refused"],
    [["GET", "/api/states", "--header", "proxy-authorization: Basic x"], "--header proxy-authorization is refused"],
    [["GET", "/api/states", "--header", "Cookie: a=b"], "--header Cookie is refused"],
    [["GET", "/api/states", "--header", "Host: evil.example"], "--header Host is refused"],
    [["GET", "/api/states", "--query", "access_token=x"], "--query access_token is refused"],
  ])("refuses %j before resolving credentials", async (args, message) => {
    const ha = await serve({});
    const result = await runCli(["api", ...args], isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin }));
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("code: INVALID_ARGUMENT");
    expect(result.stdout).toContain(message);
    expect(ha.requests).toEqual([]);
  });

  it("reaches credential resolution for a valid request with the same incomplete profile", async () => {
    const ha = await serve({});
    const result = await runCli(["api", "GET", "/api/states"], isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin }));
    expect(result.stdout).toContain("code: CONFIG_INVALID");
  });

  it("refuses a redirect response without following it", async () => {
    const ha = await serve({ "GET /api/states": { status: 302, headers: { location: "https://evil.example/api/states" } } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_ERROR");
    expect(result.stdout).toContain("redirects are never followed");
    expect(ha.requests).toHaveLength(1);
  });

  it("maps a slow upstream to UPSTREAM_TIMEOUT", async () => {
    const ha = await serve({ "GET /api/states": { json: [], delayMs: 3000 } });
    const result = await runCli(["api", "GET", "/api/states", "--timeout", "200"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_TIMEOUT");
  });
});

describe("AC-024 raw api write passthrough", () => {
  it.each([["--body-file"], ["--stdin"]])("dispatches a write once with no preview or confirmation (%s)", async (source) => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { json: EVENT_FIRED } });
    const payload = '{"probe":true}';
    const file = join(home, "payload.json");
    writeFileSync(file, payload);
    const args = source === "--stdin" ? ["--stdin"] : ["--body-file", file];
    const result = await runCli(["api", "POST", "/api/events/ha_axi_probe", ...args], env(ha), source === "--stdin" ? payload : undefined);
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: "POST /api/events/ha_axi_probe", status: 200, body: EVENT_FIRED });
    expect(ha.requests.map((request) => [request.method, request.url, request.headers["content-type"], request.body])).toEqual([
      ["POST", "/api/events/ha_axi_probe", "application/json", payload],
    ]);
  });

  it.each([
    ["true", ["POST", "/api/events/ha_axi_probe"]],
    ["1", ["DELETE", "/api/config/automation/config/ha_axi_probe"]],
    ["true", ["GET", "/api/error_log"]],
  ])("refuses a raw write with WRITE_DISABLED when HA_AXI_READ_ONLY=%s and sends nothing", async (readOnly, args) => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { json: EVENT_FIRED } });
    const result = await runCli(["api", ...args], env(ha, { HA_AXI_READ_ONLY: readOnly }));
    expect(result.code).toBe(4);
    expect(result.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
  });
});
