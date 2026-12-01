import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";

const CANARY = "canary-automations-token-7d1";
const ID = "1700000000001";
const URL = `/api/config/automation/config/${ID}`;
const record = z.record(z.string(), z.unknown());
const CONFIG = record.parse(loadFixture("automation-config.json"));
const WRITE_OK = { json: loadFixture("automation-write-ok.json") };
const GONE = { status: 404, json: loadFixture("rest-404-resource.json") };
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).optional() });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string() });
const automation = (entity: string, attributes: Record<string, unknown>) => ({
  entity_id: entity,
  state: "on",
  attributes,
  last_changed: "2026-11-30T19:00:00+00:00",
});
const UI = automation("automation.example_automation", { id: ID, friendly_name: "Example Automation", last_triggered: "2026-11-30T19:00:00+00:00" });
const YAML_WITH_ID = automation("automation.yaml_lights", { id: "yaml_lights", friendly_name: "YAML lights", last_triggered: null });
const YAML_NO_ID = automation("automation.legacy", { friendly_name: "Legacy" });
const STATES = { json: [YAML_WITH_ID, automation("light.porch", { id: "not_an_automation" }), YAML_NO_ID, UI] };
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-automations-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(routes: Record<string, Reply>, ws: Readonly<Record<string, WsReply>> = {}): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes, ws });
  writeProfile(home, fake.origin, { allowWrites: true, operations: ["automations.write", "automations.delete"] });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });
const requests = (ha: FakeHa) => ha.requests.map(({ method, url, body }) => [method, url, body.length === 0 ? null : record.parse(JSON.parse(body.toString("utf8")))]);
const journal = (): string[] =>
  existsSync(writeLog(home))
    ? readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line !== "").map((line) => {
        const entry = record.parse(JSON.parse(line));
        return String(entry["outcome"] ?? entry["kind"]);
      })
    : [];
const failure = (stdout: string) => errorOutput.parse(decode(stdout)).error;

async function confirmFor(args: readonly string[], ha: FakeHa, input?: string) {
  const run = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true" }), input);
  expect(run.code).toBe(0);
  const output = record.parse(decode(run.stdout));
  return { output, confirm: preview.parse(output).confirm };
}

describe("AC-012 automations reads", () => {
  it("lists automations from the state machine with their config IDs", async () => {
    const ha = await serve({ "GET /api/states": STATES });
    const run = await runCli(["automations", "list"], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, {
      count: 3,
      automations: [
        { entity_id: "automation.example_automation", id: ID, name: "Example Automation", state: "on", last_triggered: "2026-11-30T19:00:00+00:00" },
        { entity_id: "automation.legacy", id: null, name: "Legacy", state: "on", last_triggered: null },
        { entity_id: "automation.yaml_lights", id: "yaml_lights", name: "YAML lights", state: "on", last_triggered: null },
      ],
      help: ["Run `ha-axi automations get <id>` for one automation's config; an automation with a null id is defined in YAML"],
    }]);
  });

  it("reports an empty automation list", async () => {
    const ha = await serve({ "GET /api/states": { json: [automation("light.porch", {})] } });
    const run = await runCli(["automations", "list"], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, { count: 0, automations: "0 results: no automations" }]);
  });

  it("gets a UI automation's stored config with plural keys", async () => {
    const ha = await serve({ [`GET ${URL}`]: { json: CONFIG } });
    const run = await runCli(["automations", "get", ID, "--profile", "home"], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, {
      id: ID,
      config: CONFIG,
      help: [`Run \`ha-axi automations traces ${ID} --profile=home\` to see its recent runs`],
    }]);
    expect(requests(ha)).toEqual([["GET", URL, null]]);
  });

  it("redacts webhook IDs in stored configs", async () => {
    const config = { ...CONFIG, triggers: [{ trigger: "webhook", webhook_id: "test-webhook-canary" }] };
    const ha = await serve({ [`GET ${URL}`]: { json: config } });
    const run = await runCli(["automations", "get", ID], env(ha));
    expect([run.code, decode(run.stdout)]).toMatchObject([0, {
      config: { triggers: [{ trigger: "webhook", webhook_id: "[REDACTED]" }] },
    }]);
  });

  it.each([
    { name: "a YAML automation for get", args: ["get", "yaml_lights"], code: "NOT_EDITABLE", message: "Automation yaml_lights (automation.yaml_lights) is defined in YAML, so Home Assistant cannot read or change its config through the API" },
    { name: "a YAML automation for delete", args: ["delete", "yaml_lights"], code: "NOT_EDITABLE", message: "Automation yaml_lights (automation.yaml_lights) is defined in YAML, so Home Assistant cannot read or change its config through the API" },
    { name: "an unknown ID", args: ["get", "missing_id"], code: "NOT_FOUND", message: "Automation missing_id was not found" },
  ])("maps a missing stored config to $code for $name", async ({ args, code, message }) => {
    const ha = await serve({ "GET /api/config/automation/config/*": GONE, "GET /api/states": STATES });
    const run = await runCli(["automations", ...args], env(ha));
    expect([run.code, failure(run.stdout)]).toEqual([5, { code, message }]);
    expect(ha.requests.map(({ method }) => method)).toEqual(["GET", "GET"]);
  });

  it("reports a route 404 as an upstream failure, not a missing automation", async () => {
    const ha = await serve({ [`GET ${URL}`]: { status: 404, text: "404: Not Found" } });
    const run = await runCli(["automations", "get", ID], env(ha));
    expect([run.code, failure(run.stdout).code]).toEqual([6, "UPSTREAM_ERROR"]);
  });

  it("lists an automation's traces and shows one run's steps", async () => {
    const frames = (name: string): WsReply => ({ frames: (id) => [{ ...record.parse(loadFixture(name)), id }] });
    const ha = await serve({}, { "trace/list": frames("trace-list-sample.json"), "trace/get": frames("trace-get-sample.json") });
    const runId = "01EXAMPLERUNID000000000001";
    const list = await runCli(["automations", "traces", ID], env(ha));
    expect([list.code, decode(list.stdout)]).toEqual([0, {
      count: 1,
      traces: [{ run_id: runId, start: "2026-11-30T19:00:00+00:00", script_execution: "finished", last_step: "action/0", error: null }],
      help: [`Run \`ha-axi automations trace-get ${ID} <run_id>\` for one run's steps`],
    }]);
    const get = await runCli(["automations", "trace-get", ID, runId], env(ha));
    expect([get.code, decode(get.stdout)]).toEqual([0, {
      run_id: runId,
      state: "stopped",
      script_execution: "finished",
      trigger: "state of binary_sensor.example_motion",
      last_step: "action/0",
      error: null,
      start: "2026-11-30T19:00:00+00:00",
      finish: "2026-11-30T19:00:01+00:00",
      steps: [{ path: "trigger/0", timestamp: "2026-11-30T19:00:00+00:00", error: null, result: null }],
    }]);
    const commands = ha.messages.filter((message) => record.parse(message)["type"] !== "auth");
    expect(commands).toEqual([
      { id: 1, type: "trace/list", domain: "automation", item_id: ID },
      { id: 1, type: "trace/get", domain: "automation", item_id: ID, run_id: runId },
    ]);
  });

  it("reports an automation without stored traces", async () => {
    const ha = await serve({}, { "trace/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] } });
    const run = await runCli(["automations", "traces", ID], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, { count: 0, traces: `0 results: no stored traces for automation ${ID}` }]);
  });

  it("interleaves repeated trace paths by execution time", async () => {
    const configId = "a".repeat(256);
    const runId = "saved-run";
    const a = "action/0/repeat/sequence/0";
    const b = "action/0/repeat/sequence/1";
    const first = { path: a, timestamp: "2026-11-30T19:00:00+00:00" };
    const second = { path: b, timestamp: "2026-11-30T19:00:00.500000+00:00" };
    const third = { path: a, timestamp: "2026-11-30T19:00:01+00:00" };
    const fourth = { path: b, timestamp: "2026-11-30T19:00:02+00:00" };
    const result = {
      run_id: runId,
      state: "stopped",
      script_execution: "finished",
      last_step: b,
      timestamp: { start: first.timestamp, finish: fourth.timestamp },
      trace: { [a]: [first, third], [b]: [second, fourth] },
    };
    const ha = await serve({}, { "trace/get": { frames: (id) => [{ id, type: "result", success: true, result }] } });
    const run = await runCli(["automations", "trace-get", configId, runId], env(ha));
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { run_id: runId, steps: [first, second, third, fourth] }]);
    expect(ha.messages).toContainEqual({ id: 1, type: "trace/get", domain: "automation", item_id: configId, run_id: runId });
  });
});

describe("AC-013 automations writes", () => {
  const body = Object.fromEntries(Object.entries(CONFIG).filter(([key]) => key !== "id"));
  const input = JSON.stringify(body);

  it("previews a create without sending it, then creates the automation and reads it back", async () => {
    const routes: Record<string, Reply> = {
      [`GET ${URL}`]: GONE,
      "GET /api/states": { json: [] },
      [`POST ${URL}`]: {
        get json() {
          routes[`GET ${URL}`] = { json: CONFIG };
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(routes);
    const args = ["automations", "create", ID, "--stdin"];
    const { output, confirm } = await confirmFor(args, ha, input);
    expect(output).toMatchObject({ grantId: "automations.write", target: `automation ${ID}`, changes: { before: null, after: CONFIG } });
    expect(requests(ha)).toEqual([["GET", URL, null], ["GET", "/api/states", null]]);
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha), input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified", grantId: "automations.write", target: `automation ${ID}` }]);
    expect(requests(ha).slice(2)).toEqual([["GET", URL, null], ["GET", "/api/states", null], ["POST", URL, CONFIG], ["GET", URL, null]]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it.each([
    { name: "a stored automation", routes: { [`GET ${URL}`]: { json: CONFIG } } },
    { name: "a YAML automation with the same ID", routes: { [`GET ${URL}`]: GONE, "GET /api/states": { json: [automation("automation.yaml", { id: ID })] } } },
  ])("refuses to create over $name with ALREADY_EXISTS", async ({ routes }) => {
    const ha = await serve(routes);
    const run = await runCli(["automations", "create", ID, "--stdin"], env(ha), input);
    expect([run.code, failure(run.stdout)]).toEqual([5, { code: "ALREADY_EXISTS", message: `Automation ${ID} already exists; nothing was sent` }]);
    expect(ha.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("rejects an update whose preview is stale, then applies a fresh one with readback", async () => {
    const updated = { ...CONFIG, alias: "Renamed automation" };
    const routes: Record<string, Reply> = {
      [`GET ${URL}`]: { json: CONFIG },
      [`POST ${URL}`]: {
        get json() {
          routes[`GET ${URL}`] = { json: updated };
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(routes);
    const args = ["automations", "update", ID, "--stdin"];
    const updateInput = JSON.stringify({ ...body, alias: "Renamed automation" });
    const stale = await confirmFor(args, ha, updateInput);
    expect(stale.output).toMatchObject({ changes: { before: CONFIG, after: updated } });
    routes[`GET ${URL}`] = { json: { ...CONFIG, description: "Edited elsewhere" } };
    const refused = await runCli([...args, "--execute", "--confirm", stale.confirm], env(ha), updateInput);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(ha.requests.filter(({ method }) => method === "POST")).toEqual([]);
    routes[`GET ${URL}`] = { json: CONFIG };
    const fresh = await confirmFor(args, ha, updateInput);
    const run = await runCli([...args, "--execute", "--confirm", fresh.confirm], env(ha), updateInput);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(requests(ha).filter(([method]) => method === "POST")).toEqual([["POST", URL, updated]]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it.each([
    { name: "confirms the 404 absence", readback: GONE, exit: 0, outcome: "executed_verified" },
    { name: "reports READBACK_MISMATCH when the config remains", readback: { json: CONFIG }, exit: 6, outcome: "executed_mismatch" },
  ])("deletes an automation and $name", async ({ readback, exit, outcome }) => {
    const routes: Record<string, Reply> = {
      [`GET ${URL}`]: { json: CONFIG },
      [`DELETE ${URL}`]: {
        get json() {
          routes[`GET ${URL}`] = readback;
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(routes);
    const args = ["automations", "delete", ID];
    const { output, confirm } = await confirmFor(args, ha);
    expect(output).toMatchObject({ grantId: "automations.delete", changes: { before: CONFIG, after: null } });
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha));
    expect(run.code).toBe(exit);
    expect(requests(ha).slice(1)).toEqual([["GET", URL, null], ["DELETE", URL, null], ["GET", URL, null]]);
    expect(journal()).toEqual(["intent", outcome]);
  });

  it.each([
    { name: "a config ID with a path separator", args: ["create", "a/b", "--stdin"], input },
    { name: "a dot segment config ID", args: ["delete", ".."], input: "" },
    { name: "a payload id that differs from <id>", args: ["create", ID, "--stdin"], input: JSON.stringify({ ...body, id: "other" }) },
    { name: "a missing payload", args: ["update", ID], input: "" },
  ])("refuses $name before credentials or requests", async ({ args, input: stdin }) => {
    const ha = await serve({});
    const run = await runCli(["automations", ...args], env(ha, { HA_AXI_TOKEN: "" }), stdin);
    expect([run.code, failure(run.stdout).code]).toEqual([2, "INVALID_ARGUMENT"]);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});
