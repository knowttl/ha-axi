import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, gate, loadFixture, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";
import { type VirtualClock, virtualClock } from "./support/virtual-clock.ts";

const CANARY = "canary-states-actions-token-3b9";
const FLAG = "input_boolean.ha_axi_probe_flag";
const TEMP = "sensor.ha_axi_probe_temp";
const UNKNOWN_HINT = "The write outcome is unknown. Check Home Assistant state before sending it again.";
const record = z.record(z.string(), z.unknown());
const SUN = record.parse(loadFixture("state-sun.json"));
const CALL_RESULT = record.parse(loadFixture("call-service-result.json"));
const SYSTEM_LOG = z.object({ result: z.array(record) }).parse(loadFixture("system-log-list.json")).result;
const ENTITY_NOT_FOUND = { status: 404, json: loadFixture("rest-404-entity.json") };
const ROUTE_NOT_FOUND = { status: 404, text: "404: Not Found" };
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

async function previewThenExecute(args: readonly string[], ha: FakeHa, input?: string, clock?: VirtualClock) {
  const first = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true", ...clock?.env }), input);
  expect(first.code).toBe(0);
  const previewOutput = record.parse(decode(first.stdout));
  const { confirm } = preview.parse(previewOutput);
  const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha, { ...clock?.env }), input);
  return { run, output: record.parse(decode(run.stdout)), previewOutput };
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
    expect(decode(empty.stdout)).toEqual({
      count: 0,
      states: "0 results: no entities in domain climate",
      help: ["Run `ha-axi states list` without --domain to see every domain"],
    });
  });

  it("reports an empty unfiltered state list without a filter hint", async () => {
    const ha = await serve({ "GET /api/states": { json: [] } });
    const run = await runCli(["states", "list"], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, { count: 0, states: "0 results: no entities" }]);
  });

  it.each([
    ['{"access_token":"integration-credential"}', '{"access_token":"[REDACTED]"}'],
    ['{"{\\"token\\":\\"integration-secret\\"}":1}', '{"{\\"token\\":\\"[REDACTED]\\"}":1}'],
  ])("redacts JSON-text credentials from state rows and attributes (%s)", async (text, redacted) => {
    const state = { ...SUN, state: text, attributes: { friendly_name: text } };
    const ha = await serve({ "GET /api/states": { json: [state] }, "GET /api/states/sun.sun": { json: state } });
    const row = { entity_id: "sun.sun", state: redacted, friendly_name: redacted, last_changed: SUN["last_changed"] };
    const list = await runCli(["states", "list"], env(ha));
    const get = await runCli(["states", "get", "sun.sun"], env(ha));
    expect([list.code, get.code]).toEqual([0, 0]);
    expect(decode(list.stdout)).toMatchObject({ states: [row] });
    expect(decode(get.stdout)).toEqual({ ...row, attributes: { friendly_name: redacted } });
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
      attributes: { friendly_name: "Sun", elevation: 18.5, rising: false },
    });
  });

  it("reports a missing entity as NOT_FOUND", async () => {
    const ha = await serve({ "GET /api/states/sensor.missing": ENTITY_NOT_FOUND });
    const run = await runCli(["states", "get", "sensor.missing"], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error]).toEqual([5, { code: "NOT_FOUND", message: "Entity sensor.missing was not found" }]);
  });

  it.each([
    { command: "get", args: ["get", "sun.sun"] },
    { command: "set", args: ["set", "sun.sun", "on"] },
  ])("reports a route 404 as a read failure for states $command", async ({ args }) => {
    const ha = await serve({ "GET /api/states/sun.sun": ROUTE_NOT_FOUND });
    const run = await runCli(["states", ...args], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([6, "UPSTREAM_ERROR"]);
    expect(ha.requests.map(({ method }) => method)).toEqual(["GET"]);
  });

  it.each([
    ["missing fields", loadFixture("synthetic-malformed-state.json")],
    ["a malformed entity ID", { ...SUN, entity_id: "sun" }],
    ["a timestamp without an offset", { ...SUN, last_changed: "2026-11-30T15:30:00" }],
    ["a different entity ID", { ...SUN, entity_id: "sun.other" }],
  ])("returns INVALID_RESPONSE for a state with %s (TYPE-003)", async (_case, json) => {
    const ha = await serve({ "GET /api/states/sun.sun": { json } });
    const run = await runCli(["states", "get", "sun.sun"], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([6, "INVALID_RESPONSE"]);
  });
});

describe("AC-009 actions list", () => {
  it("lists a domain's actions with name, description, fields and target schema", async () => {
    const services = record.parse(record.parse(loadFixture("services-ws.json"))["result"]);
    const ha = await serve({}, { get_services: result({ ...services, light: { turn_on: { name: "Turn on" } } }) });
    const run = await runCli(["actions", "list", "--domain", "input_boolean"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      count: 1,
      actions: [{ action: "input_boolean.toggle", name: "Toggle", description: "Toggles the helper.", fields: [], target: { entity: [{ domain: ["input_boolean"] }] } }],
      help: ["Run `ha-axi actions call <domain.action> --payload-file <path>` to preview a call"],
    });
    expect(ha.messages.slice(1)).toEqual([{ id: 1, type: "get_services" }]);
  });

  it("lists callable fields both at the top level and inside a section", async () => {
    const fields = {
      transition: { selector: { number: { min: 0, max: 300 } } },
      additional_fields: { collapsed: true, fields: { flash: { selector: { select: { options: ["long", "short"] } } } } },
    };
    const ha = await serve({}, { get_services: result({ light: { turn_off: { fields } } }) });
    const run = await runCli(["actions", "list"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ actions: [{ action: "light.turn_off", fields: ["transition", "flash"] }] });
  });
});

describe("AC-009 and AC-010 action domain grammar", () => {
  it.each([
    "actions list --domain light__group",
    "actions list --domain _light",
    "actions call light__group.turn_on",
    "actions call light_.turn_on",
  ])("refuses a domain Home Assistant rejects in `%s` before any request", async (command) => {
    const args = command.split(" ");
    const ha = await serve({});
    const run = await runCli(args, env(ha, { HA_AXI_TOKEN: "" }));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([2, "INVALID_ARGUMENT"]);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});

describe("AC-010 actions call", () => {
  const toggle = ["actions", "call", "input_boolean.toggle", "--stdin"];
  const flagTarget = JSON.stringify({ target: { entity_id: FLAG } });

  it.each([
    { name: "a numeric entity ID", target: { entity_id: 123 } },
    { name: "a malformed entity ID", target: { entity_id: `${FLAG}, other` } },
    { name: "a BOM-prefixed scalar entity ID", target: { entity_id: `\ufeff${FLAG}` } },
    { name: "surrounding whitespace in a target entity list", target: { entity_id: [` ${FLAG}`] } },
    { name: "consecutive underscores in a target entity ID", target: { entity_id: `${FLAG}, sensor.basement__temperature` } },
    { name: "consecutive underscores in a target entity list", target: { entity_id: ["sensor.basement__temperature"] } },
    { name: "a mixed device list", target: { device_id: ["device", 123] } },
    { name: "an object area", target: { area_id: { id: "area" } } },
    { name: "a boolean floor", target: { floor_id: false } },
    { name: "a mixed label list", target: { label_id: [true] } },
    { name: "an unknown selector", target: { entity_ids: [FLAG] } },
    { name: "a list exclusion", target: { exclude: [FLAG] } },
    { name: "a malformed excluded entity ID", target: { exclude: { entity_id: `${FLAG}, other` } } },
    { name: "consecutive underscores in an excluded entity ID", target: { exclude: { entity_id: "sensor.basement__temperature" } } },
    { name: "consecutive underscores in an excluded entity list", target: { exclude: { entity_id: ["sensor.basement__temperature"] } } },
    { name: "a numeric excluded device", target: { exclude: { device_id: 123 } } },
    { name: "an object excluded area", target: { exclude: { area_id: { id: "area" } } } },
    { name: "a boolean excluded floor", target: { exclude: { floor_id: false } } },
    { name: "a mixed excluded label list", target: { exclude: { label_id: [true] } } },
    { name: "an unknown excluded selector", target: { exclude: { entity_ids: [FLAG] } } },
  ])("rejects $name before credentials in preview and execute", async ({ target }) => {
    const ha = await serve({});
    for (const flags of [[], ["--execute"]]) {
      const run = await runCli([...toggle, ...flags], env(ha, { HA_AXI_TOKEN: "" }), JSON.stringify({ target }));
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([2, "INVALID_ARGUMENT"]);
    }
    expect([ha.requests, ha.messages, journal()]).toEqual([[], [], []]);
  });

  it.each(["target", "data"])("uses Home Assistant scalar whitespace for %s entity readback", async (field) => {
    const path = `/api/states/${FLAG}`;
    const ha = await serve({ [`GET ${path}`]: { json: flagState("off") } });
    const input = JSON.stringify({ [field]: { entity_id: `\u0085${FLAG.toUpperCase()}\u001f` } });
    const run = await runCli(toggle, env(ha), input);
    expect(run.code, run.stdout).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ target: `input_boolean.toggle on ${FLAG}`, changes: { before: [{ entity_id: FLAG, state: "off" }] } });
    expect(ha.requests.map(({ method, url }) => [method, url])).toEqual([["GET", path]]);
  });

  it.each([
    { name: "a BOM-prefixed scalar", entity_id: `\ufeff${FLAG}` },
    { name: "an array entry with surrounding whitespace", entity_id: [` ${FLAG}`] },
  ])("skips readback inference for $name in data", async ({ entity_id }) => {
    const ha = await serve({});
    const run = await runCli(toggle, env(ha), JSON.stringify({ data: { entity_id } }));
    expect(run.code, run.stdout).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ target: "input_boolean.toggle", outcome: "preview" });
    expect(ha.requests).toEqual([]);
  });

  it("omits unknown payload keys and values from validation errors", async () => {
    const ha = await serve({});
    const key = "f4027d56a8334c70a1ffaabd6b57d863";
    const value = "e1885872ddd0477a9431111745432e96";
    const unknown = { [key]: value };
    for (const input of [unknown, { target: unknown }, { target: { exclude: unknown } }]) {
      const run = await runCli(toggle, env(ha, { HA_AXI_TOKEN: "" }), JSON.stringify(input));
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([2, "INVALID_ARGUMENT"]);
      expect(run.stdout).not.toContain(key);
      expect(run.stdout).not.toContain(value);
    }
  });

  it("previews with no call under read-only mode, then sends call_service and reports the entity readback", async () => {
    const path = `GET /api/states/${FLAG}`;
    const routes: Record<string, Reply> = { [path]: { json: flagState("off") } };
    const target = { entity_id: [FLAG.toUpperCase()] };
    const data = { entity_id: "input_boolean.other" };
    const input = JSON.stringify({ target, data });
    const ha = await serve(routes, {
      call_service: {
        frames: (id) => {
          routes[path] = { json: flagState("off"), next: { json: flagState("on") } };
          return [{ ...CALL_RESULT, id }];
        },
      },
    });
    const clock = virtualClock(home);
    const first = await runCli(toggle, env(ha, { HA_AXI_READ_ONLY: "true", ...clock.env }), input);
    expect(calls(ha)).toEqual([]);
    expect(decode(first.stdout)).toMatchObject({
      target: `input_boolean.toggle on ${FLAG}`,
      changes: { before: [{ entity_id: FLAG, state: "off" }] },
    });
    const { confirm } = preview.parse(decode(first.stdout));
    const run = await runCli([...toggle, "--execute", "--confirm", confirm], env(ha, { ...clock.env }), input);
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
    expect(calls(ha)).toEqual([{ id: 1, type: "call_service", domain: "input_boolean", service: "toggle", target, service_data: data }]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("reports executed_unverified after the bounded wait when only the sign of zero changes", async () => {
    const path = `GET /api/states/${FLAG}`;
    const state = { ...flagState("off"), attributes: { offset: [0] } };
    const routes: Record<string, Reply> = { [path]: { text: JSON.stringify(state).replace("[0]", "[-0.0]") } };
    const ha = await serve(routes, { call_service: { frames: (id) => {
      routes[path] = { json: state };
      return [{ ...CALL_RESULT, id }];
    } } });
    const { run, output } = await previewThenExecute(toggle, ha, JSON.stringify({ data: { entity_id: ` ${FLAG.toUpperCase()} ` } }));
    expect(run.code).toBe(0);
    expect(output).toMatchObject({ outcome: "executed_unverified", details: { states: [{ entity_id: FLAG, before: "off", after: "off" }] } });
    expect(output["help"]).toContain(`Home Assistant acknowledged the write; check input_boolean.toggle on ${FLAG} to confirm its effect`);
  });

  it("reports executed_unverified when a readback GET outlives the action deadline", async () => {
    const path = `GET /api/states/${FLAG}`;
    const routes: Record<string, Reply> = { [path]: { json: flagState("off") } };
    const ha = await serve(routes, {
      call_service: {
        frames: (id) => {
          routes[path] = { json: flagState("on"), delayMs: 4_000 };
          return [{ ...CALL_RESULT, id }];
        },
      },
    });
    const { run, output } = await previewThenExecute(toggle, ha, flagTarget);
    expect(run.code).toBe(0);
    expect(output).toMatchObject({
      outcome: "executed_unverified",
      details: { states: [{ entity_id: FLAG, before: "off", after: null }] },
    });
    expect(z.string().parse(record.parse(output["details"])["readback"])).toContain("UPSTREAM_TIMEOUT");
  });

  it("verifies a changed entity when another target cannot be read after dispatch", async () => {
    const other = "input_boolean.other";
    const routes: Record<string, Reply> = {
      [`GET /api/states/${FLAG}`]: { json: flagState("off") },
      [`GET /api/states/${other}`]: { json: { ...flagState("off"), entity_id: other } },
    };
    const ha = await serve(routes, {
      call_service: {
        frames: (id) => {
          routes[`GET /api/states/${FLAG}`] = { json: flagState("on") };
          routes[`GET /api/states/${other}`] = { status: 500, text: "500: Internal Server Error" };
          return [{ ...CALL_RESULT, id }];
        },
      },
    });
    const input = JSON.stringify({ target: { entity_id: ` ${FLAG}, ${other} ` } });
    const { run, output } = await previewThenExecute(toggle, ha, input);
    expect(run.code).toBe(0);
    expect(output).toMatchObject({
      outcome: "executed_verified",
      details: { states: [{ entity_id: FLAG, before: "off", after: "on" }, { entity_id: other, before: "off", after: null }] },
    });
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("keeps sampling a changing entity while another target's readback stalls", async () => {
    const other = "input_boolean.other";
    const stalled = gate();
    const routes: Record<string, Reply> = {
      [`GET /api/states/${FLAG}`]: { json: flagState("off") },
      [`GET /api/states/${other}`]: { json: { ...flagState("off"), entity_id: other } },
    };
    const ha = await serve(routes, {
      call_service: {
        frames: (id) => {
          routes[`GET /api/states/${other}`] = { json: { ...flagState("on"), entity_id: other }, until: stalled.closed };
          routes[`GET /api/states/${FLAG}`] = { json: flagState("off"), next: { json: flagState("on") } };
          return [{ ...CALL_RESULT, id }];
        },
      },
    });
    const clock = virtualClock(home);
    const input = JSON.stringify({ target: { entity_id: [FLAG, other] } });
    const first = await runCli(toggle, env(ha, { HA_AXI_READ_ONLY: "true", ...clock.env }), input);
    const { confirm } = preview.parse(decode(first.stdout));
    const running = runCli([...toggle, "--execute", "--confirm", confirm], env(ha, { ...clock.env }), input);
    const upgrade = await ha.requested((request) => request.url === "/api/websocket", ha.requests.length);
    const readbacks = ha.requests.indexOf(upgrade) + 1;
    await ha.requested((request) => request.url === `/api/states/${other}`, readbacks);
    await ha.responded(
      (request) => request.url === `/api/states/${FLAG}` && ha.requests.slice(readbacks, ha.requests.indexOf(request) + 1).filter(({ url }) => url === request.url).length === 2,
      readbacks,
    );
    await clock.advance(2_500);
    const run = await running;
    expect(run.code, run.stdout).toBe(0);
    expect(record.parse(decode(run.stdout))).toMatchObject({
      outcome: "executed_verified",
      details: { states: [{ entity_id: FLAG, before: "off", after: "on" }, { entity_id: other, before: "off", after: null }] },
    });
  });

  it.each([
    { name: "a target entity exclusion", payload: { target: { entity_id: [FLAG, "input_boolean.other"], exclude: { entity_id: "input_boolean.other" } } } },
    { name: "a data entity exclusion", payload: { target: { entity_id: FLAG }, data: { exclude: { entity_id: ["lock.group"] } } } },
    { name: "an area list", payload: { target: { entity_id: FLAG, exclude: { area_id: ["garden"] } } } },
    { name: "an area named none", payload: { target: { entity_id: FLAG, exclude: { area_id: "none" } } } },
    { name: "an empty target exclusion overriding data", payload: { target: { entity_id: FLAG, exclude: {} }, data: { exclude: { entity_id: FLAG } } } },
    { name: "an empty data exclusion list", payload: { target: { entity_id: FLAG }, data: { exclude: { entity_id: [] } } } },
  ])("skips baseline and readback for $name", async ({ payload }) => {
    const ha = await serve({}, { call_service: result(CALL_RESULT["result"]) });
    const { run, output, previewOutput } = await previewThenExecute(toggle, ha, JSON.stringify(payload));
    expect(run.code).toBe(0);
    expect(previewOutput["target"]).toBe("input_boolean.toggle");
    expect(output).toMatchObject({ outcome: "executed_unverified", target: "input_boolean.toggle", details: { readback: "exclusions are not resolved locally" } });
    expect(ha.requests.map(({ url }) => url)).toEqual(["/api/websocket"]);
    expect(journal()).toEqual(["intent", "executed_unverified"]);
  });

  const choice = "input_select.presence";
  const choicePath = `GET /api/states/${choice}`;
  const choiceState = { entity_id: choice, state: "present", attributes: { options: ["present", "absent"] }, last_changed: SUN["last_changed"] };
  it.each([
    { name: "an entity 404", reply: ENTITY_NOT_FOUND, outcome: "executed_verified", observation: { after: null, absent: true } },
    { name: "a route 404", reply: ROUTE_NOT_FOUND, outcome: "executed_unverified", observation: { after: null } },
    { name: "a route 404 followed by a stalled read", reply: ROUTE_NOT_FOUND, outcome: "executed_unverified", observation: { after: null }, stallAfterReply: true },
    { name: "a literal absent state", reply: { json: { ...choiceState, state: "absent" } }, outcome: "executed_verified", observation: { after: "absent" } },
  ])("classifies $name during action readback", async ({ reply, outcome, observation, stallAfterReply }) => {
    const routes: Record<string, Reply> = { [choicePath]: { json: choiceState } };
    const ha = await serve(routes, {
      call_service: {
        frames: (id) => {
          routes[choicePath] = stallAfterReply === true ? {
            ...reply,
            get text() {
              routes[choicePath] = { ...reply, delayMs: 4_000 };
              return ROUTE_NOT_FOUND.text;
            },
          } : reply;
          return [{ ...CALL_RESULT, id }];
        },
      },
    });
    const input = JSON.stringify({ target: { entity_id: choice }, data: { option: "absent" } });
    const { run, output } = await previewThenExecute(["actions", "call", "input_select.select_option", "--stdin"], ha, input);
    expect(run.code).toBe(0);
    expect(output["outcome"]).toBe(outcome);
    const details = record.parse(output["details"]);
    expect(details["states"]).toEqual([{ entity_id: choice, before: "present", ...observation }]);
    if (outcome === "executed_unverified") expect(details["readback"]).toContain("UPSTREAM_ERROR");
    expect(journal()).toEqual(["intent", outcome]);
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

  it("preserves an explicit null response in an acknowledged action", async () => {
    const ha = await serve({}, { call_service: result({ response: null }) });
    const { run, output } = await previewThenExecute(["actions", "call", "weather.get_forecasts", "--return-response"], ha);
    expect(run.code, run.stdout).toBe(0);
    expect(output["outcome"]).toBe("executed_unverified");
    expect(output["details"]).toEqual({ response: null, readback: "no entity target" });
  });

  it.each([
    { name: "an admin-only refusal", error: { code: "unauthorized", message: "Unauthorized" } },
    { name: "an entity control refusal", error: { code: "home_assistant_error", message: "Unauthorized" } },
  ])("reports $name of call_service as FORBIDDEN", async ({ error }) => {
    const ha = await serve({}, { call_service: { frames: (id) => [{ id, type: "result", success: false, error }] } });
    const { run, output } = await previewThenExecute(["actions", "call", "script.ha_axi_probe"], ha);
    expect([run.code, errorOutput.parse(output).error.code]).toEqual([3, "FORBIDDEN"]);
    expect(journal()).toEqual(["intent", "failed"]);
  });

  it("reports a removed service as NOT_FOUND on dispatch and replay", async () => {
    const error = { code: "not_found", message: "Service script.ha_axi_probe not found." };
    const ha = await serve({}, { call_service: { frames: (id) => [{ id, type: "result", success: false, error }] } });
    const args = ["actions", "call", "script.ha_axi_probe"];
    const { confirm } = preview.parse(decode((await runCli(args, env(ha))).stdout));
    const execute = [...args, "--execute", "--confirm", confirm, "--request-id", "removed-service"];
    for (const run of [await runCli(execute, env(ha)), await runCli(execute, env(ha))]) {
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([5, "NOT_FOUND"]);
    }
    expect(calls(ha)).toHaveLength(1);
    expect(journal()).toEqual(["intent", "failed"]);
  });

  it.each(["homeassistant.restart", "HomeAssistant.Stop", "hassio.addon_stop"])("hard-denies %s before credentials or requests", async (name) => {
    const ha = await serve({});
    for (const flags of [[], ["--execute", "--confirm", `${String(Math.floor(Date.now() / 1000))}.${"0".repeat(64)}`]]) {
      const run = await runCli(["actions", "call", name, ...flags], env(ha, { HA_AXI_TOKEN: "" }));
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([4, "WRITE_DISABLED"]);
    }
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
  const written = { ...record.parse(loadFixture("synthetic-state-set.json")), attributes: { friendly_name: "Temperature" } };
  const existing = { ...written, state: "old", attributes: { friendly_name: "Old name", access_token: CANARY } };
  const url = `/api/states/${TEMP}`;
  const args = ["states", "set", TEMP, "ok", "--stdin"];
  const input = JSON.stringify(written.attributes);

  async function serveState(readback: Reply): Promise<FakeHa> {
    const routes: Record<string, Reply> = {
      [`GET ${url}`]: { json: existing },
      [`POST ${url}`]: {
        get json() {
          routes[`GET ${url}`] = readback;
          return written;
        },
      },
    };
    return await serve(routes);
  }

  it("previews with no POST, then posts the state and attributes and reads back the entity", async () => {
    const ha = await serveState({ json: written });
    const first = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true" }), input);
    const requests = () => ha.requests.map(({ method, url, body }) => [
      method, url, body.length === 0 ? null : record.parse(JSON.parse(body.toString("utf8"))),
    ]);
    expect(requests()).toEqual([["GET", url, null]]);
    expect(decode(first.stdout)).toMatchObject({
      changes: {
        before: { state: "old", attributes: { friendly_name: "Old name", access_token: "[REDACTED]" } },
        after: { state: "ok", attributes: { friendly_name: "Temperature" } },
      },
    });
    const { confirm } = preview.parse(decode(first.stdout));
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha), input);
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ outcome: "executed_verified", grantId: "states.set", target: TEMP, details: { state: "ok" } });
    expect(requests()).toEqual([
      ["GET", url, null],
      ["GET", url, null],
      ["POST", url, { state: "ok", attributes: { friendly_name: "Temperature" } }],
      ["GET", url, null],
    ]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("refuses a state longer than 255 characters before credentials or requests", async () => {
    const ha = await serve({});
    for (const flags of [[], ["--execute", "--confirm", `${String(Math.floor(Date.now() / 1000))}.${"0".repeat(64)}`]]) {
      const run = await runCli(["states", "set", TEMP, "x".repeat(256), ...flags], env(ha, { HA_AXI_TOKEN: "" }));
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([2, "INVALID_ARGUMENT"]);
    }
    expect(ha.requests).toEqual([]);
  });

  it("previews a state of 255 characters counted as code points", async () => {
    const ha = await serve({ [`GET ${url}`]: ENTITY_NOT_FOUND });
    const value = "\u{1F600}".repeat(255);
    const run = await runCli(["states", "set", TEMP, value], env(ha));
    expect(run.code, run.stdout).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ outcome: "preview", changes: { after: { state: value } } });
  });

  it("warns when writing without attributes clears existing attributes", async () => {
    const ha = await serve({ [`GET ${url}`]: { json: existing } });
    const run = await runCli(["states", "set", TEMP, "ok"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject({
      changes: { after: { state: "ok", attributes: {} }, warning: "Home Assistant will clear the entity's existing attributes" },
    });
  });

  it.each([["-0", "0"], ["0", "-0.0"]])("verifies submitted %s against observed %s in nested attributes", async (sent, observed) => {
    const body = JSON.stringify({ ...written, attributes: { offsets: [{ value: 0 }] } }).replace('"value":0', `"value":${observed}`);
    const ha = await serveState({ text: body });
    const { run, output } = await previewThenExecute(args, ha, `{"offsets":[{"value":${sent}}]}`);
    expect(run.code, run.stdout).toBe(0);
    expect(output["outcome"]).toBe("executed_verified");
    expect(ha.requests.find(({ method }) => method === "POST")?.body.toString("utf8")).toBe('{"state":"ok","attributes":{"offsets":[{"value":0}]}}');
  });

  it.each([
    ["a different attribute value", { json: { ...written, attributes: { friendly_name: "Different name" } } }],
    ["a missing entity", ENTITY_NOT_FOUND],
    ["an attribute that survived the replacement", { json: { ...written, attributes: { ...written.attributes, icon: "mdi:thermometer" } } }],
  ])("reports READBACK_MISMATCH for %s after dispatch", async (_case, readback: Reply) => {
    const ha = await serveState(readback);
    const { run, output } = await previewThenExecute(args, ha, input);
    expect([run.code, errorOutput.parse(output).error.code]).toEqual([6, "READBACK_MISMATCH"]);
    expect(journal()).toEqual(["intent", "executed_mismatch"]);
  });

  it("reports a route 404 after a state write as unverified", async () => {
    const ha = await serveState(ROUTE_NOT_FOUND);
    const { run, output } = await previewThenExecute(args, ha, input);
    expect(run.code).toBe(0);
    expect(output["outcome"]).toBe("executed_unverified");
    expect(record.parse(output["details"])["readback"]).toContain("UPSTREAM_ERROR");
    expect(journal()).toEqual(["intent", "executed_unverified"]);
  });
});

describe("AC-028 events fire", () => {
  it.each([
    { eventType: "ha_axi_probe_event", path: "/api/events/ha_axi_probe_event", reply: loadFixture("synthetic-event-fire.json") },
    { eventType: "garden/watering #1", path: "/api/events/garden%2Fwatering%20%231", reply: { message: "Event garden/watering #1 fired." } },
  ])("posts $eventType once and reports executed_unverified without a state readback", async ({ eventType, path, reply }) => {
    const ha = await serve({ [`POST ${path}`]: { json: reply } });
    const { run, output } = await previewThenExecute(["events", "fire", eventType, "--stdin"], ha, '{"\\ud83d\\ude00":"\\ud83d\\ude00"}');
    expect(run.code).toBe(0);
    expect(output).toMatchObject({ outcome: "executed_unverified", target: eventType, details: { message: `Event ${eventType} fired.` } });
    expect(ha.requests.map((request) => [request.method, request.url, request.body.toString("utf8")])).toEqual([
      ["POST", path, '{"😀":"😀"}'],
    ]);
    expect(journal()).toEqual(["intent", "executed_unverified"]);
  });

  it.each([".", ".."])("rejects event name %s before creating a path", async (eventType) => {
    const ha = await serve({});
    const run = await runCli(["events", "fire", eventType], env(ha));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([2, "INVALID_ARGUMENT"]);
    expect(ha.requests).toEqual([]);
  });

  it.each(["*", "homeassistant_close", "state_changed", "state_reported", "logging_changed", "device_registry_updated"])("refuses reserved event %s before credentials or requests", async (eventType) => {
    const ha = await serve({});
    const args = ["events", "fire", eventType];
    for (const flags of [[], ["--execute"]]) {
      const run = await runCli([...args, ...flags], env(ha, { HA_AXI_TOKEN: "" }));
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([4, "WRITE_DISABLED"]);
    }
    expect(ha.requests).toEqual([]);
  });
});

it.each([
  { args: ["states", "set", TEMP, "ok"], input: '{"nested":["\\ud800"]}' },
  { args: ["actions", "call", "script.probe"], input: '{"data":{"nested":{"\\udc00":"value"}}}' },
  { args: ["events", "fire", "garden_watered"], input: '{"nested":["\\udc00"]}' },
])("refuses unpaired surrogates before resolving credentials for $args", async ({ args, input }) => {
  const ha = await serve({});
  const path = join(home, "payload.json");
  writeFileSync(path, input, { mode: 0o600 });
  for (const inputFlags of [["--stdin"], ["--payload-file", path, "--execute"]]) {
    const run = await runCli([...args, ...inputFlags], env(ha, { HA_AXI_TOKEN: "" }), inputFlags.includes("--stdin") ? input : undefined);
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([2, "INVALID_ARGUMENT"]);
  }
  expect([ha.requests, ha.messages, journal()]).toEqual([[], [], []]);
});

it.each([
  { args: ["states", "set", TEMP, "ok"], input: '{"nested":[1e400]}' },
  { args: ["actions", "call", "script.probe"], input: '{"data":{"nested":[-1e400]}}' },
  { args: ["events", "fire", "garden_watered"], input: '{"nested":[1e400]}' },
])("refuses non-finite numbers before a dedicated write preview ($args)", async ({ args, input }) => {
  const ha = await serve({});
  const run = await runCli([...args, "--stdin"], env(ha), input);
  expect([run.code, errorOutput.parse(decode(run.stdout)).error]).toEqual([
    2, { code: "INVALID_ARGUMENT", message: "--stdin must contain only finite numbers" },
  ]);
  expect([ha.requests, journal()]).toEqual([[], []]);
});

it("refuses event data that loses integer precision before preview", async () => {
  const ha = await serve({});
  const run = await runCli(["events", "fire", "garden_watered", "--stdin"], env(ha), '{"timestamp":1796077200000000001}');
  expect([run.code, errorOutput.parse(decode(run.stdout)).error]).toEqual([
    2, { code: "INVALID_ARGUMENT", message: "--stdin contains a number that cannot be sent without rounding" },
  ]);
  expect([ha.requests, journal()]).toEqual([[], []]);
});

describe("AC-027 bare home summary", () => {
  it("summarizes the version, entity domains, active repairs and recent warnings with next steps", async () => {
    const [warning = {}] = SYSTEM_LOG;
    const error = { ...warning, level: "ERROR", count: 3, message: ["Update failed", "Retry failed"], timestamp: 1_796_077_200 };
    const info = { ...warning, level: "INFO", message: ["Started"], timestamp: 1_796_080_000 };
    const issue = { domain: "example", issue_id: "deprecated_yaml", severity: "warning", is_fixable: false, ignored: false };
    const light = (entity_id: string) => ({ entity_id, state: "on", attributes: {}, last_changed: "2026-11-30T19:00:00+00:00" });
    const ha = await serve(
      { "GET /api/config": { json: loadFixture("core-config.json") }, "GET /api/states": { json: [light("light.porch"), SUN, light("light.kitchen")] } },
      { "repairs/list_issues": result({ issues: [issue, { ...issue, issue_id: "old", ignored: true }] }), "system_log/list": result([warning, error, info]) },
    );
    const bare = await runCli([], env(ha));
    const run = await runCli(["--profile", "home"], env(ha));
    expect([bare.code, run.code]).toEqual([0, 0]);
    expect(decode(bare.stdout)).toEqual({ ...record.parse(decode(run.stdout)), help: [
      "Run `ha-axi states list --domain <domain>` to list a domain's entities",
      "Run `ha-axi repairs list` to see the active repair issues",
      "Run `ha-axi logs list --level warning` for every warning and error",
      "Run `ha-axi --help` to list every command",
    ] });
    expect(decode(run.stdout)).toEqual({
      homeAssistant: { version: "2026.11.3", state: "RUNNING", location: "Example Home" },
      entities: 3,
      domains: [{ domain: "light", count: 2 }, { domain: "sun", count: 1 }],
      activeRepairs: 1,
      warnings: 2,
      recentWarnings: [
        { level: "ERROR", source: "components/example/sensor.py:42", lastOccurred: "2026-11-30T22:20:00.000Z", messageSample: "Retry failed" },
        { level: "WARNING", source: "components/example/sensor.py:42", lastOccurred: "2026-11-30T21:20:00.123Z", messageSample: "Example warning message from integration" },
      ],
      help: [
        "Run `ha-axi states list --domain <domain> --profile=home` to list a domain's entities",
        "Run `ha-axi repairs list --profile=home` to see the active repair issues",
        "Run `ha-axi logs list --level warning --profile=home` for every warning and error",
        "Run `ha-axi --help` to list every command",
      ],
    });
  });
});
