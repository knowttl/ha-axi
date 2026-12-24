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
const ENTRY_ID: unknown = expect.any(String);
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
    expect(ha.requests[0]?.headers["accept-encoding"]).toBe("identity");
  });

  it("truncates a body larger than --max-bytes with a notice", async () => {
    const ha = await serve({ "GET /api/calendars": { json: CALENDARS } });
    const result = await runCli(["api", "GET", "calendars", "--max-bytes", "16"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ status: 200, body: JSON.stringify(CALENDARS).slice(0, 16), truncated: true });
    expect(result.stdout).toContain("--max-bytes");
  });

  it("keeps the truncation field when the preview ends in Bearer", async () => {
    const ha = await serve({ "POST /api/template": { text: "Bearerish" } });
    const result = await runCli(["api", "POST", "/api/template", "--max-bytes", "6"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({
      request: "POST /api/template",
      status: 200,
      body: "Bearer",
      truncated: true,
      help: ["The body was cut at 6 bytes (set by --max-bytes)"],
    });
  });

  it("withholds the body when the upstream exceeds the 64 MiB ceiling", async () => {
    const prefix = "upstream-body-marker ";
    const ha = await serve({ "GET /api/states": { text: prefix.padEnd(64 * 1024 * 1024 + 1, "x") } });
    const result = await runCli(["api", "GET", "/api/states", "--max-bytes", "32"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_ERROR");
    expect(result.stdout).toContain("67108864-byte response limit");
    expect(result.stdout).not.toContain(prefix.trim());
  });

  it("passes an encoded history timestamp through as a read", async () => {
    const path = "/api/history/period/2026-11-30%2010:00:00Z";
    const ha = await serve({ [`GET ${path}`]: { json: [] } });
    const result = await runCli(["api", "GET", path, "--query", "filter_entity_id=sensor.temperature"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: `GET ${path}`, status: 200, body: [] });
    expect(ha.requests.map((request) => request.url)).toEqual([`${path}?filter_entity_id=sensor.temperature`]);
  });

  it("sends --query parameters and returns non-2xx vendor statuses as they are", async () => {
    const ha = await serve({});
    const result = await runCli(["api", "GET", "/api/error_log", "--query", "filter= a=b "], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: "GET /api/error_log", status: 404, entryId: ENTRY_ID, body: "404: Not Found" });
    expect(ha.requests.map((request) => request.url)).toEqual(["/api/error_log?filter=+a%3Db+"]);
  });

  it.each([
    [300, "Multiple choices"],
    [304, ""],
    [407, "Proxy authentication required"],
  ])("preserves vendor status %i", async (status, text) => {
    const ha = await serve({ "GET /api/states": { status, text } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ status, body: text });
  });

  it.each([
    ['text/plain; profile="json"', '{"name":"Work"}'],
    ["application/calendar+json; charset=utf-8", { name: "Work" }],
  ])("uses the media type %s to determine the body format", async (contentType, body) => {
    const ha = await serve({ "GET /api/calendars": { text: '{"name":"Work"}', contentType } });
    const result = await runCli(["api", "GET", "/api/calendars"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ body });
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

  it("redacts session, auth header, encryption key and PSK fields but keeps ordinary key and session counts", async () => {
    const body = { session: "0123456789abcdef0123456789abcdef", charger: { session: { energy_kwh: 7.5, started: "2026-01-01T00:00:00Z" }, label: "session 2" }, session_id: "sid-42", auth_header: "Basic aGk6dGhlcmU=", encryption_key: "enc-42", noise_psk: "psk-42", key: "visible-key", sessions: 3 };
    const ha = await serve({ "GET /api/config": { json: body } });
    const result = await runCli(["api", "GET", "/api/config"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ body: { session: "[REDACTED]", charger: { session: { energy_kwh: 7.5, started: "2026-01-01T00:00:00Z" }, label: "session 2" }, session_id: "[REDACTED]", auth_header: "[REDACTED]", encryption_key: "[REDACTED]", noise_psk: "[REDACTED]", key: "visible-key", sessions: 3 } });
  });

  it("masks a token-like session inside JSON text and log lines but keeps an ordinary one", async () => {
    const token = "0123456789abcdef".repeat(8);
    const logs = `Response: {"session":"${token}"}\nNested: "{\\"session\\":\\"${token}\\",\\"ok\\":true}"\nCut: {"session":"${token}\nSlash: {"session":"AbCdEf01+23\\u002f45=67._-"}\nCharger: {"session":"evening","kwh":7}`;
    const ha = await serve({ "GET /api/hassio/core/logs": { text: logs }, "GET /api/config": { json: { note: `{"session":"${token}","ok":true}` } } });
    const text = await runCli(["api", "GET", "/api/hassio/core/logs"], env(ha));
    expect(text.code).toBe(0);
    expect(text.stdout).not.toContain(token);
    expect(text.stdout).not.toContain("AbCdEf01");
    expect(text.stdout).toContain("evening");
    const json = await runCli(["api", "GET", "/api/config"], env(ha));
    expect(decode(json.stdout)).toMatchObject({ body: { note: '{"session":"[REDACTED]","ok":true}' } });
  });

  it.each([
    ["https://example.com:8080/a?email=alice@example.com", "https://example.com:8080/a?email=alice@example.com"],
    ["http://[::1]:8123/api#a@b", "http://[::1]:8123/api#a@b"],
    ["http://user:s3cret@[::1]:8123/api", "http://user:[REDACTED]@[::1]:8123/api"],
    ["http://user:123456?abc@example.com/path", "http://user:[REDACTED]@example.com/path"],
    ["postgres://user:1234#@db/app", "postgres://user:[REDACTED]@db/app"],
    ["postgres://user:pa#ss?word@db/app", "postgres://user:[REDACTED]@db/app"],
    ["postgres://user:p@ssw0rd@db:5432/app", "postgres://user:[REDACTED]@db:5432/app"],
    ["postgres://user:p@ss?w0rd@db:5432/app", "postgres://user:[REDACTED]@db:5432/app"],
    ["postgres://user:p@@ss@db:5432/app", "postgres://user:[REDACTED]@db:5432/app"],
    ["postgres://user:@pass@db:5432/app", "postgres://user:[REDACTED]@db:5432/app"],
  ])("reads the password in %s", async (note, expected) => {
    const ha = await serve({ "GET /api/config": { json: { note } } });
    const result = await runCli(["api", "GET", "/api/config"], env(ha));
    expect(decode(result.stdout)).toMatchObject({ body: { note: expected } });
  });

  it("masks the password in scheme://user:password@host but keeps URLs and addresses without one", async () => {
    const logs = "connecting to mqtt://addon:hunter2pw@core-mosquitto:1883\nredis://:r3dispw@cache/0\nfetched http://homeassistant.local:8123/api/states\nnotify ops@example.com at 12:30";
    const ha = await serve({ "GET /api/hassio/core/logs": { text: logs } });
    const result = await runCli(["api", "GET", "/api/hassio/core/logs"], env(ha));
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("hunter2pw");
    expect(result.stdout).not.toContain("r3dispw");
    expect(result.stdout).toContain("mqtt://addon:[REDACTED]@core-mosquitto:1883");
    expect(result.stdout).toContain("redis://:[REDACTED]@cache/0");
    expect(result.stdout).toContain("http://homeassistant.local:8123/api/states");
    expect(result.stdout).toContain("ops@example.com at 12:30");
  });

  it("preserves JSON escape boundaries next to token and signature values", async () => {
    const ha = await serve({ "GET /api/states": {
      json: { message: 'camera "/api/image?token=opaque-token" signed "/image?sig=opaque-sig"', keep: true },
    } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({
      body: { message: 'camera "/api/image?token=[REDACTED]" signed "/image?sig=[REDACTED]"', keep: true },
    });
  });

  it("redacts decoded JSON strings with escaped whitespace and URL characters", async () => {
    const text = String.raw`{"message":"Bearer\topaque-bearer","authorization message":"ignored","notes":["Bearer opaque\/private-tail","eyJheader.payload.first\u002dlast"],"urls":["/api/image?width=320\u0026token=opaque-token","/image\u003Fsig=opaque\/signature-tail"],"Bearer key\/private-tail":true}`;
    const ha = await serve({ "GET /api/states": { text, contentType: "application/json" } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({
      body: {
        message: "Bearer\t[REDACTED]",
        "authorization message": "[REDACTED]",
        notes: ["Bearer [REDACTED]", "[REDACTED]"],
        urls: ["/api/image?width=320&token=[REDACTED]", "/image?sig=[REDACTED]"],
        "Bearer [REDACTED]": true,
      },
    });
  });

  const tail = "public information that follows the credential and remains available";
  const uncut = (text: string, limit: number): string => {
    const open = text.lastIndexOf("[REDACTED]", limit - 1);
    return open >= 0 && open + "[REDACTED]".length > limit ? text.slice(0, open) : text.slice(0, limit);
  };
  it.each([
    ["a PEM block", { text: `${payload.attributes.pem}\n${tail}` }, 42, `[REDACTED]\n${tail}`],
    ["a registered secret", { text: `${CANARY} ${tail}` }, 8, `[REDACTED] ${tail}`],
    ["a JSON secret field", { json: { access_token: "camera-proxy-token-42", tail } }, 30, JSON.stringify({ access_token: "[REDACTED]", tail })],
    ["an escaped JSON bearer", { text: String.raw`{"message":"Bearer opaque\/private-tail","tail":"${tail}"}`, contentType: "application/json" }, 38,
      JSON.stringify({ message: "Bearer [REDACTED]", tail })],
    ["a signed URL", { text: "https://e.invalid/?X-Amz-Signature=opaque" }, 36, "https://e.invalid/?X-Amz-Signature=[REDACTED]"],
  ])("redacts %s before applying the output limit", async (_case, reply, limit, redacted) => {
    const ha = await serve({ "GET /api/states/camera.porch": reply });
    const result = await runCli(["api", "GET", "/api/states/camera.porch", "--max-bytes", String(limit)], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({
      body: uncut(redacted, limit),
      truncated: true,
    });
  });

  it("returns malformed JSON as redacted text while retaining the vendor status", async () => {
    const text = 'maintenance in progress {"diagnostic":"Bearer opaque/private-value';
    const ha = await serve({ "GET /api/states": { status: 500, text, contentType: "application/json" } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({
      request: "GET /api/states",
      status: 500,
      body: 'maintenance in progress {"diagnostic":"Bearer [REDACTED]',
    });
  });

  it.each([
    [String.raw`{"name":"porch","access_\u0074oken" : "camera-proxy-token-42`, String.raw`{"name":"porch","access_\u0074oken" : "[REDACTED]`],
    [String.raw`diagnostic {\"access_token\":\"camera-proxy-token-42\\\"extra\", \"name\":\"porch`, String.raw`diagnostic {\"access_token\":\"[REDACTED]\", \"name\":\"porch`],
  ])("masks recognizable secret fields in malformed JSON (%s)", async (text, body) => {
    const ha = await serve({ "GET /api/states": { status: 500, text, contentType: "application/json" } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: "GET /api/states", status: 500, body });
  });
});

describe("AC-024 raw api request validation", () => {
  it.each([
    [["GET", "https://evil.example/api/states"], "full URL"],
    [["GET", "//evil.example/api/states"], "full URL"],
    [["GET", "/api/../auth/token"], "dot segment"],
    [["GET", "/api/%2e%2e/auth/token"], "dot segment"],
    [["GET", "/api/%252e%252e/auth/token"], "dot segment"],
    [["GET", "/api/percent%25/%252e%252e"], "dot segment"],
    [["GET", "/api/percent%"], "has invalid percent-encoding"],
    [["GET", "/api/history/period/bad%09stamp"], "encoded unsafe character"],
    [["GET", "/api/states?access_token=x"], "contains ?"],
    [["GET", "/api"], "is not under /api/"],
    [["GET", "/auth/token"], "is not under /api/"],
    [["BAD METHOD", "/api/states"], "Method must be a valid HTTP token"],
    [["connect", "/api/states"], "CONNECT is unavailable"],
    [["GET", "/api/backup/download/abc"], "downloads a backup archive"],
    [["GET", "/api/BACKUP/download/abc?agent_id=hassio.local"], "contains ?"],
    [["GET", "/api/backup/download/abc", "--query", "agent_id=hassio.local"], "downloads a backup archive"],
    [["GET", "/api/hassio/backups/abc/download"], "downloads a backup archive"],
    [["GET", "/api//hassio/backups/abc/download"], "downloads a backup archive"],
    [["GET", "/api/hass%69o/backups/abc/download"], "downloads a backup archive"],
    [["GET", "/api/HASSIO/backups/abc/download/"], "downloads a backup archive"],
    ...[
      ["GET", "/api/hassio/snapshots/0123abcd/download"],
      ["GET", "/api/hassio/core/api/backup/download/0123abcd"],
      ["GET", "/api/hassio/addons/core_ssh/info"],
      ["GET", "/api/hassio/services/mqtt"],
      ["GET", "/api/hassio/discovery/abc"],
      ["POST", "/api/hassio/ingress/session"],
      ["POST", "/api/hassio/auth"],
      ["GET", "/api/hassio/mounts"],
      ["GET", "/api/hassio/supervisor/info"],
      ["GET", "/api/hassio/backups/0123abcd/info/"],
      ["GET", "/api/HASSIO/core/logs"],
      ["POST", "/api/hassio/core/logs"],
      ["GET", "/api/hassio"],
      ["GET", "/api/hassio_ingress/abc/"],
      ["POST", "/api/hassio_ingress/abc/start"],
      ["GET", "/api/backup"],
      ["DELETE", "/api/backup/abc"],
      ["GET", "/api/backup/upload"],
      ["GET", "/api/hacs/repositories"],
      ["GET", "/api/hacs"],
    ].map((args): [string[], string] => [args, "outside the checked list, may create or return a credential"]),
    ...[
      ["GET", "/api/hassio/backups/a%2fb/download"],
      ["GET", "/api/hass%69o_ingress/abc/"],
      ["GET", "/api/hassio/core/%6cogs"],
      ["GET", "/api/hassio/addons/core_ssh/change%6cog"],
      ["POST", "/api/backup/up%6coad"],
      ["GET", "/api/%68assio/backups/0123abcd"],
    ].map((args): [string[], string] => [args, "with percent-encoding"]),
    [["GET", "/api/states", "--header", "Authorization: Bearer other"], "--header Authorization is refused"],
    [["GET", "/api/states", "--header", "proxy-authorization: Basic x"], "--header proxy-authorization is refused"],
    [["GET", "/api/states", "--header", "Cookie: a=b"], "--header Cookie is refused"],
    [["GET", "/api/states", "--header", "Host: evil.example"], "--header Host is refused"],
    [["PATCH", "/api/states/sensor.temperature", "--header", "User-Agent: example"], "--header User-Agent is refused"],
    [["GET", "/api/states", "--header", "Accept-Encoding: gzip"], "--header Accept-Encoding is refused"],
    [["POST", "/api/template", "--header", "Content-Length: 4"], "--header Content-Length is refused"],
    [["POST", "/api/events/ha_axi_probe", "--header", "Transfer-Encoding: chunked"], "--header Transfer-Encoding is refused"],
    [["GET", "/api/states", "--header", "Connection: upgrade"], "--header Connection is refused"],
    [["GET", "/api/states", "--header", "Upgrade: websocket"], "--header Upgrade is refused"],
    [["GET", "/api/states", "--header", "X-Probe: bad\n"], "--header values may only contain printable ASCII and tabs"],
    [["GET", "/api/states", "--query", "access_token=x"], "--query access_token is refused"],
    [["GET", "/api/states", "--query", "sig=x"], "--query sig is refused"],
    [["GET", "/api/states", "--query", "Signature=x"], "--query Signature is refused"],
    [["POST", "/api/template", "--query", "X-Amz-Signature=x"], "--query X-Amz-Signature is refused"],
  ])("refuses %j before resolving credentials", async (args, message) => {
    const ha = await serve({});
    const result = await runCli(["api", ...args], isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin }));
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("code: INVALID_ARGUMENT");
    expect(result.stdout).toContain(message);
    expect(ha.requests).toEqual([]);
  });

  it("omits userinfo from a rejected full URL", async () => {
    const result = await runCli(["api", "GET", "https://operator:private-url-value@example.test/api/states"], isolatedEnv(home));
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("code: INVALID_ARGUMENT");
    expect(result.stdout).not.toContain("private-url-value");
  });

  it("verifies HTTPS certificates regardless of the Node default", async () => {
    const ha = await serve({ "GET /api/states": { json: [] } });
    const args = ["api", "GET", "/api/states"];
    const untrusted = await runCli(args, isolatedEnv(home, {
      HA_AXI_ORIGIN: ha.origin,
      HA_AXI_TOKEN: CANARY,
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    }));
    expect(untrusted.code).toBe(6);
    expect(untrusted.stdout).toContain("code: UPSTREAM_UNREACHABLE");
    expect(ha.requests).toEqual([]);
    const trusted = await runCli(args, env(ha, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
    expect(trusted.code).toBe(0);
    expect(ha.requests).toHaveLength(1);
  });

  it("keeps the bearer out of HTTPS connection diagnostics", async () => {
    const ha = await serve({ "GET /api/states": { json: [] } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha, { NODE_DEBUG: "https" }));
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/HTTPS.*createConnection/);
    expect(result.stderr).not.toContain(CANARY);
    expect(result.stderr).not.toMatch(/authorization|bearer/i);
    expect(ha.requests.map(({ headers }) => headers.authorization)).toEqual([`Bearer ${CANARY}`]);
  });

  it("connects directly even when Node enables a LAN HTTP proxy", async () => {
    const ha = await startFakeHa({ token: CANARY, routes: { "GET /api/states": { json: [] } }, tls: false });
    fake = ha;
    const proxy = await startFakeHa({ token: "proxy-unused", routes: {}, tls: false });
    try {
      const result = await runCli(["api", "GET", "/api/states"], env(ha, {
        HA_AXI_ALLOW_INSECURE_HTTP: "true",
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: proxy.origin,
        http_proxy: proxy.origin,
        NO_PROXY: "",
        no_proxy: "",
      }));
      expect(result.code).toBe(0);
      expect(ha.requests.map(({ method, url }) => [method, url])).toEqual([["GET", "/api/states"]]);
      expect(proxy.requests).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  it("reaches credential resolution for a valid request with the same incomplete profile", async () => {
    const ha = await serve({});
    const result = await runCli(["api", "GET", "/api/states"], isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin }));
    expect(result.stdout).toContain("code: CONFIG_INVALID");
  });

  it.each([300, 302])("refuses a redirect response with HTTP %i without following it", async (status) => {
    const ha = await serve({ "GET /api/states": { status, headers: { location: "https://evil.example/api/states" } } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_ERROR");
    expect(result.stdout).toContain("redirects are never followed");
    expect(ha.requests).toHaveLength(1);
  });

  it("returns a structured error when the upstream attempts to switch protocols", async () => {
    const ha = await serve({ "GET /api/states": { status: 101, headers: { connection: "upgrade", upgrade: "websocket" } } });
    const result = await runCli(["api", "GET", "/api/states"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_ERROR");
    expect(result.stdout).toContain("HTTP 101");
    expect(ha.requests).toHaveLength(1);
  });

  it("maps a slow upstream to UPSTREAM_TIMEOUT", async () => {
    const ha = await serve({ "GET /api/states": { json: [], delayMs: 3000 } });
    const result = await runCli(["api", "GET", "/api/states", "--timeout", "200"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_TIMEOUT");
    expect(decode(result.stdout)).not.toHaveProperty("help");
  });
});

describe("AC-024 raw api write passthrough", () => {
  it.each([["--body-file", Buffer.from([0xff, 0x00])], ["--stdin", Buffer.alloc(0)]])(
    "gates an allowlisted GET with a body from %s as a write",
    async (source, body) => {
      const ha = await serve({ "GET /api/states": { json: [] } });
      const file = join(home, "get-body");
      if (source === "--body-file") writeFileSync(file, body);
      const options = source === "--stdin" ? [source] : [source, file];
      const args = ["api", "GET", "/api/states", ...options];
      const input = source === "--stdin" ? body : undefined;
      const refused = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true" }), input);
      expect(refused.code).toBe(4);
      expect(refused.stdout).toContain("code: WRITE_DISABLED");
      expect(ha.requests).toEqual([]);

      const sent = await runCli(args, env(ha), input);
      expect(sent.code).toBe(0);
      expect(decode(sent.stdout)).toEqual({ request: "GET /api/states", status: 200, entryId: ENTRY_ID, body: [] });
      expect(ha.requests.map((request) => [request.method, request.url, request.body, request.headers["content-length"]])).toEqual([
        ["GET", "/api/states", body, String(body.length)],
      ]);
    },
  );

  it.each([
    ["GET", "/api/hassio/core/logs"],
    ["GET", "/api/hassio/host/logs/boots/-1/follow"],
    ["GET", "/api/hassio/addons/core_ssh/changelog"],
    ["GET", "/api/hassio/store/addons/core_ssh/icon"],
    ["GET", "/api/hassio/backups/0123abcd/info"],
    ["GET", "/api/hassio/backups/0123abcd"],
    ["POST", "/api/hassio/backups/0123abcd/restore/partial"],
    ["POST", "/api/hassio/backups/new/upload"],
    ["POST", "/api/backup/upload"],
    ["POST", "/api/services/hassio/addon_start"],
    ["POST", "/api/services/homeassistant/restart"],
  ])("passes %s %s to Home Assistant as a write and returns its refusal", async (method, path) => {
    const ha = await serve({ [`${method} ${path}`]: { status: 403, json: { message: "Unauthorized" } } });
    const refused = await runCli(["api", method, path], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(refused.code).toBe(4);
    expect(refused.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
    const result = await runCli(["api", method, path], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: `${method} ${path}`, status: 403, entryId: ENTRY_ID, body: { message: "Unauthorized" } });
    expect(ha.requests.map((request) => [request.method, request.url])).toEqual([[method, path]]);
  });

  it.each(["/api/services/hassio", "/api/percent%25"])("passes through the exact route %s", async (path) => {
    const ha = await serve({});
    const result = await runCli(["api", "GET", path], env(ha));
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: `GET ${path}`, status: 404, entryId: ENTRY_ID, body: "404: Not Found" });
    expect(ha.requests.map((request) => request.url)).toEqual([path]);
  });

  it("dispatches HEAD once and classifies it as a write", async () => {
    const ha = await serve({ "HEAD /api/": { status: 204 } });
    const args = ["api", "head", "/api/"];
    const refused = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "1" }));
    expect(refused.code).toBe(4);
    expect(refused.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
    const sent = await runCli(args, env(ha));
    expect(sent.code).toBe(0);
    expect(decode(sent.stdout)).toEqual({ request: "HEAD /api/", status: 204, entryId: ENTRY_ID, body: "" });
    expect(ha.requests.map(({ method, url }) => [method, url])).toEqual([["HEAD", "/api/"]]);
  });

  it.each([["--body-file"], ["--stdin"]])("dispatches a write once with no preview or confirmation (%s)", async (source) => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { json: EVENT_FIRED } });
    const payload = '{"probe":true}';
    const file = join(home, "payload.json");
    writeFileSync(file, payload);
    const args = source === "--stdin" ? ["--stdin"] : ["--body-file", file];
    const result = await runCli(["api", "POST", "/api/events/ha_axi_probe", ...args], env(ha), source === "--stdin" ? payload : undefined);
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toEqual({ request: "POST /api/events/ha_axi_probe", status: 200, entryId: ENTRY_ID, body: EVENT_FIRED });
    expect(ha.requests.map((request) => [request.method, request.url, request.headers["content-type"], request.body])).toEqual([
      ["POST", "/api/events/ha_axi_probe", "application/json", Buffer.from(payload)],
    ]);
  });

  it.each([["POST", "/api/template", "--stdin"], ["PUT", "/api/image/upload", "--body-file"]])(
    "preserves request bytes on %s %s through %s",
    async (method, path, source) => {
      const ha = await serve({ [`${method} ${path}`]: { text: "accepted" } });
      const payload = Buffer.from([0xff, 0x00, 0xfe, 0x41]);
      const file = join(home, "payload.bin");
      if (source === "--body-file") writeFileSync(file, payload);
      const args = source === "--stdin" ? [source] : [source, file];
      const result = await runCli(["api", method, path, "--header", "Content-Type: application/octet-stream", ...args], env(ha),
        source === "--stdin" ? payload : undefined);
      expect(result.code).toBe(0);
      expect(decode(result.stdout)).toMatchObject({ status: 200, body: "accepted" });
      expect(ha.requests.map((request) => request.body)).toEqual([payload]);
      expect(ha.requests[0]?.headers["content-length"]).toBe("4");
    },
  );

  it("returns HTTP 421 for a raw POST after sending it once", async () => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { status: 421, text: "Misdirected Request" } });
    const result = await runCli(["api", "POST", "/api/events/ha_axi_probe", "--stdin"], env(ha), "{}");
    expect(result.code).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ status: 421, body: "Misdirected Request" });
    expect(ha.requests).toHaveLength(1);
  });

  it("reports an unknown outcome for a raw write that times out", async () => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { json: EVENT_FIRED, delayMs: 1000 } });
    const result = await runCli(["api", "POST", "/api/events/ha_axi_probe", "--timeout", "250"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_TIMEOUT");
    expect(result.stdout).toContain("The write outcome is unknown");
    expect(ha.requests).toHaveLength(1);
  });

  it("reports an unknown outcome for a raw write whose connection resets after dispatch", async () => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { reset: true } });
    const result = await runCli(["api", "POST", "/api/events/ha_axi_probe"], env(ha));
    expect(result.code).toBe(6);
    expect(result.stdout).toContain("code: UPSTREAM_UNREACHABLE");
    expect(result.stdout).toContain("The write outcome is unknown");
    expect(ha.requests).toHaveLength(1);
  });

  it.each([
    ["true", ["POST", "/api/events/ha_axi_probe"]],
    ["1", ["DELETE", "/api/config/automation/config/ha_axi_probe"]],
    ["true", ["GET", "/api/error_log"]],
    ["true", ["GET", "/api/services/hassio"]],
    ["true", ["GET", "/api/%63onfig"]],
    ["true", ["POST", "/api/%74emplate"]],
  ])("refuses a raw write with WRITE_DISABLED when HA_AXI_READ_ONLY=%s and sends nothing", async (readOnly, args) => {
    const ha = await serve({ "POST /api/events/ha_axi_probe": { json: EVENT_FIRED } });
    const result = await runCli(["api", ...args], env(ha, { HA_AXI_READ_ONLY: readOnly }));
    expect(result.code).toBe(4);
    expect(result.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
  });
});
