import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli } from "./support/run.ts";

const CANARY = 'canary"ws/tok+7';
const VERSION = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;
const frame = z.record(z.string(), z.unknown());
const [EVENT, RESULT] = z.tuple([frame, frame]).parse(loadFixture("synthetic-ws-interleaved-event.json"));
const CALL_SERVICE = frame.parse(loadFixture("call-service-result.json"));
const UNKNOWN_COMMAND = frame.parse(loadFixture("ws-unknown-command.json"));
const AUTH_HELP = "Create a new long-lived access token";
const UNKNOWN_OUTCOME = "The write outcome is unknown";
const ENTRY_ID: unknown = expect.any(String);
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-ws-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(
  ws: Readonly<Record<string, WsReply>>,
  options: { tls?: boolean; cloudflareBlocksAll?: boolean; refuseWebSocketHandshake?: "unauthorized" | "stalled" } = {},
): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes: {}, ws, ...options });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });

const result = (value: unknown): WsReply => ({ frames: (id) => [{ id, type: "result", success: true, result: value }] });
const commands = (ha: FakeHa): unknown[] => ha.messages.slice(1);

describe("AC-025 raw ws reads", () => {
  it.each([
    "get_config", "get_states", "get_services", "system_log/list", "repairs/list_issues", "config_entries/get",
    "trace/list", "trace/get", "automation/config", "lovelace/dashboards/list", "lovelace/config", "lovelace/resources",
    "config/entity_registry/list", "config/device_registry/list", "config/area_registry/list", "config/floor_registry/list",
    "config/label_registry/list", "input_boolean/list", "input_number/list", "input_text/list", "input_select/list",
    "input_datetime/list", "input_button/list", "counter/list", "timer/list", "schedule/list", "search/related",
  ])("dispatches allowlisted %s once in read-only mode", async (type) => {
    const ha = await serve({ [type]: result([]) });
    const run = await runCli(["ws", type], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ command: type, success: true, result: [] });
    expect(commands(ha)).toEqual([{ id: 1, type }]);
  });

  it("demultiplexes the result by id and type, ignoring interleaved frames, under HA_AXI_READ_ONLY=true", async () => {
    const ha = await serve({
      get_config: { frames: (id) => [EVENT, { id, type: "pong" }, [
        { id: id + 1, type: "result", success: true, result: { version: "stray" } },
        { id: id + 2, type: "result", success: true },
        { ...RESULT, id },
      ]] },
    });
    const run = await runCli(["ws", "get_config"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ command: "get_config", success: true, result: RESULT["result"] });
    expect(ha.requests.map(({ method, url, headers }) => [method, url, headers["user-agent"]])).toEqual([
      ["GET", "/api/websocket", `ha-axi/${VERSION}`],
    ]);
    expect(ha.messages).toEqual([{ type: "auth", access_token: CANARY }, { id: 1, type: "get_config" }]);
    expect(run.stdout).not.toContain(CANARY);
  });

  it.each(["ha_axi/missing", "get states"])("returns a vendor unknown_command error for %s with exit 0 and a hint", async (type) => {
    const ha = await serve({});
    const run = await runCli(["ws", type], env(ha));
    expect(run.code).toBe(0);
    expect(commands(ha)).toEqual([{ id: 1, type }]);
    expect(decode(run.stdout)).toEqual({
      command: type,
      success: false,
      entryId: ENTRY_ID,
      error: UNKNOWN_COMMAND["error"],
      help: ["Home Assistant does not recognise this command type; check the spelling and that its integration is loaded"],
    });
  });

  it("preserves and redacts vendor error metadata", async () => {
    const ha = await serve({
      get_states: { frames: (id) => [{
        id, type: "result", success: false,
        error: { code: "failed", message: "Request failed", ["__proto__"]: { detail: "vendor detail", token: CANARY } },
      }] },
    });
    const run = await runCli(["ws", "get_states"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      command: "get_states",
      success: false,
      error: { code: "failed", message: "Request failed", ["__proto__"]: { detail: "vendor detail", token: "[REDACTED]" } },
    });
  });

  it("maps auth_invalid to AUTH_FAILED and sends no command", async () => {
    const ha = await serve({ get_config: result(null) });
    const run = await runCli(["ws", "get_config"], env(ha, { HA_AXI_TOKEN: "rejected-ws-token" }));
    expect(run.code).toBe(3);
    expect(run.stdout).toContain("code: AUTH_FAILED");
    expect(run.stdout).toContain("auth_invalid");
    expect(run.stdout).toContain(AUTH_HELP);
    expect(ha.messages).toEqual([{ type: "auth", access_token: "rejected-ws-token" }]);
  });
});

describe("AC-025 raw ws write passthrough", () => {
  const service = { domain: "light", service: "turn_on", target: { entity_id: "light.porch" } };

  it.each([
    ["supervisor/subscribe", {}],
    ["hassio/update/config/info", {}],
    ["backup/info", {}],
    ["backup/details", { backup_id: "0123abcd" }],
    ["hacs/repositories/list", {}],
    ["hacs/info", {}],
    ["call_service", { domain: "hassio", service: "addon_start" }],
    ["call_service", { domain: "homeassistant", service: "restart" }],
  ])("sends %s %j as a write and returns Home Assistant's refusal", async (type, payload) => {
    const ha = await serve({ [type]: { frames: (id) => [{ id, type: "result", success: false, error: { code: "unauthorized", message: "Unauthorized" } }] } });
    const refused = await runCli(["ws", type, "--stdin"], env(ha, { HA_AXI_READ_ONLY: "true" }), JSON.stringify(payload));
    expect(refused.code).toBe(4);
    expect(refused.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.messages).toEqual([]);
    const run = await runCli(["ws", type, "--stdin"], env(ha), JSON.stringify(payload));
    expect(run.code).toBe(0);
    const refusal = type === "call_service" ? "after it may have run earlier steps" : "so nothing changed";
    expect(decode(run.stdout)).toEqual({
      command: type, success: false, entryId: ENTRY_ID, error: { code: "unauthorized", message: "Unauthorized" }, help: [expect.stringContaining(refusal)],
    });
    expect(commands(ha)).toEqual([{ ...payload, id: 1, type }]);
  });

  it.each(["--stdin", "--payload-file"])("sends a write once with no preview or confirmation (%s)", async (source) => {
    const ha = await serve({ call_service: { frames: (id) => [{ ...CALL_SERVICE, id }] } });
    const file = join(home, "payload.json");
    writeFileSync(file, JSON.stringify(service));
    const args = source === "--stdin" ? [source] : [source, file];
    const run = await runCli(["ws", "call_service", ...args], env(ha), source === "--stdin" ? JSON.stringify(service) : undefined);
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ command: "call_service", success: true, entryId: ENTRY_ID, result: CALL_SERVICE["result"] });
    expect(commands(ha)).toEqual([{ ...service, id: 1, type: "call_service" }]);
  });

  it("sends a top-level __proto__ payload member unchanged", async () => {
    const ha = await serve({ fire_event: result(null) });
    const payload = '{"event_type":"ha_axi_probe","__proto__":{"kept":true}}';
    const run = await runCli(["ws", "fire_event", "--stdin"], env(ha), payload);
    expect(run.code).toBe(0);
    expect(commands(ha)).toEqual([JSON.parse(`{"event_type":"ha_axi_probe","__proto__":{"kept":true},"id":1,"type":"fire_event"}`)]);
  });

  it.each([
    ["true", "call_service"],
    ["1", "config/label_registry/create"],
    ["true", "GET_STATES"],
    ["true", "subscribe_events"],
  ])("refuses a raw write with WRITE_DISABLED when HA_AXI_READ_ONLY=%s (%s) and connects to nothing", async (readOnly, type) => {
    const ha = await serve({});
    const run = await runCli(["ws", type], env(ha, { HA_AXI_READ_ONLY: readOnly }));
    expect(run.code).toBe(4);
    expect(run.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
  });

  it.each([
    ["the connection drops", { drop: true }, [], "code: UPSTREAM_UNREACHABLE"],
    ["the peer stays silent", {}, ["--timeout", "300"], "code: UPSTREAM_TIMEOUT"],
  ])("reports an unknown outcome when %s after dispatch", async (_case, reply, flags, code) => {
    const ha = await serve({ "config/label_registry/create": reply });
    const run = await runCli(["ws", "config/label_registry/create", ...flags], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain(code);
    expect(run.stdout).toContain(UNKNOWN_OUTCOME);
    expect(commands(ha)).toEqual([{ id: 1, type: "config/label_registry/create" }]);
  });
});

describe("AC-025 raw ws request validation", () => {
  it.each([
    ["get_states", { id: 7 }, "Payload field id is reserved"],
    ["get_states", { type: "call_service" }, "Payload field type is reserved"],
    ["supervisor/api", { endpoint: "/addons/core_mosquitto/info", method: "get" }, "can create or return a credential"],
    ["SUPERVISOR/API", {}, "can create or return a credential"],
    ["auth/current_user", {}, "can create or return a credential"],
    ["auth/long_lived_access_token", {}, "can create or return a credential"],
    ["config/auth/list", {}, "can create or return a credential"],
    ["config/auth_provider/homeassistant/create", {}, "can create or return a credential"],
    ["backup/config/info", {}, "can create or return a credential"],
    ["backup/config/update", {}, "can create or return a credential"],
    ["supervisor/api/addons", {}, "can create or return a credential"],
    ["supervisor/ingress/session", {}, "outside the checked supervisor command list"],
    ["supervisor/ingress/validate_session", {}, "outside the checked supervisor command list"],
    ["supervisor/ingress/info", {}, "outside the checked supervisor command list"],
    ["supervisor", {}, "outside the checked supervisor command list"],
    ["hassio/addon/info", {}, "outside the checked hassio command list"],
    ["backup/unknown", {}, "outside the checked backup command list"],
    ["hacs/subscribe", { signal: "hacs_dispatch" }, "outside the checked hacs command list"],
    ["hacs/config", {}, "outside the checked hacs command list"],
    ["Backup/Info", {}, "has capitals, whitespace or a backslash"],
    ["HACS/info", {}, "has capitals, whitespace or a backslash"],
    [" backup/info", {}, "has capitals, whitespace or a backslash"],
    ["backup/ info", {}, "has capitals, whitespace or a backslash"],
    ["backup\\info", {}, "has capitals, whitespace or a backslash"],
    ["supervisor\\subscribe", {}, "has capitals, whitespace or a backslash"],
    ["supervisor\\api", {}, "can create or return a credential"],
    ["backup/ config/info", {}, "can create or return a credential"],
    ["", {}, "Command type must not be empty"],
  ])("refuses %s %j before resolving credentials", async (type, payload, message) => {
    const ha = await serve({});
    const run = await runCli(["ws", type, "--stdin"], isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin }), JSON.stringify(payload));
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("code: INVALID_ARGUMENT");
    expect(run.stdout).toContain(message);
    expect(ha.requests).toEqual([]);
  });

  const invalidUtf8 = Buffer.concat([Buffer.from('{"message":"'), Buffer.from([0xe9]), Buffer.from('"}')]);

  it.each([
    ["--stdin", "{", "is not valid JSON"],
    ["--stdin", "[]", "must contain a JSON object"],
    ["--stdin", invalidUtf8, "is not valid UTF-8"],
    ["--payload-file", invalidUtf8, "is not valid UTF-8"],
  ])("refuses an invalid %s payload (%s)", async (flag, input, message) => {
    const file = join(home, "payload.json");
    if (flag === "--payload-file") writeFileSync(file, input);
    const args = flag === "--payload-file" ? [flag, file] : [flag];
    const run = await runCli(["ws", "get_states", ...args], isolatedEnv(home), flag === "--stdin" ? input : undefined);
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("code: INVALID_ARGUMENT");
    expect(run.stdout).toContain(`${flag} ${message}`);
  });
});

describe("CRED-007 raw WS output redaction", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ3cyJ9.c2lnbmF0dXJlLXdz";
  const deepSecrets = ["deepSignature42", "deepKey42", "deepNamed42", "deepDecimal42", "deepHex42"];
  let depthLimit = "https://bucket.example.org/o?%73%69%67=deepSignature42&%6b%65%79=deepKey42&amp;sig=deepNamed42&#038;key=deepDecimal42&#x026;sig=deepHex42&v=1";
  for (let layer = 0; layer < 8; layer++) depthLimit = `https://login.example.org/cb?next=${encodeURIComponent(depthLimit)}`;
  const leaks = [CANARY, JSON.stringify(CANARY).slice(1, -1), encodeURIComponent(CANARY), "ws/tok+7", jwt, "proxy-token-42", "sasSignature42", "accountKey42",
    "amzSignature42", "amzSession42", "googSignature42", "htmlSignature42", "numericSignature42", "encodedSignature42",
    "bracketToken42", "streamToken42", "fragmentSignature42", "encodedHash42", "percentNestedSignature42", "doubleNestedCredential42",
    ...deepSecrets];
  const state = {
    entity_id: "camera.porch",
    attributes: {
      access_token: "proxy-token-42",
      entity_picture: `/api/camera_proxy/camera.porch?token=${encodeURIComponent(CANARY)}`,
      echo: `${CANARY} ${jwt}`,
      blob: "https://example.blob.core.windows.net/c?sv=1&sig=sasSignature42",
      connection: "DefaultEndpointsProtocol=https;AccountKey=accountKey42",
      s3: "https://bucket.s3.amazonaws.com/o?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Security-Token=amzSession42&X-Amz-Signature=amzSignature42",
      gcs: "https://storage.googleapis.com/b/o?X-Goog-Expires=60&X-Goog-Signature=googSignature42",
      html: '<a href="https://example.org/?v=1&amp;X-Amz-Signature=htmlSignature42&#38;X%2DAmz%2DSignature=numericSignature42&amp;v=2">link</a>',
      nested: "https://example.org/?link=https://example.org/?%73%69%67=encodedSignature42",
      bracketed: "https://example.org/?access_token[]=bracketToken42",
      stream: "https://example.org/?access_token:stream=streamToken42",
      fragment: "https://example.org/?X-Amz-Signature=fragmentSignature42%23encodedHash42#page=3",
      percentNested: `https://login.example.org/cb?next=${encodeURIComponent("https://bucket.example.org/o?X-Amz-Signature=percentNestedSignature42&v=1")}`,
      doubleNested: `https://a.example.org/?u=${encodeURIComponent(`https://b.example.org/?next=${encodeURIComponent("https://c.example.org/?X-Amz-Credential=doubleNestedCredential42")}`)}`,
      depthLimit,
    },
  };

  it.each([
    ["a result", result([state])],
    ["a vendor error", { frames: (id: number) => [{ id, type: "result", success: false, error: { code: "home_assistant_error", message: JSON.stringify(state) } }] }],
  ])("strips every secret form from %s", async (_case, reply) => {
    const ha = await serve({ get_states: reply });
    const run = await runCli(["ws", "get_states"], env(ha));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("[REDACTED]");
    expect(run.stdout).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(run.stdout).toContain("X%2DAmz%2DSignature=[REDACTED]&amp;v=2");
    expect(run.stdout).toContain("access_token[]=[REDACTED]");
    expect(run.stdout).toContain("access_token:stream=[REDACTED]");
    expect(run.stdout).toContain("X-Amz-Signature=[REDACTED]#page=3");
    expect(run.stdout).toContain("X-Amz-Signature%3D[REDACTED]%26v%3D1");
    expect(run.stdout).toContain("X-Amz-Credential%253D[REDACTED]");
    expect(run.stdout).toContain(deepSecrets.reduce((url, secret) => url.replace(secret, "[REDACTED]"), depthLimit));
    for (const leak of leaks) expect(run.stdout).not.toContain(leak);
  });

  it("masks escaped signed URL values in a serialized vendor error", async () => {
    const message = String.raw`{"leading":"https://example.org/?sig=\u0061bc123\u0026view=full","middle":"https://example.org/?sig=abc\u0031def\u0022visible","nested":"https://example.org/?sig=abc\\u0031def\/tail\u0020visible","name":"https://example.org/?\u0073ig=opaqueName1","assign":"https://example.org/?X-Amz-Signature\u003dopaqueAssign2","fragment":"https://example.org/?X-Amz-Signature=opaqueFragment3\u0023page=3","html":"\u003ca href=\"https://example.org/?v=1\u0026amp;sig=opaqueHtml4\"\u003e","entity":"https://example.org/?sig=abc&#43;opaqueEntity5&#38;v=2","autolink":"<https://example.org/file?X-Amz-Signature=opaqueLink6>."}`;
    const ha = await serve({
      get_states: { frames: (id) => [{ id, type: "result", success: false, error: { code: "home_assistant_error", message } }] },
    });
    const run = await runCli(["ws", "get_states"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      command: "get_states",
      success: false,
      error: {
        code: "home_assistant_error",
        message: String.raw`{"leading":"https://example.org/?sig=[REDACTED]\u0026view=full","middle":"https://example.org/?sig=[REDACTED]\u0022visible","nested":"https://example.org/?sig=[REDACTED]\u0020visible","name":"https://example.org/?\u0073ig=[REDACTED]","assign":"https://example.org/?X-Amz-Signature\u003d[REDACTED]","fragment":"https://example.org/?X-Amz-Signature=[REDACTED]\u0023page=3","html":"\u003ca href=\"https://example.org/?v=1\u0026amp;sig=[REDACTED]\"\u003e","entity":"https://example.org/?sig=[REDACTED]&#38;v=2","autolink":"<https://example.org/file?X-Amz-Signature=[REDACTED]>."}`,
      },
    });
  });
});

describe("raw ws transport", () => {
  it("accepts the correlated pong for ping", async () => {
    const ha = await serve({ ping: { frames: (id) => [{ id, type: "pong" }] } });
    const run = await runCli(["ws", "ping", "--timeout", "1000"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ command: "ping", success: true, entryId: ENTRY_ID, result: null });
    expect(commands(ha)).toEqual([{ id: 1, type: "ping" }]);
  });

  it("does not complete ping on a pong for another id", async () => {
    const ha = await serve({ ping: { frames: (id) => [{ id: id + 1, type: "pong" }] } });
    const run = await runCli(["ws", "ping", "--timeout", "500"], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("code: UPSTREAM_TIMEOUT");
  });

  it("refuses an incoming message over the 16 MiB bound", async () => {
    const ha = await serve({ get_states: result("x".repeat(16 * 1024 * 1024)) });
    const run = await runCli(["ws", "get_states"], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("code: UPSTREAM_ERROR");
    expect(run.stdout).toContain("16777216-byte message limit");
  });

  it.each([
    ["a non-JSON message", { raw: "not json" }, "is not JSON"],
    ["a binary message", { raw: "not json", binary: true }, "binary WebSocket message"],
    ["an invalid UTF-8 text message", { raw: Buffer.from([0xff]) }, "invalid UTF-8"],
    ["a message without a type", { frames: () => [{}] }, "no type"],
    ["a malformed result frame", { frames: (id: number) => [{ id, type: "result", success: "yes" }] }, "unexpected shape"],
    ["a success without a result", { frames: (id: number) => [{ id, type: "result", success: true }] }, "unexpected shape"],
    ["a result without an integer id", { frames: (id: number) => [{ id: String(id), type: "result", success: true, result: null }] }, "without an integer id"],
  ])("returns INVALID_RESPONSE and an unknown write outcome for %s", async (_case, reply, message) => {
    const ha = await serve({ "config/label_registry/create": reply });
    const run = await runCli(["ws", "config/label_registry/create", "--timeout", "1000"], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("code: INVALID_RESPONSE");
    expect(run.stdout).toContain(message);
    expect(run.stdout).toContain(UNKNOWN_OUTCOME);
    expect(commands(ha)).toEqual([{ id: 1, type: "config/label_registry/create" }]);
  });

  it("maps a Cloudflare handshake refusal to FORBIDDEN with the User-Agent hint", async () => {
    const ha = await serve({}, { cloudflareBlocksAll: true });
    const run = await runCli(["ws", "get_config"], env(ha));
    expect(run.code).toBe(3);
    expect(run.stdout).toContain("code: FORBIDDEN");
    expect(run.stdout).toContain("Error 1010");
    expect(ha.messages).toEqual([]);
  });

  it.each<["unauthorized" | "stalled", string, string]>([
    ["unauthorized", "HTTP 401", "AUTH_FAILED"],
    ["stalled", "HTTP 403", "FORBIDDEN"],
  ])("reports a %s handshake refusal with upgrade guidance", async (refusal, status, code) => {
    const ha = await serve({}, { refuseWebSocketHandshake: refusal });
    const run = await runCli(["ws", "get_config", "--timeout", "400"], env(ha));
    expect(run.code).toBe(3);
    expect(run.stdout).toContain(`code: ${code}`);
    expect(run.stdout).toContain(status);
    expect(run.stdout).toContain("Allow WebSocket upgrades on /api/websocket");
    expect(run.stdout).not.toContain(AUTH_HELP);
    expect(ha.messages).toEqual([]);
  });

  it("verifies the TLS certificate regardless of the Node default", async () => {
    const ha = await serve({ get_config: result(null) });
    const run = await runCli(["ws", "get_config"], env(ha, { NODE_EXTRA_CA_CERTS: "", NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("code: UPSTREAM_UNREACHABLE");
    expect(run.stdout).toContain("NODE_EXTRA_CA_CERTS");
    expect(ha.requests).toEqual([]);
  });

  it("connects directly even when Node enables a LAN HTTP proxy", async () => {
    const ha = await serve({ get_config: result(null) }, { tls: false });
    const proxy = await startFakeHa({ token: "proxy-unused", routes: {}, tls: false });
    try {
      const run = await runCli(["ws", "get_config"], env(ha, {
        HA_AXI_ALLOW_INSECURE_HTTP: "true",
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: proxy.origin,
        http_proxy: proxy.origin,
        NO_PROXY: "",
        no_proxy: "",
      }));
      expect(run.code).toBe(0);
      expect(ha.requests.map(({ url }) => url)).toEqual(["/api/websocket"]);
      expect(proxy.requests).toEqual([]);
    } finally {
      await proxy.close();
    }
  });
});
