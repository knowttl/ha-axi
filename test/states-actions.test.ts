import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";

const CANARY = "canary-states-actions-token-3b9";
const FLAG = "input_boolean.ha_axi_probe_flag";
const TEMP = "sensor.ha_axi_probe_temp";
const UNKNOWN_HINT = "The write outcome is unknown. Check Home Assistant state before sending it again.";
const record = z.record(z.string(), z.unknown());
const SUN = record.parse(loadFixture("state-sun.json"));
const CALL_RESULT = record.parse(loadFixture("call-service-result.json"));
const SYSTEM_LOG = z.object({ result: z.array(record) }).parse(loadFixture("system-log-list.json")).result;
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).optional() });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string() });
const executed = z.object({ outcome: z.string(), entryId: z.string() });
const flagState = (state: string) => ({ entity_id: FLAG, state, attributes: { friendly_name: "Probe flag" }, last_changed: "2026-11-30T20:00:00+00:00" });
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-states-actions-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(routes: Record<string, Reply>, ws: Readonly<Record<string, WsReply>> = {}): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes, ws });
  writeProfile(home, fake.origin, { allowWrites: true, operations: ["actions.call", "states.set", "events.fire"] });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });

const result = (value: unknown): WsReply => ({ frames: (id) => [{ id, type: "result", success: true, result: value }] });
const calls = (ha: FakeHa) => ha.messages.filter((message) => record.parse(message)["type"] === "call_service");
const journal = (): string[] =>
  existsSync(writeLog(home))
    ? readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line !== "").map((line) => {
        const entry = record.parse(JSON.parse(line));
        return String(entry["outcome"] ?? entry["kind"]);
      })
    : [];
const statusHelp = (entryId: string): string => `Run \`ha-axi writes status ${entryId}\` to see the journal entry`;

async function previewThenExecute(args: readonly string[], ha: FakeHa, input?: string) {
  const first = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true" }), input);
  expect(first.code).toBe(0);
  const { confirm } = preview.parse(decode(first.stdout));
  const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha), input);
  return { run, output: record.parse(decode(run.stdout)) };
}

describe("AC-007 and AC-008 states", () => {
  it("lists one domain's entities with entity_id, state, friendly_name and last_changed", async () => {
    const light = { entity_id: "light.porch", state: "off", attributes: {}, last_changed: "2026-11-30T19:00:00+00:00" };
    const ha = await serve({ "GET /api/states": { json: [light, SUN] } });
    const run = await runCli(["states", "list", "--domain", "sun"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      count: 1,
      states: [{ entity_id: "sun.sun", state: "above_horizon", friendly_name: "Sun", last_changed: "2026-11-30T15:30:00+00:00" }],
      help: ["Run `ha-axi states get <entity_id>` for one entity's attributes"],
    });
    const empty = await runCli(["states", "list", "--domain", "climate"], env(ha));
    expect(decode(empty.stdout)).toMatchObject({ count: 0, states: "0 results: no entities in domain climate" });
  });

  it("gets one entity with its attributes", async () => {
    const ha = await serve({ "GET /api/states/sun.sun": { json: SUN } });
    const run = await runCli(["states", "get", "sun.sun"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      entity_id: "sun.sun",
      state: "above_horizon",
      friendly_name: "Sun",
      last_changed: "2026-11-30T15:30:00+00:00",
      last_updated: "2026-11-30T21:20:00+00:00",
      attributes: { friendly_name: "Sun", elevation: 18.5, rising: false },
    });
  });

  it("reports a missing entity as NOT_FOUND", async () => {
    const ha = await serve({ "GET /api/states/sensor.missing": { status: 404, json: loadFixture("rest-404-entity.json") } });
    const run = await runCli(["states", "get", "sensor.missing"], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error]).toEqual([5, { code: "NOT_FOUND", message: "Entity sensor.missing was not found" }]);
  });

  it("returns INVALID_RESPONSE for a state missing its required fields (TYPE-003)", async () => {
    const ha = await serve({ "GET /api/states/sun.sun": { json: loadFixture("synthetic-malformed-state.json") } });
    const run = await runCli(["states", "get", "sun.sun"], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([6, "INVALID_RESPONSE"]);
  });
});

describe("AC-009 actions list", () => {
  it("lists a domain's actions with name, description, fields and target schema", async () => {
    const ha = await serve({}, { get_services: { frames: (id) => [{ ...record.parse(loadFixture("services-ws.json")), id }] } });
    const run = await runCli(["actions", "list", "--domain", "input_boolean"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      count: 1,
      actions: [{ action: "input_boolean.toggle", name: "Toggle", description: "Toggles the helper.", fields: [], target: { entity: [{ domain: ["input_boolean"] }] } }],
      help: ["Run `ha-axi actions call <domain.action> --payload-file <path>` to preview a call"],
    });
    expect(ha.messages.slice(1)).toEqual([{ id: 1, type: "get_services" }]);
  });
});

describe("AC-010 actions call", () => {
  const toggle = ["actions", "call", "input_boolean.toggle", "--stdin"];
  const flagTarget = JSON.stringify({ target: { entity_id: FLAG } });

  it("previews with no call under read-only mode, then sends call_service and reports the entity readback", async () => {
    const routes: Record<string, Reply> = { [`GET /api/states/${FLAG}`]: { json: flagState("off") } };
    const ha = await serve(routes, {
      call_service: {
        frames: (id) => {
          routes[`GET /api/states/${FLAG}`] = { json: flagState("on") };
          return [{ ...CALL_RESULT, id }];
        },
      },
    });
    const first = await runCli(toggle, env(ha, { HA_AXI_READ_ONLY: "true" }), flagTarget);
    expect(calls(ha)).toEqual([]);
    const { confirm } = preview.parse(decode(first.stdout));
    const run = await runCli([...toggle, "--execute", "--confirm", confirm], env(ha), flagTarget);
    expect(run.code).toBe(0);
    const { entryId } = executed.parse(decode(run.stdout));
    expect(decode(run.stdout)).toEqual({
      outcome: "executed_verified",
      entryId,
      grantId: "actions.call",
      target: `input_boolean.toggle on ${FLAG}`,
      details: { states: [{ entity_id: FLAG, before: "off", after: "on" }] },
      help: [statusHelp(entryId)],
    });
    expect(calls(ha)).toEqual([{ id: 1, type: "call_service", domain: "input_boolean", service: "toggle", target: { entity_id: FLAG } }]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("reports executed_unverified when the targeted entity has not changed after the bounded wait", async () => {
    const ha = await serve({ [`GET /api/states/${FLAG}`]: { json: flagState("off") } }, { call_service: { frames: (id) => [{ ...CALL_RESULT, id }] } });
    const { run, output } = await previewThenExecute(toggle, ha, flagTarget);
    expect(run.code).toBe(0);
    expect(output).toMatchObject({ outcome: "executed_unverified", details: { states: [{ entity_id: FLAG, before: "off", after: "off" }] } });
    expect(output["help"]).toContain(`Home Assistant acknowledged the write; check input_boolean.toggle on ${FLAG} to confirm its effect`);
  });

  it("returns response data for a non-entity target with --return-response and skips entity readback", async () => {
    const response = { "weather.home": { forecast: [{ condition: "sunny", temperature: 21 }] } };
    const ha = await serve({}, { call_service: result({ context: CALL_RESULT["result"], response }) });
    const call = JSON.stringify({ target: { area_id: "garden" }, data: { type: "daily" } });
    const { run, output } = await previewThenExecute(["actions", "call", "weather.get_forecasts", "--stdin", "--return-response"], ha, call);
    expect(run.code).toBe(0);
    expect(output).toMatchObject({ outcome: "executed_unverified", target: "weather.get_forecasts", details: { response, readback: "no entity target" } });
    expect(calls(ha)).toEqual([{
      id: 1, type: "call_service", domain: "weather", service: "get_forecasts", service_data: { type: "daily" }, target: { area_id: "garden" }, return_response: true,
    }]);
    expect(ha.requests.filter((request) => request.method !== "GET" || request.url !== "/api/websocket")).toEqual([]);
  });

  it.each(["homeassistant.restart", "HomeAssistant.Stop", "hassio.addon_stop"])("hard-denies %s before any request", async (name) => {
    const ha = await serve({});
    const run = await runCli(["actions", "call", name, "--execute", "--confirm", `${String(Math.floor(Date.now() / 1000))}.${"0".repeat(64)}`], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([4, "WRITE_DISABLED"]);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});

describe("AC-026 actions call crash recovery", () => {
  it("journals unknown_outcome when the connection drops after call_service and refuses the retry", async () => {
    const ha = await serve({}, { call_service: { drop: true } });
    const first = await runCli(["actions", "call", "script.ha_axi_probe"], env(ha));
    const { confirm } = preview.parse(decode(first.stdout));
    const args = ["actions", "call", "script.ha_axi_probe", "--execute", "--confirm", confirm, "--request-id", "call-1"];
    const entryIds = [];
    for (const run of [await runCli(args, env(ha)), await runCli(args, env(ha))]) {
      expect(run.code).toBe(7);
      const { error, help } = errorOutput.parse(decode(run.stdout));
      const entryId = /Write (\S+) /.exec(error.message)?.[1] ?? "";
      expect([error.code, help]).toEqual(["UNKNOWN_OUTCOME", [statusHelp(entryId), UNKNOWN_HINT]]);
      entryIds.push(entryId);
    }
    expect(entryIds[1]).toBe(entryIds[0]);
    expect(calls(ha)).toHaveLength(1);
    expect(journal()).toEqual(["intent", "unknown_outcome"]);
  });
});

describe("AC-011 states set", () => {
  it("previews with no POST, then posts the state and attributes and reads back the entity", async () => {
    const reply = { json: loadFixture("synthetic-state-set.json") };
    const ha = await serve({ [`GET /api/states/${TEMP}`]: reply, [`POST /api/states/${TEMP}`]: reply });
    const posts = () => ha.requests.filter((request) => request.method === "POST");
    const args = ["states", "set", TEMP, "ok", "--stdin"];
    const first = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true" }), "{}");
    expect(posts()).toEqual([]);
    const { confirm } = preview.parse(decode(first.stdout));
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha), "{}");
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ outcome: "executed_verified", grantId: "states.set", target: TEMP, details: { state: "ok" } });
    expect(posts().map((request) => [request.url, record.parse(JSON.parse(request.body.toString("utf8")))])).toEqual([[`/api/states/${TEMP}`, { state: "ok", attributes: {} }]]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });
});

describe("AC-028 events fire", () => {
  it("previews with no POST, then posts the event data and reports executed_unverified without a state readback", async () => {
    const ha = await serve({ "POST /api/events/ha_axi_probe_event": { json: loadFixture("synthetic-event-fire.json") } });
    const { run, output } = await previewThenExecute(["events", "fire", "ha_axi_probe_event", "--stdin"], ha, '{"source":"ha-axi"}');
    expect(run.code).toBe(0);
    expect(output).toMatchObject({ outcome: "executed_unverified", target: "ha_axi_probe_event", details: { message: "Event ha_axi_probe_event fired." } });
    expect(ha.requests.map((request) => [request.method, request.url, request.body.toString("utf8")])).toEqual([
      ["POST", "/api/events/ha_axi_probe_event", '{"source":"ha-axi"}'],
    ]);
    expect(journal()).toEqual(["intent", "executed_unverified"]);
  });
});

describe("AC-027 bare home summary", () => {
  it("summarizes the version, entity domains, active repairs and recent warnings with next steps", async () => {
    const [warning = {}] = SYSTEM_LOG;
    const error = { ...warning, level: "ERROR", message: ["Update failed"], timestamp: 1_796_077_200 };
    const info = { ...warning, level: "INFO", message: ["Started"], timestamp: 1_796_080_000 };
    const issue = { domain: "example", issue_id: "deprecated_yaml", severity: "warning", is_fixable: false, ignored: false };
    const light = (entity_id: string) => ({ entity_id, state: "on", attributes: {}, last_changed: "2026-11-30T19:00:00+00:00" });
    const ha = await serve(
      { "GET /api/config": { json: loadFixture("core-config.json") }, "GET /api/states": { json: [light("light.porch"), SUN, light("light.kitchen")] } },
      { "repairs/list_issues": result({ issues: [issue, { ...issue, issue_id: "old", ignored: true }] }), "system_log/list": result([warning, error, info]) },
    );
    const run = await runCli([], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      homeAssistant: { version: "2026.11.3", state: "RUNNING", location: "Example Home" },
      entities: 3,
      domains: [{ domain: "light", count: 2 }, { domain: "sun", count: 1 }],
      activeRepairs: 1,
      warnings: 2,
      recentWarnings: [
        { level: "ERROR", source: "components/example/sensor.py:42", lastOccurred: "2026-11-30T22:20:00.000Z", message: "Update failed" },
        { level: "WARNING", source: "components/example/sensor.py:42", lastOccurred: "2026-11-30T21:20:00.123Z", message: "Example warning message from integration" },
      ],
      help: [
        "Run `ha-axi states list --domain <domain>` to list a domain's entities",
        "Run `ha-axi repairs list` to see the active repair issues",
        "Run `ha-axi logs list --level warning` for every warning and error",
        "Run `ha-axi --help` to list every command",
      ],
    });
  });
});
