import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Redactor, redactPayload } from "../src/core/credentials/redact.ts";
import { DIRECT_WS_READS, isWsRead, WS_READS } from "../src/core/transport/ws.ts";
import { classifyRest, classifyWs } from "../src/features/raw/classify.ts";
import { Redactor as EarlierRedactor, redactPayload as earlierPayload } from "./support/released/redact-alpha.7.ts";
import { Redactor as LooserRedactor, redactPayload as looserPayload } from "./support/released/redact-alpha.8.ts";
import type { FakeHa, Reply, WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli as spawnCli, writeLog } from "./support/run.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();
const OWN = "parity-own-token-5521";
const ENTITY = "sensor.probe";
const STATE = { entity_id: ENTITY, state: "on", attributes: {}, last_changed: "2026-11-30T20:00:00+00:00" };
const ROUTE_REFUSAL = "Path is in a family deferred to v2 (Supervisor, backups, HACS or integration config flows) and is refused for every method";
const GRANTS = ["states.set", "actions.call", "events.fire"];
const output = z.record(z.string(), z.unknown());
const failure = (stdout: string) => z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).default([]) }).parse(decode(stdout));

let home = "";
let ha: FakeHa | undefined;

async function serve(routes: Readonly<Record<string, Reply>> = {}, ws: Readonly<Record<string, WsReply>> = {}): Promise<void> {
  ha = await startFakeHa({ token: OWN, ws, routes: { [`GET /api/states/${ENTITY}`]: { json: STATE }, [`POST /api/states/${ENTITY}`]: { json: STATE }, ...routes } });
}

function profile(fields: Readonly<Record<string, unknown>> = {}): void {
  const dir = join(home, ".config", "ha-axi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const writes = { allowWrites: true, operations: GRANTS };
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "home", profiles: { home: { origin: ha?.origin, writes, ...fields } } }), { mode: 0o600 });
}

const direct = (extra: Readonly<Record<string, string>> = {}) => isolatedEnv(home, { HA_AXI_TOKEN: OWN, NODE_EXTRA_CA_CERTS: ha?.caFile ?? "", ...extra });
const hosted = (extra: Readonly<Record<string, string>> = {}) => direct({ HA_AXI_HOSTED: "1", ...extra });
const sent = (): number => (ha?.requests.length ?? 0) + (ha?.messages.length ?? 0);
const outcomes = (): unknown[] => readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line !== "")
  .map((line) => output.parse(JSON.parse(line))).filter((line) => line["kind"] === "outcome").map((line) => line["outcome"]);
const result = (success: boolean, value: unknown): WsReply => ({ frames: (id) => [{ id, type: "result", success, ...(success ? { result: value } : { error: value }) }] });

async function executed(args: readonly string[], env: NodeJS.ProcessEnv, input?: string, second = input) {
  const preview = await runCli(args, env, input);
  const { confirm } = z.object({ confirm: z.string() }).parse(decode(preview.stdout));
  return await runCli([...args, "--execute", "--confirm", confirm], env, second);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-parity-"));
});

afterEach(async () => {
  await ha?.close();
  ha = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("a hosted run refuses what alpha.7 refused", () => {
  it.each([
    ["GET", "/api/hassio/core/logs"], ["GET", "/api/hassio/backups/0123abcd/info"], ["GET", "/api/hassio/addons/probe/changelog"], ["POST", "/api/hassio/backups/new/upload"],
    ["POST", "/api/backup/upload"], ["GET", "/API/hassio/host/logs"], ["GET", "/api//hassio/host/logs"], ["GET", "/api/hacs"], ["GET", "/api/%68assio/host/logs"], ["GET", "/api/hassio_ingress/x"],
    ["POST", "/api/config/config_entries/flow"], ["GET", "/api/config/config_entries/flow_handlers"], ["GET", "/api/config/config_entries/options/flow/x"],
    ["DELETE", "/api/config/config_entries/subentries/flow/x"], ["POST", "/api/services/hassio/addon_restart"], ["POST", "/api/services/Hassio/host_reboot"],
  ])("the route %s %s, whatever showSecrets says", async (method, path) => {
    await serve();
    for (const fields of [{}, { showSecrets: true }]) {
      profile(fields);
      const run = await runCli(["api", method, path], hosted());
      const { error } = failure(run.stdout);
      expect(error, run.stdout).toMatchObject({ code: "INVALID_ARGUMENT" });
      if (!path.startsWith("/API")) expect(error.message).toBe(ROUTE_REFUSAL);
    }
    expect(sent()).toBe(0);
  });

  it.each([
    ["GET", "/api/hassio/core/logs"], ["POST", "/api/config/config_entries/flow"], ["POST", "/api/services/hassio/addon_restart"],
  ])("a direct run still sends %s %s", async (method, path) => {
    await serve({ [`${method} ${path}`]: { json: {} } });
    profile();
    expect((await runCli(["api", method, path], direct())).code).toBe(0);
    expect(sent()).toBe(1);
  });

  it.each([
    ["backup/info", {}], ["Backup/Info", {}], ["hacs/repositories/list", {}], ["hassio/update/addon", {}], ["supervisor/event", {}], ["config_entries/flow/progress", {}],
    ["config_entries/flow", {}], ["config/auth/list", {}], ["auth/sign_path", {}], ["call_service", { domain: "hassio", service: "host_reboot" }], ["CALL_SERVICE", { domain: "HASSIO", service: "x" }],
  ])("the command %s, whatever showSecrets says", async (type, payload) => {
    await serve();
    for (const fields of [{}, { showSecrets: true }]) {
      profile(fields);
      const { error } = failure((await runCli(["ws", type, "--stdin"], hosted(), JSON.stringify(payload))).stdout);
      expect(error.code).toBe("INVALID_ARGUMENT");
      expect(error.message).toContain("is in a family deferred to v2");
    }
    expect(sent()).toBe(0);
  });

  it("checks the last of two equal JSON keys, which is the one that is sent", async () => {
    await serve({}, { call_service: result(true, {}) });
    profile();
    expect((await runCli(["ws", "call_service", "--stdin"], hosted(), '{"domain":"light","domain":"hassio"}')).code).toBe(2);
    expect(sent()).toBe(0);
    expect((await runCli(["ws", "call_service", "--stdin"], hosted(), '{"domain":"hassio","domain":"light"}')).code).toBe(0);
    expect(ha?.messages.at(-1)).toMatchObject({ type: "call_service", domain: "light" });
  });

  it.each([["unset", {}, false], ["false", { showSecrets: false }, false], ["true", { showSecrets: true }, true]])("backup/config/info with showSecrets %s", async (_label, fields, opened) => {
    await serve({}, { "backup/config/info": result(true, { config: {} }) });
    profile(fields);
    const run = await runCli(["ws", "backup/config/info"], hosted({ HA_AXI_READ_ONLY: "true" }));
    expect(run.code, run.stdout).toBe(opened ? 0 : 2);
    expect(sent() > 0).toBe(opened);
  });

  it.each([
    [["ws", "config_entries/get_single"]], [["ws", "config_entries/subentries/list"]], [["api", "GET", "/api/config/config_entries/entry"]],
  ])("%j is a write there and a read in a direct run", async (args) => {
    await serve({ "GET /api/config/config_entries/entry": { json: [] } }, { "config_entries/get_single": result(true, {}), "config_entries/subentries/list": result(true, []) });
    profile();
    expect(failure((await runCli(args, hosted({ HA_AXI_READ_ONLY: "true" }))).stdout).error.code).toBe("WRITE_DISABLED");
    expect(sent()).toBe(0);
    expect((await runCli(args, direct({ HA_AXI_READ_ONLY: "true" }))).code).toBe(0);
  });

  it.each([
    ["actions", "call", "hassio.host_reboot"], ["actions", "call", "Hassio.Addon_Stop"], ["actions", "call", "homeassistant.restart"], ["actions", "call", "HOMEASSISTANT.STOP"],
    ["events", "fire", "*"], ["events", "fire", "call_service"], ["events", "fire", "state_changed"], ["events", "fire", "homeassistant_stop"], ["events", "fire", "device_registry_updated"],
  ])("%s %s %s before any request, and a direct run previews it", async (...args) => {
    await serve();
    profile({ showSecrets: true });
    expect(failure((await runCli(args, hosted())).stdout).error.code).toBe("WRITE_DISABLED");
    expect(sent()).toBe(0);
    expect(output.parse(decode((await runCli(args, direct())).stdout))["outcome"]).toBe("preview");
  });

  it("a profile whose writes setting has no list of operations, also for a read", async () => {
    await serve();
    profile({ writes: { allowWrites: true } });
    const { error } = failure((await runCli(["states", "get", ENTITY], hosted())).stdout);
    expect(error.code).toBe("CONFIG_INVALID");
    expect(error.message).toContain("profiles.home.writes.operations: Invalid input: expected array, received undefined");
    expect(sent()).toBe(0);
    expect((await runCli(["states", "get", ENTITY], direct())).code).toBe(0);
  });

  it("a confirmation for other body bytes, such as the same fields in another order", async () => {
    await serve({ "POST /api/events/probe": { json: { message: "ok" } } });
    profile();
    const args = ["events", "fire", "probe", "--stdin"];
    expect(failure((await executed(args, hosted(), '{"a":1,"b":2}', '{"b":2,"a":1}')).stdout).error.code).toBe("CONFIRMATION_MISMATCH");
    expect((await executed(args, hosted(), '{"a":1,"b":2}')).code).toBe(0);
    expect((await executed(args, direct(), '{"a":1,"b":2}', '{"b":2,"a":1}')).code).toBe(0);
  });

  it("every command when HA_AXI_HOSTED has an unknown value", async () => {
    await serve();
    profile();
    expect(failure((await runCli(["actions", "call", "homeassistant.restart"], hosted({ HA_AXI_HOSTED: "yes" }))).stdout).error.code).toBe("CONFIG_INVALID");
  });
});

it("hosted help describes the commands of alpha.7 as alpha.7 did", async () => {
  const listed = z.object({ commands: z.array(z.object({ name: z.string(), effect: z.string(), summary: z.string() })) });
  const about = async (env: NodeJS.ProcessEnv) => new Map(listed.parse(decode((await spawnCli(["--help"], env)).stdout)).commands.map((command) => [command.name, command]));
  const [inside, outside] = [await about(isolatedEnv(home, { HA_AXI_HOSTED: "1" })), await about(isolatedEnv(home))];
  expect(inside.get("actions call")?.summary).toContain("hassio actions, restart and stop are refused");
  expect(inside.get("events fire")?.summary).toContain("Fire a custom event");
  for (const name of ["api", "ws"]) {
    expect(inside.get(name)?.effect).toBe("passthrough");
    expect(inside.get(name)?.summary).toContain("deferred v2 families are refused");
    expect(outside.get(name)?.effect).toBe("write");
  }
  expect(inside.size).toBe(outside.size);
});

it("hosted profile list shows a profile without a writes setting as closed", async () => {
  profile({ origin: "https://127.0.0.1:1", writes: undefined });
  const listed = async (env: NodeJS.ProcessEnv) => z.object({ profiles: z.array(z.object({ allowWrites: z.boolean() })) }).parse(decode((await spawnCli(["profile", "list"], env)).stdout)).profiles;
  expect(await listed(isolatedEnv(home, { HA_AXI_HOSTED: "1" }))).toEqual([{ allowWrites: false }]);
  expect(await listed(isolatedEnv(home))).toEqual([{ allowWrites: true }]);
});

const notShowing = [["unset", {}], ["false", { showSecrets: false }]] as const;

describe.each(notShowing)("a refused write in a hosted run with showSecrets %s", (_label, fields) => {
  it.each([
    [401, { json: { message: "VENDOR-REASON" } }, "AUTH_FAILED", "Home Assistant rejected the token for POST /api/states/sensor.probe (HTTP 401)"],
    [403, { json: { message: "VENDOR-REASON" } }, "FORBIDDEN", "POST /api/states/sensor.probe returned HTTP 403"],
    [403, { text: "<html>VENDOR-REASON</html>" }, "FORBIDDEN", "POST /api/states/sensor.probe returned HTTP 403"],
    [409, { json: ["VENDOR-REASON"] }, "UPSTREAM_ERROR", "POST /api/states/sensor.probe returned HTTP 409"],
  ])("answers HTTP %s with %j as alpha.7 did, also in the journal", async (status, reply, code, message) => {
    await serve({ [`POST /api/states/${ENTITY}`]: { status, ...reply } });
    profile(fields);
    const run = await executed(["states", "set", ENTITY, "on"], hosted());
    expect(failure(run.stdout).error).toEqual({ code, message });
    await runCli(["api", "POST", `/api/states/${ENTITY}`], hosted());
    expect(readFileSync(writeLog(home), "utf8")).not.toMatch(/VENDOR-REASON|nothing changed/);
    expect(outcomes()).toEqual(["failed", "failed"]);
  });

  it("answers an unauthorized action with FORBIDDEN and a failed journal entry", async () => {
    await serve({}, { call_service: result(false, { code: "unauthorized", message: "Unauthorized" }) });
    profile(fields);
    expect(failure((await executed(["actions", "call", "light.turn_on"], hosted())).stdout).error).toEqual({ code: "FORBIDDEN", message: "WebSocket command call_service failed (unauthorized): Unauthorized" });
    const raw = output.parse(decode((await runCli(["ws", "call_service"], hosted())).stdout));
    expect(raw).toMatchObject({ success: false, error: { code: "unauthorized" } });
    expect(raw["help"]).toBeUndefined();
    expect(outcomes()).toEqual(["failed", "failed"]);
  });

  it("journals a write that never left as failed, which alpha.7 can read", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = z.object({ port: z.number() }).parse(closed.address());
    await new Promise<void>((resolve) => closed.close(() => { resolve(); }));
    profile({ ...fields, origin: `https://127.0.0.1:${String(port)}` });
    for (const args of [["api", "POST", "/api/events/probe"], ["ws", "x/y"]]) {
      expect((await spawnCli(args, hosted())).stdout).not.toContain("nothing changed");
    }
    expect(outcomes()).toEqual(["failed", "failed"]);
  });
});

it("a hosted run with showSecrets true names Home Assistant's reason for a refused write", async () => {
  await serve({ [`POST /api/states/${ENTITY}`]: { status: 403, json: { message: "VENDOR-REASON" } } });
  profile({ showSecrets: true });
  expect(failure((await executed(["states", "set", ENTITY, "on"], hosted())).stdout).error.message).toContain("so nothing changed: VENDOR-REASON");
});

const inside = (key: string, tail: string): string => Buffer.from(`${key}${tail}`).toString("base64url");
const HIDDEN_BY_ALPHA_7 = [
  ["a token whose payload holds the own token in base64", `eyJhbGci.${inside(OWN, "tail")}.VISIBLE`],
  ["encoded text behind Bearer that starts with the own token", `Bearer ${inside(OWN, "x")}VISIBLE`],
  ["a private key right behind the own token", `${OWN}-----BEGIN PRIVATE KEY-----VISIBLE-----END PRIVATE KEY-----`],
  ["a password expiry field", { password_expiry: "VISIBLE" }],
  ["a flag under a secret name", { has_token: "VISIBLE", session_token: "VISIBLE" }],
  ["an unclosed AccountKey before a header field", { message: 'failed AccountKey="VISIBLE', auth_header: 'Digest username="admin", realm="cam"' }],
  ["an unclosed AccountKey before a Wi-Fi password", { message: 'failed AccountKey="VISIBLE', wifi_psk: 'my"wifi' }],
  ["an unclosed SharedAccessSignature that starts with sig", { message: 'failed SharedAccessSignature="sig=x&se=VISIBLE', auth_header: 'Digest realm="cam"' }],
  ["a private key whose end is in a secret field", { message: "-----BEGIN PRIVATE KEY-----VISIBLE", session_key: "VISIBLE-----END PRIVATE KEY-----" }],
  ["a PGP private key whose end is in a secret field", { message: "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nVISIBLE", session_key: "VISIBLE-----END PGP PRIVATE KEY BLOCK-----" }],
  ["a private key that shares its dashes with an end before it", { message: "a-----END X-----BEGIN PRIVATE KEY-----VISIBLE", session_key: "VISIBLE-----END PRIVATE KEY-----" }],
] as const;

describe("a hosted run hides what alpha.7 hid", () => {
  const modes: readonly (readonly [string, Readonly<Record<string, unknown>> | undefined, Readonly<Record<string, string>>])[] = [
    ["a profile without showSecrets", {}, {}],
    ["showSecrets false", { showSecrets: false }, {}],
    ...["false", "0"].map((value) => [`HA_AXI_SHOW_SECRETS=${value}`, undefined, { HA_AXI_SHOW_SECRETS: value }] as const),
  ];

  it.each(modes)("in answers, errors and lists with %s", async (_label, fields, extra) => {
    for (const [name, value] of HIDDEN_BY_ALPHA_7) {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      await serve(
        { "GET /api/config": { json: value }, "GET /api/services": { text }, "GET /api/states": { json: [{ ...STATE, attributes: { friendly_name: text } }] }, "POST /api/events/probe": { status: 500, json: { message: text } } },
        { get_config: result(true, [value]), get_states: result(false, { code: "failed", message: text }), "system_log/list": result(true, [{ name: "a", message: [text], level: "ERROR", source: ["a.py", 1], timestamp: 1, exception: text, count: 1, first_occurred: 1 }]) },
      );
      if (fields !== undefined) profile(fields);
      const env = hosted({ ...(fields === undefined ? { HA_AXI_ORIGIN: ha?.origin ?? "" } : {}), ...extra });
      for (const args of [["api", "GET", "/api/config"], ["api", "GET", "/api/services"], ["states", "list"], ["api", "POST", "/api/events/probe"], ["ws", "get_config"], ["ws", "get_states"], ["logs", "list"]]) {
        const run = await runCli(args, env);
        expect(run.stdout, `${name} in ${args.join(" ")}`).not.toMatch(/VISIBLE|showSecrets/);
      }
      await ha?.close();
    }
  });

  it("when a private key ends in a later plain field of the same line", async () => {
    await serve({}, { get_config: result(true, [{ message: "-----BEGIN PRIVATE KEY-----VISIBLE", note: "VISIBLE-----END PRIVATE KEY-----" }]) });
    profile();
    expect((await runCli(["ws", "get_config"], hosted())).stdout).not.toContain("VISIBLE");
  });
});

describe("what a host imports", () => {
  const candidates = ["", "/config", "/states", "/states/sensor.probe", "/services", "/history/period/x", "/logbook/x", "/calendars", "/calendars/x", "/config/config_entries/entry", "/config/config_entries/flow_handlers", "/error_log", "/events"].map((path) => `/api/${path.slice(1)}`);

  it("lists exactly the reads that a hosted run accepts", async () => {
    const reads = z.object({ commands: z.array(z.object({ name: z.string(), callEffects: z.object({ read: z.array(output) }).optional() })) })
      .parse(JSON.parse(readFileSync("artium-inventory.json", "utf8"))).commands;
    const listed = (name: string): unknown => reads.find((command) => command.name === name)?.callEffects?.read[0];
    const types = [...DIRECT_WS_READS, "call_service", "config/label_registry/create"];
    await serve(Object.fromEntries(candidates.map((path) => [`GET ${path}`, { json: [] }])), Object.fromEntries(types.map((type) => [type, result(true, [])])));
    profile();
    const accepted = async (calls: readonly string[], args: (call: string) => string[]): Promise<string[]> => {
      const open: string[] = [];
      for (const call of calls) if ((await runCli(args(call), hosted({ HA_AXI_READ_ONLY: "true" }))).code === 0) open.push(call);
      return open;
    };
    expect(await accepted(types, (type) => ["ws", type])).toEqual([...WS_READS]);
    expect(listed("ws")).toEqual({ types: [...WS_READS] });
    const { pathPattern } = z.object({ pathPattern: z.string() }).parse(listed("api"));
    expect(await accepted(candidates, (path) => ["api", "GET", path])).toEqual(candidates.filter((path) => new RegExp(pathPattern).test(path)));
  }, 60_000);

  it("applies the hosted rules when nothing else is said", () => {
    expect(["config/auth/list", "config_entries/get_single", "get_states"].map((type) => isWsRead(type))).toEqual([false, false, true]);
    expect(classifyWs("config_entries/get_single", {})).toEqual({ kind: "write" });
    expect(() => classifyWs("config/auth/list", {})).toThrow("is in a family deferred to v2");
    expect(classifyRest("GET", "/api/config/config_entries/entry", false).kind).toBe("write");
    expect(() => classifyRest("GET", "/api/hassio/core/logs", false)).toThrow(ROUTE_REFUSAL);
    expect(redactPayload({ has_token: true }, new Redactor())).toEqual({ has_token: "[REDACTED]" });
  });
});

const NAMES = [
  "password", "accessToken", "ACCESS-TOKEN", "refresh_token", "token_count", "has_token", "password_expiry", "apiKey", "api-key", "privateKey", "webhook_id", "webhookId", "cookie", "session",
  "session_id", "wifi_psk", "authSig", "auth_header", "encryption_key", "credentials", "Authorization", "note", "state", "key", "url",
];
const LITERALS = [
  "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN\nPRIVATE KEY-----", "-----BEGIN PGP PRIVATE KEY BLOCK-----", "AccountKey=", 'SharedAccessSignature="', "?sig=", "&sig=", "?authSig=",
  "&amp;token=", "&#38;key=", "\\u0026token\\u003d", "%3Ftoken%3D", "%26sig%3d", "%253Ftoken%253D", "/api/camera_proxy/camera.a?token=", "?access_token=", "https://user:", "https:\\/\\/user:", "@host/", "eyJa.eyJb.--.",
  "eyJ", "Bearer ", "Basic ", "[REDACTED]", "[REDACTED", '"token": "', '\\"api_key\\": \\"', '"session":"',
];
const PUNCTUATION = [".", "&", "#", ";", " ", "\n", "\r\n", '"', '\\"', "\\", ",", "-", "_", "/", "=", "?", "%", "'", ":", "@", "\u00e9", "\u{1f600}"];
const OWN_VALUES = ["own-token-synthetic", 'k/ey"wi\\th?x&y=1', "abcabcabc", "a-a", "s3", "sig-key&tail", "AccountK", "password", "0123456789ab", "Bearer x", "aaaaaaaa"];

function sample(seed: number): { readonly own: string; readonly value: unknown; readonly text: string } {
  let state = seed;
  const random = (limit: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  };
  const pick = (values: readonly string[]): string => values[random(values.length)] ?? "";
  const own = pick(OWN_VALUES);
  let marks = 0;
  const mark = (): string => `Z${(46656 + marks++).toString(36).slice(-3)}q`;
  const forms = [own, JSON.stringify(own).slice(1, -1), encodeURIComponent(own), encodeURIComponent(own).toLowerCase(), Buffer.from(own).toString("base64"), own + own.slice(1)];
  const pieces = [
    mark, mark, mark, () => pick(forms), () => `eyJ${mark()}.${inside(own, mark())}.${mark()}`, () => `eyJ${mark()}.${mark()}.${mark()}`, () => pick(LITERALS), () => pick(LITERALS), () => pick(PUNCTUATION), () => pick(NAMES),
  ];
  const text = (): string => Array.from({ length: 1 + random(11) }, () => pieces[random(pieces.length)]?.() ?? "").join("");
  const value = (depth: number): unknown => {
    const kind = random(depth > 2 ? 4 : 8);
    if (kind < 3) return text();
    if (kind === 3) return [null, true, false, 77310, "", []][random(6)];
    const length = 1 + random(4);
    if (kind < 6) return Object.fromEntries(Array.from({ length }, () => [random(10) === 0 ? text() : pick(NAMES), value(depth + 1)]));
    return Array.from({ length }, () => value(depth + 1));
  };
  return { own, value: value(0), text: text() + text() };
}

type Rules = { readonly payload: (value: unknown) => unknown; readonly text: (value: string) => string; readonly output: (value: string) => string };
const current = (own: string, showSecrets: boolean | undefined, isHosted: boolean): Rules => {
  const redactor = new Redactor();
  redactor.configure({ showSecrets, hosted: isHosted });
  redactor.registerOwn(own);
  return {
    payload: (value) => redactor.settle({ value: redactPayload(value, redactor) }).value["value"],
    text: (value) => redactor.settleText(redactor.text(value)), output: (value) => redactor.settleText(redactor.output(value)),
  };
};
const earlier = (own: string): Rules => {
  const redactor = new EarlierRedactor();
  redactor.register(own);
  return { payload: (value) => earlierPayload(value, redactor), text: (value) => redactor.text(value), output: (value) => redactor.output(value) };
};
const looser = (own: string, showSecrets: boolean | undefined, isHosted: boolean): Rules => {
  const redactor = new LooserRedactor();
  redactor.configure({ showSecrets, hosted: isHosted });
  redactor.register(own);
  return {
    payload: (value) => redactor.settle({ value: looserPayload(value, redactor) }).value["value"],
    text: (value) => redactor.settleText(redactor.text(value)), output: (value) => redactor.settleText(redactor.output(value)),
  };
};
const visible = (rules: Rules, { value, text }: ReturnType<typeof sample>): string[] =>
  [JSON.stringify(rules.payload(value)), rules.text(text), rules.output(text)].flatMap((shown, surface) => (shown.match(/Z[0-9a-z]{3}q|true|false|77310/g) ?? []).map((mark) => `${String(surface)} ${mark}`)).sort();
function newlyShown(rules: Rules, reference: Rules, input: ReturnType<typeof sample>): string[] {
  const allowed = visible(reference, input);
  return visible(rules, input).filter((mark) => {
    const at = allowed.indexOf(mark);
    if (at !== -1) allowed.splice(at, 1);
    return at === -1;
  });
}

describe("the hiding rules against the released ones", () => {
  it("show nothing in a seeded sample that alpha.7 or alpha.8 hid", () => {
    for (let seed = 1; seed <= 4_000; seed++) {
      const input = sample(seed);
      for (const [name, rules, reference] of [
        ["hosted", current(input.own, undefined, true), earlier(input.own)],
        ["hosted false", current(input.own, false, true), earlier(input.own)],
        ["hosted and alpha.8", current(input.own, undefined, true), looser(input.own, undefined, true)],
        ["hosted true and alpha.8", current(input.own, true, true), looser(input.own, true, true)],
        ["direct and alpha.8", current(input.own, undefined, false), looser(input.own, undefined, false)],
        ["direct true and alpha.8", current(input.own, true, false), looser(input.own, true, false)],
      ] as const) expect(newlyShown(rules, reference, input), `seed ${String(seed)}, ${name}: ${JSON.stringify(input)}`).toEqual([]);
    }
  }, 120_000);

  it("of alpha.8 fail that sample in hosted runs", () => {
    const failing = Array.from({ length: 1_000 }, (_, seed) => sample(seed + 1)).filter((input) => newlyShown(looser(input.own, undefined, true), earlier(input.own), input).length > 0);
    expect(failing.length).toBeGreaterThan(50);
  }, 60_000);

  it("replace overlapping places once and touching places one by one", () => {
    const rules = current("abcabcabc", undefined, true);
    expect(rules.text("abcabcabcabc-abcabcabcabcabcabc")).toBe("[REDACTED]-[REDACTED]");
    expect(rules.text("?token=x&sig=y")).toBe("?token=[REDACTED]&sig=[REDACTED]");
    expect(rules.text('{"token":""}')).toBe('{"token":"[REDACTED]"}');
  });

  it("stay linear on long text", () => {
    const cost = (text: string, times: number): number => {
      const rules = current("aaaaaaaa", undefined, true);
      const long = text.repeat(times);
      return Math.min(...[0, 1, 2].map(() => {
        const start = process.cpuUsage().user;
        rules.text(long);
        return process.cpuUsage().user - start;
      }));
    };
    for (const text of ["eyJa.", "-eyJ", "-----BEGIN PRIVATE KEY-----", "-----BEGIN PRIVATE KEY----------END A-----", "AccountKey='", "AccountKey=a;", "?sig=a&", "a", '"token":"x",', "://a:", "%26a%3d"]) {
      expect(cost(text, 80_000), text).toBeLessThan(12 * Math.max(cost(text, 20_000), 5_000));
    }
  }, 60_000);

  it("fit 8 MB of tokens in the heap that Artium gives the tool", async () => {
    await serve({ "GET /api/config": { text: "eyJa.b.c ".repeat(932_000) } });
    profile();
    const run = await spawnCli(["api", "GET", "/api/config", "--max-bytes", "16777216"], hosted({ NODE_OPTIONS: "--max-old-space-size=128" }));
    expect(run.code, run.stderr.slice(-300)).toBe(0);
    expect(run.stdout).not.toContain("eyJa");
  }, 90_000);
});
