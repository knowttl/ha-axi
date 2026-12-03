import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";

const CANARY = "canary-registries-token-8d1";
const record = z.record(z.string(), z.unknown());
const envelope = z.object({ result: z.unknown() });
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).optional() });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string() });
const sampleEntity = z.array(record).parse(envelope.parse(loadFixture("registry-entity-sample.json")).result)[0] ?? {};
const labelCreated = record.parse(envelope.parse(loadFixture("label-create-result.json")).result);
const writes = z.object({ area_create: envelope, floor_create: envelope, entity_update: envelope, device_update: envelope }).parse(loadFixture("synthetic-registry-writes.json"));
const areaCreated = record.parse(writes.area_create.result);
const floorCreated = record.parse(writes.floor_create.result);

let home = "";
let compileCache = "";
let sharedFake: FakeHa | undefined;
const wsHandlers: Record<string, WsReply> = {};
let rows: Record<string, Record<string, unknown>[]> = {};

function resetWs(next: Readonly<Record<string, WsReply>> = {}): void {
  for (const key of Object.keys(wsHandlers)) Reflect.deleteProperty(wsHandlers, key);
  Object.assign(wsHandlers, next);
}

beforeAll(async () => {
  compileCache = mkdtempSync(join(tmpdir(), "ha-axi-compile-cache-"));
  sharedFake = await startFakeHa({ token: CANARY, routes: {}, ws: wsHandlers });
});

afterAll(async () => {
  await sharedFake?.close();
  sharedFake = undefined;
  rmSync(compileCache, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-registries-"));
  rows = {};
  resetWs();
  if (sharedFake !== undefined) {
    sharedFake.requests.length = 0;
    sharedFake.messages.length = 0;
  }
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const ok = (id: number, result: unknown) => ({ id, type: "result", success: true, result });
const listing = (name: string): WsReply => ({ frames: (id) => [ok(id, rows[name] ?? [])] });
const sends = (ha: FakeHa) => ha.messages.map((message) => record.parse(message)).filter(({ type }) => String(type).startsWith("config/")).map((message) => Object.fromEntries(Object.entries(message).filter(([key]) => key !== "id")));
const commands = (ha: FakeHa) => sends(ha).map(({ type }) => String(type));

function serve(ws: Record<string, WsReply>, operations: readonly string[] = ["registries.write", "registries.delete"]): Promise<FakeHa> {
  if (sharedFake === undefined) throw new Error("FakeHa not initialized");
  resetWs(ws);
  sharedFake.requests.length = 0;
  sharedFake.messages.length = 0;
  writeProfile(home, sharedFake.origin, { allowWrites: true, operations });
  return Promise.resolve(sharedFake);
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, NODE_COMPILE_CACHE: compileCache, ...extra });
const journal = (): string[] =>
  existsSync(writeLog(home))
    ? readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line !== "").map((line) => {
        const entry = record.parse(JSON.parse(line));
        return String(entry["outcome"] ?? entry["kind"]);
      })
    : [];
const json = (text: string) => record.parse(JSON.parse(text));
const failure = (stdout: string) => errorOutput.parse(decode(stdout)).error;

async function confirmFor(args: readonly string[], ha: FakeHa, input?: string) {
  const run = await runCli(args, env(ha, { HA_AXI_READ_ONLY: "true" }), input);
  expect(run.code).toBe(0);
  const output = record.parse(decode(run.stdout));
  return { output, confirm: preview.parse(output).confirm };
}

const apply = (args: readonly string[], ha: FakeHa, confirm: string, input?: string) => runCli([...args, "--execute", "--confirm", confirm], env(ha), input);

describe("registries list", () => {
  const allEntities = [
    sampleEntity,
    { entity_id: "switch.fan", name: null, original_name: "Fan", area_id: null, device_id: "dev_fan", disabled_by: "user", hidden_by: null, labels: ["cooling", "holiday"] },
    { entity_id: "light.hall", name: "Hall", area_id: "hall", device_id: null, disabled_by: null, hidden_by: "user", labels: ["holiday"] },
  ];

  it.each([
    {
      args: ["entities", "list"],
      name: "entities",
      rows: allEntities,
      expected: {
        count: 3,
        entities: [
          { entity_id: "light.example_lamp", name: null, area_id: "living_room", labels: null, status: "enabled" },
          { entity_id: "light.hall", name: "Hall", area_id: "hall", labels: "holiday", status: "hidden" },
          { entity_id: "switch.fan", name: "Fan", area_id: null, labels: "cooling,holiday", status: "disabled" },
        ],
      },
    },
    { args: ["entities", "list", "--domain", "light", "--label", "holiday"], name: "entities", rows: allEntities, expected: { count: 1, entities: [{ entity_id: "light.hall", name: "Hall", area_id: "hall", labels: "holiday", status: "hidden" }] } },
    { args: ["entities", "list", "--area", "living_room"], name: "entities", rows: allEntities, expected: { count: 1, entities: [{ entity_id: "light.example_lamp", name: null, area_id: "living_room", labels: null, status: "enabled" }] } },
    { args: ["entities", "list", "--device", "dev_fan"], name: "entities", rows: allEntities, expected: { count: 1, entities: [{ entity_id: "switch.fan", name: "Fan", area_id: null, labels: "cooling,holiday", status: "disabled" }] } },
    {
      args: ["devices", "list", "--manufacturer", "Acme"],
      name: "devices",
      rows: [
        { id: "dev_b", name: "Strip", name_by_user: "Shelf strip", area_id: "hall", manufacturer: "Acme", model: "S1", labels: ["holiday"] },
        { id: "dev_a", name: "Lamp", name_by_user: null, area_id: null, manufacturer: "Other", model: "L9", labels: [] },
      ],
      expected: { count: 1, devices: [{ id: "dev_b", name: "Shelf strip", area_id: "hall", manufacturer: "Acme", model: "S1" }] },
    },
    {
      args: ["devices", "list", "--area", "hall", "--label", "holiday"],
      name: "devices",
      rows: [{ id: "dev_b", name: "Strip", area_id: "hall", manufacturer: "Acme", model: "S1", labels: ["holiday"] }, { id: "dev_c", name: "Plug", area_id: "hall", labels: [] }],
      expected: { count: 1, devices: [{ id: "dev_b", name: "Strip", area_id: "hall", manufacturer: "Acme", model: "S1" }] },
    },
    {
      args: ["areas", "list", "--floor", "main_floor"],
      name: "areas",
      rows: [
        { area_id: "living_room", name: "Living Room", floor_id: "main_floor", icon: null, labels: ["holiday"], aliases: [] },
        { area_id: "garage", name: "Garage", floor_id: null, icon: null, labels: [], aliases: [] },
      ],
      expected: { count: 1, areas: [{ area_id: "living_room", name: "Living Room", floor_id: "main_floor", labels: "holiday" }] },
    },
    { args: ["floors", "list"], name: "floors", rows: [floorCreated, { floor_id: "basement", name: "Basement", level: -1, icon: null, aliases: [] }], expected: { count: 2, floors: [{ floor_id: "basement", name: "Basement", level: -1 }, { floor_id: "ha_axi_probe_floor", name: "ha_axi_probe_floor", level: 1 }] } },
    { args: ["labels", "list"], name: "labels", rows: [labelCreated], expected: { count: 1, labels: [{ label_id: "ha_axi_probe_label", name: "ha_axi_probe_label", color: "blue", description: "Temporary probe label" }] } },
  ])("lists $args", async ({ args, name, rows: registry, expected }) => {
    const type = `config/${name === "entities" ? "entity" : name.slice(0, -1)}_registry/list`;
    rows[type] = registry;
    const ha = await serve({ [type]: listing(type) });
    const run = await runCli(["registries", ...args], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject(expected);
    expect(commands(ha)).toEqual([type]);
  });

  it("reports an empty filtered list as 0 results and refuses a filter the registry lacks", async () => {
    rows["config/label_registry/list"] = [labelCreated];
    const ha = await serve({ "config/label_registry/list": listing("config/label_registry/list"), "config/area_registry/list": listing("config/area_registry/list") });
    const empty = await runCli(["registries", "areas", "list", "--label", "none"], env(ha));
    expect([empty.code, decode(empty.stdout)]).toEqual([0, { count: 0, areas: "0 results: no areas matching --label none" }]);
    const refused = await runCli(["registries", "labels", "list", "--area", "hall"], env(ha, { HA_AXI_TOKEN: "" }));
    expect([refused.code, failure(refused.stdout)]).toEqual([2, { code: "INVALID_ARGUMENT", message: "Unknown flag --area" }]);
    expect(commands(ha)).toEqual(["config/area_registry/list"]);
  });
});

describe("registries label, area and floor writes", () => {
  it("previews a label create without sending it, then creates it and reads it back", async () => {
    const type = "config/label_registry";
    const ha = await serve({
      [`${type}/list`]: listing(`${type}/list`),
      [`${type}/create`]: { frames: (id) => { rows[`${type}/list`] = [labelCreated]; return [ok(id, labelCreated)]; } },
    });
    const input = JSON.stringify({ name: "ha_axi_probe_label", description: "Temporary probe label", color: "blue" });
    const args = ["registries", "labels", "create", "--stdin"];
    const { output, confirm } = await confirmFor(args, ha, input);
    expect(output).toMatchObject({ grantId: "registries.write", target: "label ha_axi_probe_label", changes: { before: null, after: json(input) } });
    expect(commands(ha)).toEqual([`${type}/list`]);
    const run = await apply(args, ha, confirm, input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified", details: { label_id: "ha_axi_probe_label" } }]);
    expect(sends(ha).slice(1)).toEqual([{ type: `${type}/list` }, { type: `${type}/create`, ...json(input) }, { type: `${type}/list` }]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("refuses to create a label whose name is already in use", async () => {
    rows["config/label_registry/list"] = [labelCreated];
    const ha = await serve({ "config/label_registry/list": listing("config/label_registry/list") });
    const run = await runCli(["registries", "labels", "create", "--stdin"], env(ha), JSON.stringify({ name: "HA_AXI_PROBE_LABEL" }));
    expect([run.code, failure(run.stdout).code]).toEqual([5, "ALREADY_EXISTS"]);
    expect(commands(ha)).toEqual(["config/label_registry/list"]);
  });

  it("rejects a label update whose preview is stale", async () => {
    const type = "config/label_registry";
    const updated = { ...labelCreated, description: "Updated temporary probe label" };
    rows[`${type}/list`] = [labelCreated];
    const ha = await serve({
      [`${type}/list`]: listing(`${type}/list`),
      [`${type}/update`]: { frames: (id) => { rows[`${type}/list`] = [updated]; return [ok(id, updated)]; } },
    });
    const input = JSON.stringify({ description: "Updated temporary probe label" });
    const args = ["registries", "labels", "update", "ha_axi_probe_label", "--stdin"];
    const stale = await confirmFor(args, ha, input);
    expect(stale.output).toMatchObject({ changes: { before: { description: "Temporary probe label" }, after: { description: "Updated temporary probe label" } } });
    rows[`${type}/list`] = [{ ...labelCreated, description: "Edited elsewhere" }];
    const refused = await apply(args, ha, stale.confirm, input);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(commands(ha).filter((name) => name.endsWith("/update"))).toEqual([]);
  });

  it("applies a fresh label update and verifies readback", async () => {
    const type = "config/label_registry";
    const updated = { ...labelCreated, description: "Updated temporary probe label" };
    rows[`${type}/list`] = [labelCreated];
    const ha = await serve({
      [`${type}/list`]: listing(`${type}/list`),
      [`${type}/update`]: { frames: (id) => { rows[`${type}/list`] = [updated]; return [ok(id, updated)]; } },
    });
    const input = JSON.stringify({ description: "Updated temporary probe label" });
    const args = ["registries", "labels", "update", "ha_axi_probe_label", "--stdin"];
    const fresh = await confirmFor(args, ha, input);
    const run = await apply(args, ha, fresh.confirm, input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha).filter(({ type: name }) => name === `${type}/update`)).toEqual([{ type: `${type}/update`, label_id: "ha_axi_probe_label", description: "Updated temporary probe label" }]);
  });

  it("reports READBACK_MISMATCH when a label update does not persist", async () => {
    const type = "config/label_registry";
    const updated = { ...labelCreated, description: "Updated temporary probe label" };
    rows[`${type}/list`] = [labelCreated];
    const lying = await serve({ [`${type}/list`]: listing(`${type}/list`), [`${type}/update`]: { frames: (id) => [ok(id, updated)] } });
    const input = JSON.stringify({ description: "Updated temporary probe label" });
    const args = ["registries", "labels", "update", "ha_axi_probe_label", "--stdin"];
    const again = await confirmFor(args, lying, input);
    const mismatch = await apply(args, lying, again.confirm, input);
    expect([mismatch.code, failure(mismatch.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    expect(journal().slice(-2)).toEqual(["intent", "executed_mismatch"]);
  });

  it.each([
    { noun: "area", group: "areas", created: areaCreated, id: "ha_axi_probe_area", input: { name: "ha_axi_probe_area" } },
    { noun: "floor", group: "floors", created: floorCreated, id: "ha_axi_probe_floor", input: { name: "ha_axi_probe_floor", level: 1 } },
  ])("creates a $noun with its generated ID and verifies readback", async ({ noun, group, created, id, input }) => {
    const type = `config/${noun}_registry`;
    const ha = await serve({
      [`${type}/list`]: listing(`${type}/list`),
      [`${type}/create`]: { frames: (frame) => { rows[`${type}/list`] = [created]; return [ok(frame, created)]; } },
    });
    const createArgs = ["registries", group, "create", "--stdin"];
    const made = await confirmFor(createArgs, ha, JSON.stringify(input));
    const run = await apply(createArgs, ha, made.confirm, JSON.stringify(input));
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified", details: { [`${noun}_id`]: id } }]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it.each([
    { noun: "area", group: "areas", created: areaCreated, id: "ha_axi_probe_area" },
    { noun: "floor", group: "floors", created: floorCreated, id: "ha_axi_probe_floor" },
  ])("deletes a $noun with absence readback", async ({ noun, group, created, id }) => {
    const type = `config/${noun}_registry`;
    rows[`${type}/list`] = [created];
    const ha = await serve({
      [`${type}/list`]: listing(`${type}/list`),
      [`${type}/delete`]: { frames: (frame) => { rows[`${type}/list`] = []; return [ok(frame, null)]; } },
    });
    const deleteArgs = ["registries", group, "delete", id];
    const gone = await confirmFor(deleteArgs, ha);
    expect(gone.output).toMatchObject({ grantId: "registries.delete", changes: { before: created, after: null } });
    const removed = await apply(deleteArgs, ha, gone.confirm);
    expect([removed.code, decode(removed.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha).filter(({ type: name }) => name === `${type}/delete`)).toEqual([{ type: `${type}/delete`, [`${noun}_id`]: id }]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("reports READBACK_MISMATCH when a deleted label is still listed and WRITE_DISABLED without the delete grant", async () => {
    const type = "config/label_registry";
    rows[`${type}/list`] = [labelCreated];
    const ha = await serve({ [`${type}/list`]: listing(`${type}/list`), [`${type}/delete`]: { frames: (id) => [ok(id, null)] } }, ["registries.write"]);
    const args = ["registries", "labels", "delete", "ha_axi_probe_label"];
    const { confirm } = await confirmFor(args, ha);
    const refused = await apply(args, ha, confirm);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "WRITE_DISABLED"]);
    expect(commands(ha).filter((name) => name.endsWith("/delete"))).toEqual([]);
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["registries.delete"] });
    const run = await apply(args, ha, confirm);
    expect([run.code, failure(run.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
  });
});

describe("registries entity and device updates", () => {
  const entityList = (): Record<string, unknown>[] => rows["config/entity_registry/list"] ?? [];

  it("warns on disable and rename hazards in the preview and reads the renamed entity back", async () => {
    rows["config/entity_registry/list"] = [{ ...sampleEntity, entity_id: "input_boolean.ha_axi_probe_flag" }];
    const ha = await serve({
      "config/entity_registry/list": listing("config/entity_registry/list"),
      "config/entity_registry/update": {
        frames: (id) => {
          rows["config/entity_registry/list"] = entityList().map((entry) => ({ ...entry, entity_id: "input_boolean.ha_axi_probe_renamed", disabled_by: "user", area_id: "ha_axi_probe_area", labels: ["ha_axi_probe_label"] }));
          return [ok(id, record.parse(envelope.parse(writes.entity_update).result))];
        },
      },
    });
    const input = JSON.stringify({ area_id: "ha_axi_probe_area", labels: ["ha_axi_probe_label"], disabled_by: "user", new_entity_id: "input_boolean.ha_axi_probe_renamed" });
    const args = ["registries", "entities", "update", "input_boolean.ha_axi_probe_flag", "--stdin"];
    const { output, confirm } = await confirmFor(args, ha, input);
    expect(output).toMatchObject({
      grantId: "registries.write",
      changes: {
        before: { area_id: "living_room", labels: [], disabled_by: null, new_entity_id: "input_boolean.ha_axi_probe_flag" },
        warnings: [
          "Disabling removes the entity from the state machine, so automations, scripts and dashboards that use it stop working until it is enabled again",
          "Renaming does not update automations, scripts, scenes, dashboards or templates that use the old entity ID",
        ],
      },
    });
    const run = await apply(args, ha, confirm, input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha).filter(({ type }) => type === "config/entity_registry/update")).toEqual([{ type: "config/entity_registry/update", entity_id: "input_boolean.ha_axi_probe_flag", ...json(input) }]);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it.each([
    { name: "an acknowledged no-op leaves the source entry and an existing destination", after: (source: Record<string, unknown>, other: Record<string, unknown>) => [source, other] },
    { name: "the destination belongs to a different registry entry", after: (source: Record<string, unknown>, other: Record<string, unknown>) => [{ ...other, entity_id: "light.porch_lamp" }, { ...source, id: "someone_else", entity_id: "light.unrelated" }] },
  ])("reports READBACK_MISMATCH for a rename when $name", async ({ after }) => {
    const source = { ...sampleEntity, id: "registry_entry_1" };
    const other = { ...sampleEntity, id: "registry_entry_2", entity_id: "light.porch_lamp" };
    rows["config/entity_registry/list"] = [source, other];
    const ha = await serve({
      "config/entity_registry/list": listing("config/entity_registry/list"),
      "config/entity_registry/update": { frames: (id) => { rows["config/entity_registry/list"] = after(source, other); return [ok(id, {})]; } },
    });
    const input = JSON.stringify({ new_entity_id: "light.porch_lamp" });
    const args = ["registries", "entities", "update", "light.example_lamp", "--stdin"];
    const { confirm } = await confirmFor(args, ha, input);
    const run = await apply(args, ha, confirm, input);
    expect([run.code, failure(run.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    expect(journal()).toEqual(["intent", "executed_mismatch"]);
  });

  it("verifies a rename that keeps the registry entry's stable ID, and compares repeated labels as a set", async () => {
    const source = { ...sampleEntity, id: "registry_entry_1", labels: [] };
    rows["config/entity_registry/list"] = [source];
    const ha = await serve({
      "config/entity_registry/list": listing("config/entity_registry/list"),
      "config/entity_registry/update": { frames: (id) => { rows["config/entity_registry/list"] = [{ ...source, entity_id: "light.porch_lamp", labels: ["holiday"] }]; return [ok(id, {})]; } },
    });
    const input = JSON.stringify({ new_entity_id: "light.porch_lamp", labels: ["holiday", "holiday"] });
    const args = ["registries", "entities", "update", "light.example_lamp", "--stdin"];
    const { confirm } = await confirmFor(args, ha, input);
    const run = await apply(args, ha, confirm, input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
  });

  it("updates a device and warns when disabling it", async () => {
    const device = { id: "01EXAMPLEDEVICE01", name: "Lamp", name_by_user: null, area_id: null, manufacturer: "Acme", model: "L1", disabled_by: null, labels: [] };
    const result = record.parse(envelope.parse(writes.device_update).result);
    rows["config/device_registry/list"] = [device];
    const ha = await serve({
      "config/device_registry/list": listing("config/device_registry/list"),
      "config/device_registry/update": { frames: (id) => { rows["config/device_registry/list"] = [{ ...device, area_id: "ha_axi_probe_area", labels: ["ha_axi_probe_label"], disabled_by: "user" }]; return [ok(id, result)]; } },
    });
    const input = JSON.stringify({ area_id: "ha_axi_probe_area", labels: ["ha_axi_probe_label"], disabled_by: "user" });
    const args = ["registries", "devices", "update", "01EXAMPLEDEVICE01", "--stdin"];
    const { output, confirm } = await confirmFor(args, ha, input);
    expect(output).toMatchObject({ changes: { warnings: ["Disabling a device also disables its entities, so automations, scripts and dashboards that use them stop working until it is enabled again"] } });
    const run = await apply(args, ha, confirm, input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha).filter(({ type }) => type === "config/device_registry/update")).toEqual([{ type: "config/device_registry/update", device_id: "01EXAMPLEDEVICE01", ...json(input) }]);
  });

  it("returns NOT_FOUND for an unknown entity", async () => {
    rows["config/entity_registry/list"] = [sampleEntity];
    const ha = await serve({ "config/entity_registry/list": listing("config/entity_registry/list") });
    const run = await runCli(["registries", "entities", "update", "light.missing", "--stdin"], env(ha), JSON.stringify({ name: "Lamp" }));
    expect([run.code, failure(run.stdout).code]).toEqual([5, "NOT_FOUND"]);
  });

  it.each([
    { name: "an unknown field", args: ["entities", "update", "light.porch", "--stdin"], input: { platform: "x" }, message: "ha-axi registries entities update accepts only area_id, labels, name, icon, disabled_by, hidden_by and new_entity_id: Unrecognized key: \"platform\"" },
    { name: "an empty update", args: ["devices", "update", "dev_1", "--stdin"], input: {}, message: "ha-axi registries devices update accepts only area_id, labels, name_by_user and disabled_by: Pass at least one field to change" },
    { name: "an invalid disabled_by", args: ["entities", "update", "light.porch", "--stdin"], input: { disabled_by: "integration" }, message: undefined },
    { name: "a create without a name", args: ["areas", "create", "--stdin"], input: { icon: "mdi:sofa" }, message: undefined },
    { name: "a bad entity ID", args: ["entities", "update", "Light.Porch", "--stdin"], input: { name: "x" }, message: "<entity_id> must look like light.porch" },
    { name: "a bad area ID", args: ["areas", "delete", "../x"], input: {}, message: "<area_id> must look like living_room" },
  ])("refuses $name before credentials or requests", async ({ args, input, message }) => {
    const ha = await serve({});
    const run = await runCli(["registries", ...args], env(ha, { HA_AXI_TOKEN: "" }), JSON.stringify(input));
    expect([run.code, failure(run.stdout).code]).toEqual([2, "INVALID_ARGUMENT"]);
    if (message !== undefined) expect(failure(run.stdout).message).toBe(message);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});
