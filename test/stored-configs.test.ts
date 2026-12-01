import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";

const CANARY = "canary-stored-configs-token-4c9";
const record = z.record(z.string(), z.unknown());
const WRITE_OK = { json: loadFixture("automation-write-ok.json") };
const GONE = { status: 404, json: loadFixture("rest-404-resource.json") };
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).optional() });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string() });
const entity = (id: string, state: string, attributes: Record<string, unknown>) => ({
  entity_id: id,
  state,
  attributes,
  last_changed: "2026-11-30T19:00:00+00:00",
});

const KINDS = [
  {
    group: "scripts",
    noun: "script",
    label: "Script",
    id: "example_script",
    yamlId: "yaml_lights",
    yamlEntity: "script.yaml_lights",
    badIds: ["a/b", "..", "Example_Script"],
    config: record.parse(loadFixture("script-config.json")),
    stored: entity("script.example_script", "off", { friendly_name: "Example Script", last_triggered: "2026-11-30T19:00:00+00:00", mode: "single" }),
    yaml: entity("script.yaml_lights", "off", { friendly_name: "YAML lights", last_triggered: null, mode: "single" }),
    list: [
      { entity_id: "script.example_script", id: "example_script", name: "Example Script", state: "off", last_triggered: "2026-11-30T19:00:00+00:00" },
      { entity_id: "script.yaml_lights", id: "yaml_lights", name: "YAML lights", state: "off", last_triggered: null },
    ],
    listHelp: "a YAML script returns NOT_EDITABLE",
    mismatchedId: { id: "other" },
    idMessage: "A script config has no id; the ID is the <id> argument",
  },
  {
    group: "scenes",
    noun: "scene",
    label: "Scene",
    id: "ha_axi_probe_scene",
    yamlId: "yaml_evening",
    yamlEntity: "scene.yaml_evening",
    badIds: ["a/b", ".."],
    config: record.parse(loadFixture("synthetic-scene-config.json")),
    stored: entity("scene.example_scene", "unknown", { id: "ha_axi_probe_scene", friendly_name: "Example Scene" }),
    yaml: entity("scene.yaml_evening", "unknown", { id: "yaml_evening", friendly_name: "YAML evening" }),
    list: [
      { entity_id: "scene.example_scene", id: "ha_axi_probe_scene", name: "Example Scene", state: "unknown" },
      { entity_id: "scene.legacy", id: null, name: "Legacy", state: "unknown" },
      { entity_id: "scene.yaml_evening", id: "yaml_evening", name: "YAML evening", state: "unknown" },
    ],
    listHelp: "a scene with a null id is defined in YAML",
    mismatchedId: { id: "other" },
    idMessage: "The payload id must be omitted or equal <id> (ha_axi_probe_scene)",
  },
] as const;

let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-stored-configs-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(kind: (typeof KINDS)[number], routes: Record<string, Reply>): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes });
  writeProfile(home, fake.origin, { allowWrites: true, operations: [`${kind.group}.write`, `${kind.group}.delete`] });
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

describe.each(KINDS)("$group reads", (kind) => {
  const url = `/api/config/${kind.noun}/config/${kind.id}`;
  const states = { json: [kind.yaml, entity("light.porch", "on", { id: "not_a_config" }), ...(kind.noun === "scene" ? [entity("scene.legacy", "unknown", { friendly_name: "Legacy" })] : []), kind.stored] };

  it("lists the state machine's entries with their config IDs", async () => {
    const ha = await serve(kind, { "GET /api/states": states });
    const run = await runCli([kind.group, "list"], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, {
      count: kind.list.length,
      [kind.group]: kind.list,
      help: [`Run \`ha-axi ${kind.group} get <id>\` for one ${kind.noun}'s config; ${kind.listHelp}`],
    }]);
  });

  it("reports an empty list as 0 results", async () => {
    const ha = await serve(kind, { "GET /api/states": { json: [entity("light.porch", "on", {})] } });
    const run = await runCli([kind.group, "list"], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, { count: 0, [kind.group]: `0 results: no ${kind.group}` }]);
  });

  it("gets a stored config", async () => {
    const ha = await serve(kind, { [`GET ${url}`]: { json: kind.config } });
    const run = await runCli([kind.group, "get", kind.id], env(ha));
    expect([run.code, decode(run.stdout)]).toEqual([0, { id: kind.id, config: kind.config }]);
    expect(requests(ha)).toEqual([["GET", url, null]]);
  });

  it.each([
    { name: "a YAML entry for get", args: ["get", kind.yamlId], code: "NOT_EDITABLE", message: `${kind.label} ${kind.yamlId} (${kind.yamlEntity}) is defined in YAML, so Home Assistant cannot read or change its config through the API` },
    { name: "a YAML entry for delete", args: ["delete", kind.yamlId], code: "NOT_EDITABLE", message: `${kind.label} ${kind.yamlId} (${kind.yamlEntity}) is defined in YAML, so Home Assistant cannot read or change its config through the API` },
    { name: "an unknown ID", args: ["get", "missing_id"], code: "NOT_FOUND", message: `${kind.label} missing_id was not found` },
  ])("maps a missing stored config to $code for $name", async ({ args, code, message }) => {
    const ha = await serve(kind, { [`GET /api/config/${kind.noun}/config/*`]: GONE, "GET /api/states": states });
    const run = await runCli([kind.group, ...args], env(ha));
    expect([run.code, failure(run.stdout)]).toEqual([5, { code, message }]);
    expect(ha.requests.map(({ method }) => method)).toEqual(["GET", "GET"]);
  });

  it("reports a route 404 as an upstream failure, not a missing config", async () => {
    const ha = await serve(kind, { [`GET ${url}`]: { status: 404, text: "404: Not Found" } });
    const run = await runCli([kind.group, "get", kind.id], env(ha));
    expect([run.code, failure(run.stdout).code]).toEqual([6, "UPSTREAM_ERROR"]);
  });
});

describe.each(KINDS)("$group writes", (kind) => {
  const url = `/api/config/${kind.noun}/config/${kind.id}`;
  const sent = kind.config;
  const body = Object.fromEntries(Object.entries(kind.config).filter(([key]) => key !== "id"));
  const input = JSON.stringify(body);

  it("previews a create without sending it, then creates and reads it back", async () => {
    const routes: Record<string, Reply> = {
      [`GET ${url}`]: GONE,
      "GET /api/states": { json: [] },
      [`POST ${url}`]: {
        get json() {
          routes[`GET ${url}`] = { json: kind.config };
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(kind, routes);
    const args = [kind.group, "create", kind.id, "--stdin"];
    const { output, confirm } = await confirmFor(args, ha, input);
    expect(output).toMatchObject({ grantId: `${kind.group}.write`, target: `${kind.noun} ${kind.id}`, changes: { before: null, after: sent } });
    expect(requests(ha)).toEqual([["GET", url, null], ["GET", "/api/states", null]]);
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha), input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified", grantId: `${kind.group}.write`, target: `${kind.noun} ${kind.id}` }]);
    expect(requests(ha).slice(2)).toEqual([["GET", url, null], ["GET", "/api/states", null], ["POST", url, sent], ["GET", url, null]]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it.each([
    { name: "a stored config", routes: { [`GET ${url}`]: { json: kind.config } } },
    { name: "a YAML entry with the same ID", routes: { [`GET ${url}`]: GONE, "GET /api/states": { json: [kind.stored] } } },
  ])("refuses to create over $name with ALREADY_EXISTS", async ({ routes }) => {
    const ha = await serve(kind, routes);
    const run = await runCli([kind.group, "create", kind.id, "--stdin"], env(ha), input);
    expect([run.code, failure(run.stdout)]).toEqual([5, { code: "ALREADY_EXISTS", message: `${kind.label} ${kind.id} already exists; nothing was sent` }]);
    expect(ha.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("rejects an update whose preview is stale, then applies a fresh one with readback", async () => {
    const updated = { ...kind.config, description: "Renamed" };
    const routes: Record<string, Reply> = {
      [`GET ${url}`]: { json: kind.config },
      [`POST ${url}`]: {
        get json() {
          routes[`GET ${url}`] = { json: updated };
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(kind, routes);
    const args = [kind.group, "update", kind.id, "--stdin"];
    const updateInput = JSON.stringify({ ...body, description: "Renamed" });
    const stale = await confirmFor(args, ha, updateInput);
    expect(stale.output).toMatchObject({ changes: { before: kind.config, after: updated } });
    routes[`GET ${url}`] = { json: { ...kind.config, icon: "mdi:edited-elsewhere" } };
    const refused = await runCli([...args, "--execute", "--confirm", stale.confirm], env(ha), updateInput);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(ha.requests.filter(({ method }) => method === "POST")).toEqual([]);
    routes[`GET ${url}`] = { json: kind.config };
    const fresh = await confirmFor(args, ha, updateInput);
    const run = await runCli([...args, "--execute", "--confirm", fresh.confirm], env(ha), updateInput);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(requests(ha).filter(([method]) => method === "POST")).toEqual([["POST", url, updated]]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("reports READBACK_MISMATCH when the stored config differs from the request", async () => {
    const routes: Record<string, Reply> = {
      [`GET ${url}`]: { json: kind.config },
      [`POST ${url}`]: {
        get json() {
          routes[`GET ${url}`] = { json: { ...kind.config, description: "Altered by Home Assistant" } };
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(kind, routes);
    const args = [kind.group, "update", kind.id, "--stdin"];
    const { confirm } = await confirmFor(args, ha, input);
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha), input);
    expect([run.code, failure(run.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    expect(journal()).toEqual(["intent", "executed_mismatch"]);
  });

  it.each([
    { name: "confirms the 404 absence", readback: GONE, exit: 0, outcome: "executed_verified" },
    { name: "reports READBACK_MISMATCH when the config remains", readback: { json: kind.config }, exit: 6, outcome: "executed_mismatch" },
  ])("deletes a $noun and $name", async ({ readback, exit, outcome }) => {
    const routes: Record<string, Reply> = {
      [`GET ${url}`]: { json: kind.config },
      [`DELETE ${url}`]: {
        get json() {
          routes[`GET ${url}`] = readback;
          return WRITE_OK.json;
        },
      },
    };
    const ha = await serve(kind, routes);
    const args = [kind.group, "delete", kind.id];
    const { output, confirm } = await confirmFor(args, ha);
    expect(output).toMatchObject({ grantId: `${kind.group}.delete`, changes: { before: kind.config, after: null } });
    const run = await runCli([...args, "--execute", "--confirm", confirm], env(ha));
    expect(run.code).toBe(exit);
    expect(requests(ha).slice(1)).toEqual([["GET", url, null], ["DELETE", url, null], ["GET", url, null]]);
    expect(journal()).toEqual(["intent", outcome]);
  });

  it.each([
    ...kind.badIds.map((id) => ({ name: `the config ID ${id}`, args: ["delete", id], input: "", message: undefined })),
    { name: "a payload id that is not allowed", args: ["create", kind.id, "--stdin"], input: JSON.stringify({ ...body, ...kind.mismatchedId }), message: kind.idMessage },
    { name: "a missing payload", args: ["update", kind.id], input: "", message: `Pass the ${kind.noun} config as one JSON object with --payload-file <path> or --stdin` },
  ])("refuses $name before credentials or requests", async ({ args, input: stdin, message }) => {
    const ha = await serve(kind, {});
    const run = await runCli([kind.group, ...args], env(ha, { HA_AXI_TOKEN: "" }), stdin);
    expect([run.code, failure(run.stdout).code]).toEqual([2, "INVALID_ARGUMENT"]);
    if (message !== undefined) expect(failure(run.stdout).message).toBe(message);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});
