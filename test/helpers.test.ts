import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";

const CANARY = "canary-helpers-token-3c9";
const TYPES = ["input_boolean", "input_number", "input_text", "input_select", "input_datetime", "input_button", "counter", "timer", "schedule"] as const;
const record = z.record(z.string(), z.unknown());
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string() });
const booleanFixture = z.object({ result: z.array(record) }).parse(loadFixture("helper-input-boolean.json")).result[0] ?? {};
const others = z.record(z.string(), z.object({ idKey: z.string(), record })).parse(loadFixture("synthetic-helpers-other.json"));
const samples: Record<string, Record<string, unknown>> = {
  input_boolean: booleanFixture,
  ...Object.fromEntries(Object.entries(others).map(([type, { record: sample }]) => [type, sample])),
};
const withoutId = (row: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(row).filter(([key, value]) => key !== "id" && value !== null));

let home = "";
let fake: FakeHa | undefined;
let store: Record<string, Record<string, unknown>[]> = {};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-helpers-"));
  store = {};
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

const ok = (id: number, result: unknown) => ({ id, type: "result", success: true, result });
const incoming = (): Record<string, unknown> => withoutKeys(record.parse(fake?.messages.at(-1)), ["id", "type"]);
const withoutKeys = (row: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
const slug = (name: unknown): string => String(name).toLowerCase().replaceAll(/[^a-z0-9]+/g, "_");

type Behavior = { readonly dropOnCreate?: string; readonly ignoreDelete?: boolean };

function replies(behavior: Behavior = {}): Record<string, WsReply> {
  return Object.fromEntries(TYPES.flatMap((type) => {
    const idKey = `${type}_id`;
    return [
      [`${type}/list`, { frames: (id: number) => [ok(id, store[type] ?? [])] }],
      [`${type}/create`, {
        frames: (id: number) => {
          const fields = withoutKeys(incoming(), behavior.dropOnCreate === undefined ? [] : [behavior.dropOnCreate]);
          const row = { id: slug(fields["name"]), ...fields };
          store[type] = [...(store[type] ?? []), row];
          return [ok(id, row)];
        },
      }],
      [`${type}/update`, {
        frames: (id: number) => {
          const fields = incoming();
          const row = { id: String(fields[idKey]), ...withoutKeys(fields, [idKey]) };
          store[type] = (store[type] ?? []).map((entry) => (entry["id"] === row.id ? row : entry));
          return [ok(id, row)];
        },
      }],
      [`${type}/delete`, {
        frames: (id: number) => {
          if (behavior.ignoreDelete !== true) store[type] = (store[type] ?? []).filter((entry) => entry["id"] !== incoming()[idKey]);
          return [ok(id, null)];
        },
      }],
    ];
  }));
}

async function serve(behavior: Behavior = {}, operations: readonly string[] = ["helpers.create", "helpers.update", "helpers.delete"]): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes: {}, ws: replies(behavior) });
  writeProfile(home, fake.origin, { allowWrites: true, operations });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) => isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });
const sends = (ha: FakeHa, suffix: string) => ha.messages.map((message) => withoutKeys(record.parse(message), ["id"])).filter(({ type }) => String(type).endsWith(suffix));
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

const apply = (args: readonly string[], ha: FakeHa, confirm: string, input?: string, extra: readonly string[] = []) =>
  runCli([...args, "--execute", "--confirm", confirm, ...extra], env(ha), input);

describe("helpers list", () => {
  it("lists all nine types in order with their IDs, names and icons, and filters by type", async () => {
    for (const type of TYPES) store[type] = [samples[type] ?? {}];
    const ha = await serve();
    const all = await runCli(["helpers", "list"], env(ha));
    expect(all.code).toBe(0);
    const decoded = record.parse(decode(all.stdout));
    expect(decoded["count"]).toBe(9);
    expect(z.array(record).parse(decoded["helpers"]).map(({ type, id }) => `${String(type)}:${String(id)}`)).toEqual([
      "input_boolean:ha_axi_probe_flag",
      "input_number:example_temp",
      "input_text:example_note",
      "input_select:example_mode",
      "input_datetime:example_alarm",
      "input_button:example_btn",
      "counter:example_cnt",
      "timer:example_timer",
      "schedule:example_sched",
    ]);
    expect(z.array(record).parse(decoded["helpers"])[0]).toEqual({ type: "input_boolean", id: "ha_axi_probe_flag", name: "ha_axi_probe_flag", icon: "mdi:test-tube" });
    expect(sends(ha, "/list").map(({ type }) => type)).toEqual(TYPES.map((type) => `${type}/list`));
    const one = await runCli(["helpers", "list", "--type", "counter"], env(ha));
    expect(decode(one.stdout)).toMatchObject({ count: 1, helpers: [{ type: "counter", id: "example_cnt", name: "Example Counter", icon: "mdi:counter" }] });
  });

  it("reports 0 results and refuses an unknown type", async () => {
    const ha = await serve();
    const empty = await runCli(["helpers", "list", "--type", "timer"], env(ha));
    expect([empty.code, decode(empty.stdout)]).toEqual([0, { count: 0, helpers: "0 results: no helpers of type timer" }]);
    const none = await runCli(["helpers", "list"], env(ha));
    expect(decode(none.stdout)).toEqual({ count: 0, helpers: "0 results: no helpers" });
    const refused = await runCli(["helpers", "list", "--type", "light"], env(ha, { HA_AXI_TOKEN: "" }));
    expect([refused.code, failure(refused.stdout).code]).toEqual([2, "INVALID_ARGUMENT"]);
  });
});

describe("helpers lifecycle across all nine types", () => {
  it.each(TYPES)("creates, updates by read-modify-write, clears the icon and deletes %s", async (type) => {
    const sample = samples[type] ?? {};
    const input = JSON.stringify(withoutId(sample));
    const idKey = `${type}_id`;
    const ha = await serve();

    const createArgs = ["helpers", "create", type, "--stdin"];
    const made = await confirmFor(createArgs, ha, input);
    expect(made.output).toMatchObject({ grantId: "helpers.create", changes: { before: null, after: withoutId(sample) } });
    expect(sends(ha, "/create")).toEqual([]);
    const created = await apply(createArgs, ha, made.confirm, input);
    expect([created.code, decode(created.stdout)]).toMatchObject([0, { outcome: "executed_verified", details: { id: slug(sample["name"]) } }]);
    expect(sends(ha, "/create")).toEqual([{ type: `${type}/create`, ...withoutId(sample) }]);

    const stored = store[type]?.[0] ?? {};
    const storedId = String(stored["id"]);
    const rename = JSON.stringify({ name: "Renamed" });
    const updateArgs = ["helpers", "update", type, storedId, "--stdin"];
    const renamed = await confirmFor(updateArgs, ha, rename);
    expect(renamed.output).toMatchObject({ grantId: "helpers.update", changes: { before: { name: sample["name"] }, after: { name: "Renamed" } } });
    expect(sends(ha, "/update")).toEqual([]);
    const updated = await apply(updateArgs, ha, renamed.confirm, rename);
    expect([updated.code, decode(updated.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "/update")).toEqual([{ type: `${type}/update`, [idKey]: storedId, ...withoutId(sample), name: "Renamed" }]);
    expect(store[type]?.[0]).toEqual({ id: storedId, ...withoutId(sample), name: "Renamed" });

    const clearArgs = ["helpers", "update", type, storedId, "--clear-icon"];
    const clearing = await confirmFor(clearArgs, ha);
    expect(clearing.output).toMatchObject({ changes: { before: { icon: sample["icon"] }, after: { icon: null } } });
    const cleared = await apply(clearArgs, ha, clearing.confirm);
    expect([cleared.code, decode(cleared.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "/update").at(-1)).toEqual({ type: `${type}/update`, [idKey]: storedId, ...withoutKeys(withoutId(sample), ["icon"]), name: "Renamed" });
    expect(store[type]?.[0]?.["icon"]).toBeUndefined();

    const deleteArgs = ["helpers", "delete", type, storedId];
    const gone = await confirmFor(deleteArgs, ha);
    expect(gone.output).toMatchObject({ grantId: "helpers.delete", changes: { before: { id: storedId }, after: null } });
    const removed = await apply(deleteArgs, ha, gone.confirm);
    expect([removed.code, decode(removed.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "/delete")).toEqual([{ type: `${type}/delete`, [idKey]: storedId }]);
    expect(store[type]).toEqual([]);
    expect(journal()).toEqual(["intent", "executed_verified", "intent", "executed_verified", "intent", "executed_verified", "intent", "executed_verified"]);
  }, 60_000);
});

describe("helpers update safety", () => {
  const sample = { id: "ha_axi_probe_flag", name: "ha_axi_probe_flag", icon: "mdi:test-tube", initial: true };
  const args = ["helpers", "update", "input_boolean", "ha_axi_probe_flag", "--stdin"];

  it("rejects a stale preview and sends nothing", async () => {
    store["input_boolean"] = [sample];
    const ha = await serve();
    const input = JSON.stringify({ name: "Flag" });
    const stale = await confirmFor(args, ha, input);
    store["input_boolean"] = [{ ...sample, icon: "mdi:edited-elsewhere" }];
    const refused = await apply(args, ha, stale.confirm, input);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(sends(ha, "/update")).toEqual([]);
  });

  it("clears an optional counter bound by leaving it out of the sent record and verifies its absence", async () => {
    store["counter"] = [samples["counter"] ?? {}];
    const ha = await serve();
    const counterArgs = ["helpers", "update", "counter", "example_cnt", "--clear-maximum"];
    const { confirm } = await confirmFor(counterArgs, ha);
    const run = await apply(counterArgs, ha, confirm);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "/update")).toEqual([{ type: "counter/update", counter_id: "example_cnt", ...withoutKeys(withoutId(samples["counter"] ?? {}), ["maximum"]) }]);
  });

  it("drops null fields from a stored record instead of sending them back", async () => {
    store["input_text"] = [samples["input_text"] ?? {}];
    const ha = await serve();
    const textArgs = ["helpers", "update", "input_text", "example_note", "--stdin"];
    const input = JSON.stringify({ name: "Note" });
    const { confirm } = await confirmFor(textArgs, ha, input);
    const run = await apply(textArgs, ha, confirm, input);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "/update")).toEqual([{ type: "input_text/update", input_text_id: "example_note", ...withoutId(samples["input_text"] ?? {}), name: "Note" }]);
  });

  it("rejects a confirmation issued for a different clear flag", async () => {
    store["input_boolean"] = [sample];
    const ha = await serve();
    const { confirm } = await confirmFor([...args.slice(0, 4), "--clear-icon"], ha);
    const refused = await apply([...args.slice(0, 4), "--clear-initial"], ha, confirm);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(sends(ha, "/update")).toEqual([]);
  });

  it("replays a retried request ID without sending the read-modify-write again", async () => {
    store["input_boolean"] = [sample];
    const ha = await serve();
    const input = JSON.stringify({ name: "Flag" });
    const { confirm } = await confirmFor(args, ha, input);
    const first = await apply(args, ha, confirm, input, ["--request-id", "retry-1"]);
    expect(first.code).toBe(0);
    const again = await apply(args, ha, confirm, input, ["--request-id", "retry-1"]);
    expect([again.code, decode(again.stdout)]).toMatchObject([0, { outcome: "executed_verified", replayed: true }]);
    expect(sends(ha, "/update")).toHaveLength(1);
  });

  it("reports READBACK_MISMATCH when Home Assistant keeps a cleared field", async () => {
    store["input_boolean"] = [sample];
    const ha = await serve();
    fake = ha;
    const keep = replies();
    const lying = await startFakeHa({ token: CANARY, routes: {}, ws: { ...keep, "input_boolean/update": { frames: (id) => [ok(id, sample)] } } });
    await fake.close();
    fake = lying;
    writeProfile(home, lying.origin, { allowWrites: true, operations: ["helpers.update"] });
    const clearArgs = [...args.slice(0, 4), "--clear-icon"];
    const { confirm } = await confirmFor(clearArgs, lying);
    const run = await apply(clearArgs, lying, confirm);
    expect([run.code, failure(run.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    expect(journal()).toEqual(["intent", "executed_mismatch"]);
  });

  it("reports READBACK_MISMATCH when a created helper lacks a requested field and when a deleted helper remains", async () => {
    const dropping = await serve({ dropOnCreate: "icon" });
    const input = JSON.stringify({ name: "Flag", icon: "mdi:flag" });
    const createArgs = ["helpers", "create", "input_boolean", "--stdin"];
    const made = await confirmFor(createArgs, dropping, input);
    const created = await apply(createArgs, dropping, made.confirm, input);
    expect([created.code, failure(created.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    await dropping.close();
    const stubborn = await serve({ ignoreDelete: true });
    const deleteArgs = ["helpers", "delete", "input_boolean", "flag"];
    const gone = await confirmFor(deleteArgs, stubborn);
    const removed = await apply(deleteArgs, stubborn, gone.confirm);
    expect([removed.code, failure(removed.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
  });

  it("refuses a delete without its grant and returns NOT_FOUND for an unknown helper", async () => {
    store["input_boolean"] = [sample];
    const ha = await serve({}, ["helpers.update"]);
    const deleteArgs = ["helpers", "delete", "input_boolean", "ha_axi_probe_flag"];
    const { confirm } = await confirmFor(deleteArgs, ha);
    const refused = await apply(deleteArgs, ha, confirm);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "WRITE_DISABLED"]);
    expect(sends(ha, "/delete")).toEqual([]);
    const missing = await runCli(["helpers", "update", "input_boolean", "missing", "--clear-icon"], env(ha));
    expect([missing.code, failure(missing.stdout).code]).toEqual([5, "NOT_FOUND"]);
  });

  it.each([
    { name: "an unknown type", args: ["create", "light", "--stdin"], input: { name: "x" }, message: "<type> must be one of input_boolean, input_number, input_text, input_select, input_datetime, input_button, counter, timer, schedule" },
    { name: "an unknown field", args: ["create", "input_boolean", "--stdin"], input: { name: "x", color: "red" }, message: "ha-axi helpers create input_boolean accepts only name, icon, initial: Unrecognized key: \"color\"" },
    { name: "a create without its required fields", args: ["create", "input_number", "--stdin"], input: { name: "x" }, message: undefined },
    { name: "an empty options list", args: ["create", "input_select", "--stdin"], input: { name: "x", options: [] }, message: undefined },
    { name: "an empty update", args: ["update", "input_boolean", "flag", "--stdin"], input: {}, message: "Pass at least one field to change with --payload-file <path> or --stdin, or a --clear-<field> flag" },
    { name: "a clear flag the type lacks", args: ["update", "input_button", "press", "--clear-initial"], input: {}, message: "--clear-initial is not available for input_button; clearable fields: icon" },
    { name: "a timer setting Home Assistant defaults when omitted", args: ["update", "timer", "tea", "--clear-restore"], input: {}, message: "--clear-restore is not available for timer; clearable fields: icon" },
    { name: "a counter step Home Assistant defaults when omitted", args: ["update", "counter", "cnt", "--clear-step"], input: {}, message: "--clear-step is not available for counter; clearable fields: icon, minimum, maximum" },
    { name: "a required field cleared", args: ["update", "input_number", "temp", "--clear-name"], input: {}, message: "--clear-name is not available for input_number; clearable fields: icon, initial, unit_of_measurement" },
    { name: "a field both set and cleared", args: ["update", "input_boolean", "flag", "--stdin", "--clear-icon"], input: { icon: "mdi:flag" }, message: "icon is both set in the payload and cleared with --clear-icon" },
    { name: "a bad ID", args: ["delete", "input_boolean", "../x"], input: {}, message: "<id> must look like example_flag (lowercase letters, digits and underscores)" },
    { name: "an unknown flag", args: ["delete", "input_boolean", "flag", "--force"], input: {}, message: "Unknown flag --force" },
  ])("refuses $name before credentials or requests", async ({ args: given, input, message }) => {
    const ha = await serve();
    const run = await runCli(["helpers", ...given], env(ha, { HA_AXI_TOKEN: "" }), JSON.stringify(input));
    expect([run.code, failure(run.stdout).code]).toEqual([2, "INVALID_ARGUMENT"]);
    if (message !== undefined) expect(failure(run.stdout).message).toBe(message);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});
