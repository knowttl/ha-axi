import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, writeLog, writeProfile } from "./support/run.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();
const CANARY = "canary-dashboards-token-5d1";
const record = z.record(z.string(), z.unknown());
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string() });
const envelope = z.object({ result: record });
const strategyConfig = envelope.parse(loadFixture("dashboard-config-strategy.json")).result;
const viewsConfig = envelope.parse(loadFixture("dashboard-config-views.json")).result;
const GRANTS = ["dashboards.write", "dashboards.delete"];

let home = "";
let fake: FakeHa | undefined;
let rows: Record<string, unknown>[] = [];
let configs = new Map<string | null, Record<string, unknown>>();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-dashboards-"));
  rows = [];
  configs = new Map();
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

const ok = (id: number, result: unknown) => ({ id, type: "result", success: true, result });
const fail = (id: number, code: string, message: string) => ({ id, type: "result", success: false, error: { code, message } });
const withoutKeys = (row: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
const incoming = (): Record<string, unknown> => withoutKeys(record.parse(fake?.messages.at(-1)), ["id", "type"]);
const dashboard = (urlPath: string, extra: Record<string, unknown> = {}) => ({
  id: urlPath.replaceAll("-", "_"),
  url_path: urlPath,
  title: `Title ${urlPath}`,
  mode: "storage",
  show_in_sidebar: true,
  require_admin: false,
  ...extra,
});

type Behavior = { readonly dropOnCreate?: string; readonly ignoreDelete?: boolean; readonly ignoreSave?: boolean; readonly ignoreUpdate?: boolean };

function replies(behavior: Behavior = {}): Record<string, WsReply> {
  const key = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    "lovelace/dashboards/list": { frames: (id) => [ok(id, rows)] },
    "lovelace/resources": { frames: (id) => [ok(id, [{ id: "01EXAMPLERESOURCE01", type: "module", url: "/local/example-card/example-card.js?token=abc" }])] },
    "lovelace/config": {
      frames: (id) => {
        const { url_path: urlPath } = incoming();
        const config = configs.get(key(urlPath));
        if (config !== undefined) return [ok(id, config)];
        return [key(urlPath) === null || rows.some((row) => row["url_path"] === urlPath) ? fail(id, "config_not_found", "No config found.") : fail(id, "not_found", "Unknown config specified")];
      },
    },
    "lovelace/dashboards/create": {
      frames: (id) => {
        const fields = withoutKeys(incoming(), behavior.dropOnCreate === undefined ? [] : [behavior.dropOnCreate]);
        const row = { ...dashboard(String(fields["url_path"])), ...fields };
        rows = [...rows, row];
        return [ok(id, row)];
      },
    },
    "lovelace/dashboards/update": {
      frames: (id) => {
        const { dashboard_id: target, ...fields } = incoming();
        if (behavior.ignoreUpdate !== true) rows = rows.map((row) => (row["id"] === target ? { ...row, ...fields } : row));
        return [ok(id, rows.find((row) => row["id"] === target))];
      },
    },
    "lovelace/config/save": {
      frames: (id) => {
        const { url_path: urlPath, config } = incoming();
        if (behavior.ignoreSave !== true) configs.set(key(urlPath), record.parse(config));
        return [ok(id, null)];
      },
    },
    "lovelace/dashboards/delete": {
      frames: (id) => {
        if (behavior.ignoreDelete !== true) rows = rows.filter((row) => row["id"] !== incoming()["dashboard_id"]);
        return [ok(id, null)];
      },
    },
  };
}

async function serve(behavior: Behavior = {}, operations: readonly string[] = GRANTS): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes: {}, ws: replies(behavior) });
  writeProfile(home, fake.origin, { allowWrites: true, operations });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) => isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });
const sends = (ha: FakeHa, type: string) => ha.messages.map((message) => withoutKeys(record.parse(message), ["id"])).filter((message) => message["type"] === type);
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

describe("dashboards list, get and resources", () => {
  it("lists dashboards sorted by URL path and points at the default overview", async () => {
    rows = [dashboard("zeta-board"), dashboard("alpha-board", { icon: "mdi:view-dashboard" })];
    const ha = await serve();
    const run = await runCli(["dashboards", "list"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject({
      count: 2,
      dashboards: [
        { id: "alpha_board", url_path: "alpha-board", title: "Title alpha-board", mode: "storage" },
        { id: "zeta_board", url_path: "zeta-board", title: "Title zeta-board", mode: "storage" },
      ],
    });
    expect(sends(ha, "lovelace/dashboards/list")).toEqual([{ type: "lovelace/dashboards/list" }]);
    rows = [];
    const empty = await runCli(["dashboards", "list"], env(ha));
    expect(decode(empty.stdout)).toMatchObject({ count: 0, dashboards: "0 results: no dashboards" });
  });

  it("distinguishes a strategy default overview from a views dashboard", async () => {
    rows = [dashboard("probe-board")];
    configs.set(null, strategyConfig);
    configs.set("probe-board", viewsConfig);
    const ha = await serve();
    const overview = await runCli(["dashboards", "get"], env(ha));
    expect([overview.code, decode(overview.stdout)]).toEqual([0, { url_path: null, kind: "strategy", strategy: "original-states", config: strategyConfig }]);
    expect(sends(ha, "lovelace/config")).toEqual([{ type: "lovelace/config", url_path: null }]);
    const custom = await runCli(["dashboards", "get", "--url-path", "probe-board"], env(ha));
    expect([custom.code, decode(custom.stdout)]).toEqual([0, { url_path: "probe-board", kind: "views", views: 1, config: viewsConfig }]);
    expect(sends(ha, "lovelace/config").at(-1)).toEqual({ type: "lovelace/config", url_path: "probe-board" });
  });

  it("redacts the strategy type in the summary as it does in the config", async () => {
    const secret = "Bearer abcdefghijklmnop1234567890";
    configs.set(null, { strategy: { type: secret } });
    const ha = await serve();
    const run = await runCli(["dashboards", "get"], env(ha));
    expect(run.code).toBe(0);
    expect(run.stdout).not.toContain("abcdefghijklmnop1234567890");
    expect(decode(run.stdout)).toMatchObject({ kind: "strategy" });
  });

  it("returns NOT_FOUND for a dashboard without a saved config or an unknown URL path, and INVALID_RESPONSE for a bad config", async () => {
    rows = [dashboard("empty-board"), dashboard("odd-board")];
    configs.set("odd-board", { title: "no views or strategy" });
    const ha = await serve();
    const unsaved = await runCli(["dashboards", "get", "--url-path", "empty-board"], env(ha));
    expect([unsaved.code, failure(unsaved.stdout).code]).toEqual([5, "NOT_FOUND"]);
    const unknown = await runCli(["dashboards", "get", "--url-path", "other-board"], env(ha));
    expect([unknown.code, failure(unknown.stdout).code]).toEqual([5, "NOT_FOUND"]);
    const odd = await runCli(["dashboards", "get", "--url-path", "odd-board"], env(ha));
    expect([odd.code, failure(odd.stdout).code]).toEqual([6, "INVALID_RESPONSE"]);
  });

  it("lists resources with redacted URLs and reports 0 results", async () => {
    const ha = await serve();
    const run = await runCli(["dashboards", "resources"], env(ha));
    expect(run.code).toBe(0);
    expect(run.stdout).not.toContain("token=abc");
    expect(decode(run.stdout)).toMatchObject({ count: 1, resources: [{ id: "01EXAMPLERESOURCE01", type: "module" }] });
    await ha.close();
    fake = await startFakeHa({ token: CANARY, routes: {}, ws: { "lovelace/resources": { frames: (id) => [ok(id, [])] } } });
    writeProfile(home, fake.origin, { allowWrites: true, operations: GRANTS });
    const empty = await runCli(["dashboards", "resources"], env(fake));
    expect(decode(empty.stdout)).toEqual({ count: 0, resources: "0 results: no resources" });
  });
});

describe("dashboards create, update and delete", () => {
  it("creates a storage dashboard, maps the generated ID, updates its metadata and deletes it by URL path", async () => {
    const ha = await serve();
    const createArgs = ["dashboards", "create", "--stdin"];
    const input = JSON.stringify({ url_path: "ha-axi-probe", title: "ha_axi_probe", show_in_sidebar: false, require_admin: true });
    const made = await confirmFor(createArgs, ha, input);
    expect(made.output).toMatchObject({ grantId: "dashboards.write", changes: { before: null, after: { url_path: "ha-axi-probe", title: "ha_axi_probe", mode: "storage", show_in_sidebar: false, require_admin: true } } });
    expect(sends(ha, "lovelace/dashboards/create")).toEqual([]);
    const created = await apply(createArgs, ha, made.confirm, input);
    expect([created.code, decode(created.stdout)]).toMatchObject([0, { outcome: "executed_verified", details: { dashboard_id: "ha_axi_probe", url_path: "ha-axi-probe" } }]);
    expect(sends(ha, "lovelace/dashboards/create")).toEqual([
      { type: "lovelace/dashboards/create", url_path: "ha-axi-probe", title: "ha_axi_probe", show_in_sidebar: false, require_admin: true, mode: "storage" },
    ]);

    const updateArgs = ["dashboards", "update", "--url-path", "ha-axi-probe", "--stdin"];
    const rename = JSON.stringify({ title: "Renamed", icon: "mdi:flag" });
    const renaming = await confirmFor(updateArgs, ha, rename);
    expect(renaming.output).toMatchObject({ grantId: "dashboards.write", changes: { dashboard_id: "ha_axi_probe", before: { title: "ha_axi_probe", icon: null }, after: { title: "Renamed", icon: "mdi:flag" } } });
    expect(sends(ha, "lovelace/dashboards/update")).toEqual([]);
    const updated = await apply(updateArgs, ha, renaming.confirm, rename);
    expect([updated.code, decode(updated.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "lovelace/dashboards/update")).toEqual([{ type: "lovelace/dashboards/update", dashboard_id: "ha_axi_probe", title: "Renamed", icon: "mdi:flag" }]);
    expect(rows[0]).toMatchObject({ title: "Renamed", icon: "mdi:flag", show_in_sidebar: false });

    const deleteArgs = ["dashboards", "delete", "--url-path", "ha-axi-probe"];
    const gone = await confirmFor(deleteArgs, ha);
    expect(gone.output).toMatchObject({ grantId: "dashboards.delete", changes: { before: { id: "ha_axi_probe", url_path: "ha-axi-probe" }, after: null } });
    const removed = await apply(deleteArgs, ha, gone.confirm);
    expect([removed.code, decode(removed.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "lovelace/dashboards/delete")).toEqual([{ type: "lovelace/dashboards/delete", dashboard_id: "ha_axi_probe" }]);
    expect(rows).toEqual([]);
    expect(journal()).toEqual(["intent", "executed_verified", "intent", "executed_verified", "intent", "executed_verified"]);
  });

  it("replays a retried delete by request ID after it succeeded, without resolving the dashboard again", async () => {
    rows = [dashboard("probe-board")];
    const ha = await serve();
    const args = ["dashboards", "delete", "--url-path", "probe-board"];
    const { confirm } = await confirmFor(args, ha);
    const first = await apply(args, ha, confirm, undefined, ["--request-id", "retry-1"]);
    expect([first.code, decode(first.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    const again = await apply(args, ha, confirm, undefined, ["--request-id", "retry-1"]);
    expect([again.code, decode(again.stdout)]).toMatchObject([0, { outcome: "executed_verified", replayed: true }]);
    expect(sends(ha, "lovelace/dashboards/delete")).toEqual([{ type: "lovelace/dashboards/delete", dashboard_id: "probe_board" }]);
  });

  it("returns ALREADY_EXISTS when the URL path or its normalized ID is taken", async () => {
    rows = [dashboard("ha-axi-probe")];
    const ha = await serve();
    for (const urlPath of ["ha-axi-probe", "ha_axi_probe"]) {
      const run = await runCli(["dashboards", "create", "--stdin"], env(ha, { HA_AXI_READ_ONLY: "true" }), JSON.stringify({ url_path: urlPath, title: "Probe" }));
      expect([run.code, failure(run.stdout).code]).toEqual([5, "ALREADY_EXISTS"]);
    }
    expect(sends(ha, "lovelace/dashboards/create")).toEqual([]);
  });

  it("rejects a stale update preview and sends nothing", async () => {
    rows = [dashboard("probe-board")];
    const ha = await serve();
    const args = ["dashboards", "update", "--url-path", "probe-board", "--stdin"];
    const input = JSON.stringify({ title: "New" });
    const stale = await confirmFor(args, ha, input);
    rows = [dashboard("probe-board", { title: "Edited elsewhere" })];
    const refused = await apply(args, ha, stale.confirm, input);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(sends(ha, "lovelace/dashboards/update")).toEqual([]);
  });

  it("reports READBACK_MISMATCH when Home Assistant drops a created field, keeps an updated field or keeps a deleted dashboard", async () => {
    const dropping = await serve({ dropOnCreate: "title" });
    const input = JSON.stringify({ url_path: "probe-board", title: "Probe" });
    const makeArgs = ["dashboards", "create", "--stdin"];
    const made = await confirmFor(makeArgs, dropping, input);
    const created = await apply(makeArgs, dropping, made.confirm, input);
    expect([created.code, failure(created.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    await dropping.close();

    rows = [dashboard("probe-board")];
    const stubborn = await serve({ ignoreUpdate: true, ignoreDelete: true });
    const updateArgs = ["dashboards", "update", "--url-path", "probe-board", "--stdin"];
    const change = JSON.stringify({ title: "New" });
    const changing = await confirmFor(updateArgs, stubborn, change);
    const updated = await apply(updateArgs, stubborn, changing.confirm, change);
    expect([updated.code, failure(updated.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    const deleteArgs = ["dashboards", "delete", "--url-path", "probe-board"];
    const gone = await confirmFor(deleteArgs, stubborn);
    const removed = await apply(deleteArgs, stubborn, gone.confirm);
    expect([removed.code, failure(removed.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
  });

  it("refuses a delete without its grant and returns NOT_FOUND for an unknown URL path", async () => {
    rows = [dashboard("probe-board")];
    const ha = await serve({}, ["dashboards.write"]);
    const args = ["dashboards", "delete", "--url-path", "probe-board"];
    const { confirm } = await confirmFor(args, ha);
    const refused = await apply(args, ha, confirm);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "WRITE_DISABLED"]);
    expect(sends(ha, "lovelace/dashboards/delete")).toEqual([]);
    const missing = await runCli(["dashboards", "delete", "--url-path", "other-board"], env(ha));
    expect([missing.code, failure(missing.stdout).code]).toEqual([5, "NOT_FOUND"]);
  });
});

describe("dashboards save", () => {
  const strategyArgs = ["dashboards", "save", "--stdin"];
  const customArgs = ["dashboards", "save", "--url-path", "probe-board", "--stdin"];
  const next = JSON.stringify(viewsConfig);

  it("refuses to replace a strategy without --replace-strategy, in the preview and at execution", async () => {
    configs.set(null, strategyConfig);
    const ha = await serve();
    const previewRun = await runCli(strategyArgs, env(ha, { HA_AXI_READ_ONLY: "true" }), next);
    expect([previewRun.code, failure(previewRun.stdout).code]).toEqual([4, "STRATEGY_OVERWRITE_REFUSED"]);
    const withFlag = await confirmFor([...strategyArgs, "--replace-strategy"], ha, next);
    const refused = await apply(strategyArgs, ha, withFlag.confirm, next);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "STRATEGY_OVERWRITE_REFUSED"]);
    expect(sends(ha, "lovelace/config/save")).toEqual([]);
    expect(journal()).toEqual([]);
  });

  it("saves over a strategy with --replace-strategy and reads the views back", async () => {
    configs.set(null, strategyConfig);
    const ha = await serve();
    const args = [...strategyArgs, "--replace-strategy"];
    const made = await confirmFor(args, ha, next);
    expect(made.output).toMatchObject({
      grantId: "dashboards.write",
      target: "the default overview",
      changes: { url_path: null, before: { kind: "strategy", strategy: "original-states" }, after: { kind: "views", views: 1 }, warnings: ["Replaces the original-states strategy with a stored config"] },
    });
    expect(sends(ha, "lovelace/config/save")).toEqual([]);
    const run = await apply(args, ha, made.confirm, next);
    expect([run.code, decode(run.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(sends(ha, "lovelace/config/save")).toEqual([{ type: "lovelace/config/save", url_path: null, config: viewsConfig }]);
    expect(configs.get(null)).toEqual(viewsConfig);
    expect(journal()).toEqual(["intent", "executed_verified"]);
  });

  it("saves a views dashboard and one without a stored config without the flag, and a strategy over nothing", async () => {
    rows = [dashboard("probe-board"), dashboard("empty-board")];
    configs.set("probe-board", { views: [] });
    const ha = await serve();
    const first = await confirmFor(customArgs, ha, next);
    expect(first.output).toMatchObject({ changes: { url_path: "probe-board", before: { kind: "views", views: 0 }, after: { kind: "views", views: 1 } } });
    const saved = await apply(customArgs, ha, first.confirm, next);
    expect([saved.code, decode(saved.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(configs.get("probe-board")).toEqual(viewsConfig);

    const emptyArgs = ["dashboards", "save", "--url-path", "empty-board", "--stdin"];
    const strategy = JSON.stringify(strategyConfig);
    const second = await confirmFor(emptyArgs, ha, strategy);
    expect(second.output).toMatchObject({ changes: { before: null, after: { kind: "strategy", strategy: "original-states" } } });
    const placed = await apply(emptyArgs, ha, second.confirm, strategy);
    expect([placed.code, decode(placed.stdout)]).toMatchObject([0, { outcome: "executed_verified" }]);
    expect(configs.get("empty-board")).toEqual(strategyConfig);
  });

  it("rejects a stale preview, reports a readback mismatch and returns NOT_FOUND for an unknown dashboard", async () => {
    rows = [dashboard("probe-board")];
    configs.set("probe-board", { views: [] });
    const ha = await serve();
    const stale = await confirmFor(customArgs, ha, next);
    configs.set("probe-board", { views: [{ title: "Edited elsewhere" }] });
    const refused = await apply(customArgs, ha, stale.confirm, next);
    expect([refused.code, failure(refused.stdout).code]).toEqual([4, "CONFIRMATION_MISMATCH"]);
    expect(sends(ha, "lovelace/config/save")).toEqual([]);
    const unknown = await runCli(["dashboards", "save", "--url-path", "other-board", "--stdin"], env(ha), next);
    expect([unknown.code, failure(unknown.stdout).code]).toEqual([5, "NOT_FOUND"]);
    await ha.close();

    const lying = await serve({ ignoreSave: true });
    configs.set("probe-board", { views: [] });
    const made = await confirmFor(customArgs, lying, next);
    const run = await apply(customArgs, lying, made.confirm, next);
    expect([run.code, failure(run.stdout).code]).toEqual([6, "READBACK_MISMATCH"]);
    expect(journal().at(-1)).toBe("executed_mismatch");
  });

  it("replays a retried request ID without saving twice", async () => {
    rows = [dashboard("probe-board")];
    configs.set("probe-board", { views: [] });
    const ha = await serve();
    const { confirm } = await confirmFor(customArgs, ha, next);
    const first = await apply(customArgs, ha, confirm, next, ["--request-id", "retry-1"]);
    expect(first.code).toBe(0);
    const again = await apply(customArgs, ha, confirm, next, ["--request-id", "retry-1"]);
    expect([again.code, decode(again.stdout)]).toMatchObject([0, { outcome: "executed_verified", replayed: true }]);
    expect(sends(ha, "lovelace/config/save")).toHaveLength(1);
  });
});

describe("dashboards argument validation", () => {
  it.each([
    { name: "a save with both views and strategy", args: ["save", "--stdin"], input: { views: [], strategy: { type: "original-states" } } },
    { name: "a save with neither views nor strategy", args: ["save", "--stdin"], input: { title: "x" } },
    { name: "a save with a strategy without a type", args: ["save", "--stdin"], input: { strategy: {} } },
    { name: "a save with a bad URL path", args: ["save", "--url-path", "../x", "--stdin"], input: { views: [] } },
    { name: "a create with an unknown field", args: ["create", "--stdin"], input: { url_path: "a-b", title: "x", mode: "yaml" } },
    { name: "a create without a title", args: ["create", "--stdin"], input: { url_path: "a-b" } },
    { name: "a create with an uppercase URL path", args: ["create", "--stdin"], input: { url_path: "A-b", title: "x" } },
    { name: "an update without a URL path", args: ["update", "--stdin"], input: { title: "x" } },
    { name: "an empty update", args: ["update", "--url-path", "a-b", "--stdin"], input: {} },
    { name: "an update with an unknown field", args: ["update", "--url-path", "a-b", "--stdin"], input: { mode: "yaml" } },
    { name: "a delete without a URL path", args: ["delete"], input: {} },
    { name: "an unknown flag", args: ["list", "--force"], input: {} },
    { name: "the replace flag on a command that lacks it", args: ["update", "--url-path", "a-b", "--replace-strategy"], input: {} },
  ])("refuses $name before credentials or requests", async ({ args, input }) => {
    const ha = await serve();
    const run = await runCli(["dashboards", ...args], env(ha, { HA_AXI_TOKEN: "" }), JSON.stringify(input));
    expect([run.code, failure(run.stdout).code]).toEqual([2, "INVALID_ARGUMENT"]);
    expect([ha.requests, ha.messages]).toEqual([[], []]);
  });
});
