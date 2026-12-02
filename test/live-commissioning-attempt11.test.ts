import { encode } from "@toon-format/toon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  runCommissioning,
  type AxiCliResult,
  type AxiCliRunner,
  type CommissioningCase,
} from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import {
  buildEmptyValidBackupTar,
  buildHaBackupTar,
  getTestPyYaml603Python,
} from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa, type WsReply } from "./support/fake-ha.ts";

const TOKEN = "test-attempt11-regressions-token";
const recordSchema = z.record(z.string(), z.unknown());
const HELPER_TYPES = [
  "input_boolean",
  "input_number",
  "input_text",
  "input_select",
  "input_datetime",
  "input_button",
  "counter",
  "timer",
  "schedule",
] as const;

const servers: FakeHa[] = [];

function toonOk(payload: unknown): AxiCliResult {
  return { code: 0, stdout: encode(payload), stderr: "" };
}

function toonError(code: string, message: string): AxiCliResult {
  return { code: 1, stdout: encode({ error: { code, message } }), stderr: "" };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

describe("attempt 11 commissioning safety regressions (blockers 1-3, important 4-5, test gaps)", () => {
  it("blocker 1: rejects HTML body, stale/mismatched backups, package id-less automations, quoted/indentless keys, and block-scalar id:", async () => {
    const runId = "20261202_a11b1";
    const pythonBin = getTestPyYaml603Python();
    let activeBackupId = "bkp_html";

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_html": {
          status: 200,
          contentType: "text/html; charset=utf-8",
          text: "<html><body>Login required</body></html>",
        },
        "GET /api/backup/download/bkp_pkg": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml":
                  "homeassistant:\n  packages: !include_dir_named packages\nautomation: !include automations.yaml\n",
                "automations.yaml": "[]\n",
                "packages/lighting.yaml":
                  "automation:\n  - alias: Package automation without id\n    triggers: []\n    actions: []\n",
              },
              { slug: "bkp_pkg" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_quoted": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": '"automation": !include custom_autos.yaml\n',
                "automations.yaml": "[]\n",
                "custom_autos.yaml": "- alias: Quoted key automation without id\n  triggers: []\n  actions: []\n",
              },
              { slug: "bkp_quoted" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_indentless": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml":
                  "automation:\n- alias: Indentless automation without id\n  triggers: []\n  actions: []\n",
                "automations.yaml": "[]\n",
              },
              { slug: "bkp_indentless" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_block": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": "automation: !include automations.yaml\n",
                "automations.yaml":
                  "- alias: Fake id in block scalar\n  description: |\n    id: fake_id_inside_description\n  triggers: []\n  actions: []\n",
              },
              { slug: "bkp_block" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_tag": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": "automation: !unknown_ha_tag automations.yaml\n",
                "automations.yaml": "[]\n",
              },
              { slug: "bkp_tag" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_wrong_slug": {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar("different_slug") }),
        },
        "GET /api/backup/download/bkp_stale": {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_stale", new Date(Date.now() - 60_000).toISOString()) }),
        },
        "GET /api/backup/download/bkp_ok_tags": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml":
                  "homeassistant:\n  packages: !include_dir_merge_named packages\nautomation: !include automations.yaml\nsecret_val: !secret api_key\nenv_val: !env_var HA_TEST_OPT fallback\n",
                "secrets.yaml": "api_key: super_secret\n",
                "automations.yaml": "[]\n",
                "packages/ok.yaml":
                  "pkg_ok:\n  automation:\n    - id: pkg_auto_1\n      alias: Valid package auto\n      use_blueprint:\n        input:\n          target: !input my_target\n",
              },
              { slug: "bkp_ok_tags" },
            ),
          }),
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/automation/config/ha_axi_probe_${runId}*`]: { status: 404, text: "404: Not Found" },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: activeBackupId } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: activeBackupId, agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const cliCalls: (readonly string[])[] = [];
    const spyRunner: AxiCliRunner = (args) => {
      cliCalls.push([...args]);
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    const rejectedBackups = [
      { backupId: "bkp_html", code: "UPSTREAM_ERROR" },
      { backupId: "bkp_pkg", code: "UNEXPECTED_STATE_CHANGE" },
      { backupId: "bkp_quoted", code: "UNEXPECTED_STATE_CHANGE" },
      { backupId: "bkp_indentless", code: "UNEXPECTED_STATE_CHANGE" },
      { backupId: "bkp_block", code: "UNEXPECTED_STATE_CHANGE" },
      { backupId: "bkp_tag", code: "UNEXPECTED_STATE_CHANGE" },
      { backupId: "bkp_wrong_slug", code: "UNEXPECTED_STATE_CHANGE" },
      { backupId: "bkp_stale", code: "UNEXPECTED_STATE_CHANGE" },
    ] as const;

    const config = {
      origin: fake.origin,
      runId,
      allowWrites: true,
      cases: ["AC-013"],
    };

    for (const entry of rejectedBackups) {
      activeBackupId = entry.backupId;
      await expect(
        runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: spyRunner, pythonBin }),
      ).rejects.toMatchObject({ code: entry.code });
    }
    expect(cliCalls).toHaveLength(0);
    expect(fake.requests.filter((req) => req.method !== "GET")).toHaveLength(0);

    activeBackupId = "bkp_ok_tags";
    await expect(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        pythonBin,
        runAxi: (args) => {
          cliCalls.push([...args]);
          return Promise.resolve(toonError("STOP_AFTER_PREFLIGHT", "reached preview"));
        },
      }),
    ).rejects.toThrow(/STOP_AFTER_PREFLIGHT/);
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0]?.slice(0, 2)).toEqual(["automations", "create"]);
  });

  it("blocker 2: refuses update and delete when a user object replaces the probe after create in AC-029, AC-013, AC-022 and AC-010", async () => {
    const runId = "20261202_a11b2";

    const userScript: Record<string, unknown> = { alias: "User script", description: "owned by user", sequence: [] };
    let storedScript: Record<string, unknown> | undefined;
    let scriptPostCount = 0;
    let scriptDeleteCount = 0;

    const userAuto: Record<string, unknown> = { alias: "User automation", description: "owned by user" };
    let storedAuto: Record<string, unknown> | undefined;
    let autoDeleteCount = 0;

    const userDash: Record<string, unknown> = { id: "", url_path: "", title: "User dashboard", mode: "storage" };
    let dashboards: Record<string, unknown>[] = [];
    let dashDeleteCount = 0;

    let helpers: { id: string; name: string }[] = [];
    let entities: { entity_id: string; platform: string; unique_id: string }[] = [];
    let toggled = false;
    let notifications: { notification_id: string; message: string }[] = [];
    let dismissCount = 0;
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_b2": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_b2") }) },
        "GET /api/states": {
          handle: () => ({
            status: 200,
            json: entities.map((row) => ({ entity_id: row.entity_id, state: toggled ? "on" : "off", attributes: {} })),
          }),
        },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () =>
            storedScript === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedScript },
        },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            scriptPostCount += 1;
            storedScript = userScript;
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            scriptDeleteCount += 1;
            storedScript = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`GET /api/config/automation/config/ha_axi_probe_${runId}*`]: {
          handle: () =>
            storedAuto === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedAuto },
        },
        [`DELETE /api/config/automation/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            autoDeleteCount += 1;
            storedAuto = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
        "POST /api/services/input_boolean/toggle": {
          handle: () => {
            toggled = !toggled;
            return { status: 200, json: [] };
          },
        },
        "POST /api/services/persistent_notification/create": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            notifications.push({ notification_id: String(body["notification_id"]), message: "owned by user" });
            return { status: 200, json: [] };
          },
        },
        "POST /api/services/persistent_notification/dismiss": {
          handle: () => {
            dismissCount += 1;
            notifications = [];
            return { status: 200, json: [] };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_b2" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_b2", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }] },
        "lovelace/dashboards/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(dashboards) }] },
        "lovelace/dashboards/delete": {
          frames: (id) => {
            dashDeleteCount += 1;
            dashboards = [];
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "lovelace/config": {
          frames: (id) => [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config" } }],
        },
        "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(helpers) }] },
        "input_boolean/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const item = { id: "bool_b2_1", name: String(msg["name"]) };
            helpers.push(item);
            entities.push({ entity_id: "input_boolean.bool_b2_1", platform: "input_boolean", unique_id: item.id });
            return [{ id, type: "result", success: true, result: structuredClone(item) }];
          },
        },
        "input_boolean/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const targetId = String(msg["input_boolean_id"]);
            helpers = helpers.filter((row) => row.id !== targetId);
            entities = entities.filter((row) => row.unique_id !== targetId);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
      },
    });
    ref.server = fake;
    servers.push(fake);

    const pythonBin = getTestPyYaml603Python();
    const ac029Config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expect(
      runCommissioning({ config: ac029Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac029Config), pythonBin }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(scriptPostCount).toBe(1);
    expect(scriptDeleteCount).toBe(0);
    expect(storedScript).toEqual(userScript);

    const ac013Calls: (readonly string[])[] = [];
    const ac013Config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };
    await expect(
      runCommissioning({
        config: ac013Config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(ac013Config),
        pythonBin,
        runAxi: (args) => {
          ac013Calls.push([...args]);
          if (args[0] === "automations" && args[1] === "create" && !args.includes("--execute") && storedAuto === undefined) {
            return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-create" }));
          }
          if (args[0] === "automations" && args[1] === "create" && args.includes("--execute")) {
            storedAuto = userAuto;
            return Promise.resolve(toonOk({ outcome: "executed_verified" }));
          }
          if (args[0] === "automations" && args[1] === "create" && !args.includes("--execute") && storedAuto !== undefined) {
            return Promise.resolve(toonError("ALREADY_EXISTS", "exists"));
          }
          return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
        },
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(ac013Calls.some((c) => c[1] === "update" || c[1] === "delete")).toBe(false);
    expect(autoDeleteCount).toBe(0);
    expect(storedAuto).toEqual(userAuto);

    const ac022Calls: (readonly string[])[] = [];
    const ac022Config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-022"] };
    await expect(
      runCommissioning({
        config: ac022Config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(ac022Config),
        runAxi: (args, runOptions) => {
          ac022Calls.push([...args]);
          if (args[0] === "dashboards" && args[1] === "create" && !args.includes("--execute")) {
            return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-dash-create" }));
          }
          if (args[0] === "dashboards" && args[1] === "create" && args.includes("--execute")) {
            const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
            const urlPath = String(body["url_path"]);
            const dashId = urlPath.replaceAll("-", "_");
            userDash["id"] = dashId;
            userDash["url_path"] = urlPath;
            dashboards = [userDash];
            return Promise.resolve(toonOk({ outcome: "executed_verified", details: { dashboard_id: dashId, url_path: urlPath } }));
          }
          return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
        },
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(ac022Calls.some((c) => c[1] === "update" || c[1] === "save" || c[1] === "delete")).toBe(false);
    expect(dashDeleteCount).toBe(0);
    expect(dashboards).toEqual([userDash]);

    const ac010Config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-010"] };
    await expect(
      runCommissioning({ config: ac010Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac010Config) }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(dismissCount).toBe(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.message).toBe("owned by user");
  });

  it("blocker 3: refuses files with comments or non-canonical formatting with zero writes, and proceeds on canonical files", async () => {
    const runId = "20261202_a11b3";
    const pythonBin = getTestPyYaml603Python();
    let activeBackupId = "bkp_commented";

    let storedProbeScript: Record<string, unknown> | undefined;
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_commented": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": "automation: !include automations.yaml\nscene: !include scenes.yaml\nscript: !include scripts.yaml\n",
                "automations.yaml": "# hand-maintained comment\n- id: '1700000000001'\n  alias: Morning\n  triggers: []\n  actions: []\n",
                "scenes.yaml": "# hand-maintained scene comment\n[]\n",
                "scripts.yaml": "# hand-maintained script comment\n{}\n",
              },
              { slug: "bkp_commented" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_canonical": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": "automation: !include automations.yaml\nscene: !include scenes.yaml\nscript: !include scripts.yaml\n",
                "automations.yaml": "- id: '1700000000001'\n  alias: Morning\n  triggers: []\n  actions: []\n",
                "scenes.yaml": "- id: '1700000000002'\n  name: Evening\n  entities: {}\n",
                "scripts.yaml": "morning:\n  alias: Morning\n  sequence: []\n",
              },
              { slug: "bkp_canonical" },
            ),
          }),
        },
        "GET /api/states": { status: 200, json: [] },
        "GET /api/config/script/config/morning": { status: 200, json: { alias: "Morning", sequence: [] } },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () =>
            storedProbeScript === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedProbeScript },
        },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            storedProbeScript = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            storedProbeScript = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: activeBackupId } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: activeBackupId, agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    for (const caseId of ["AC-013", "AC-030", "AC-029"] as const) {
      const config = {
        origin: fake.origin,
        runId,
        allowWrites: true,
        cases: [caseId],
      };
      await expect(
        runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), pythonBin }),
      ).rejects.toThrow(/does not round-trip byte-identically/);
    }
    expect(fake.requests.filter((req) => req.method !== "GET")).toHaveLength(0);

    activeBackupId = "bkp_canonical";
    const canonicalConfig = {
      origin: fake.origin,
      runId,
      allowWrites: true,
      cases: ["AC-029"],
    };
    const summary = await runCommissioning({
      config: canonicalConfig,
      token: TOKEN,
      caFile: fake.caFile,
      cases: buildS8Cases(canonicalConfig),
      pythonBin,
    });
    expect(summary.completedCases).toEqual(["AC-029"]);
    expect(storedProbeScript).toBeUndefined();
  });

  it("important 4: AC-025W cleans up a label committed during the read-only refusal probe", async () => {
    const runId = "20261202_a11i4";
    let labels: { label_id: string; name: string }[] = [];
    let deleteCount = 0;
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(labels) }] },
        "config/label_registry/delete": {
          frames: (id) => {
            deleteCount += 1;
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            labels = labels.filter((row) => row.label_id !== msg["label_id"]);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
      },
    });
    ref.server = fake;
    servers.push(fake);

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-025W"] };
    await expect(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi: (args, runOptions) => {
          if (args[0] === "ws" && args[1] === "config/label_registry/create" && runOptions?.readOnly === true) {
            const body = recordSchema.parse(JSON.parse(runOptions.input ?? "{}"));
            labels.push({ label_id: "leaked_lbl_1", name: String(body["name"]) });
            return Promise.resolve(toonError("WRONG_ERROR", "committed despite read-only"));
          }
          return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
        },
      }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(deleteCount).toBe(1);
    expect(labels).toEqual([]);
  });

  it("important 5 + test gap (finding 3): cleanup GET 500 reports uncertainty, transient 404 retries and deletes, and AC-020 catches orphan server-assigned runtime entity after fallback", async () => {
    const runId = "20261202_a11i5";

    let transient404Remaining = 1;
    let storedScript: Record<string, unknown> | undefined;
    let scriptDeleteCount = 0;
    let cleanupReturns500 = false;

    const scriptFake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_i5": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_i5") }) },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            if (storedScript === undefined) return { status: 404, text: "404: Not Found" };
            if (cleanupReturns500) return { status: 500, text: "Internal Server Error" };
            if (transient404Remaining > 0) {
              transient404Remaining -= 1;
              return { status: 404, text: "404: Not Found" };
            }
            return { status: 200, json: storedScript };
          },
        },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            storedScript = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { reset: true };
          },
        },
        [`DELETE /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            scriptDeleteCount += 1;
            storedScript = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_i5" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_i5", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(scriptFake);

    const pythonBin = getTestPyYaml603Python();
    const scriptConfig = {
      origin: scriptFake.origin,
      runId,
      allowWrites: true,
      cases: ["AC-029"],
    };
    await expect(
      runCommissioning({ config: scriptConfig, token: TOKEN, caFile: scriptFake.caFile, cases: buildS8Cases(scriptConfig), pythonBin }),
    ).rejects.toThrow();
    expect(scriptDeleteCount).toBe(1);
    expect(storedScript).toBeUndefined();

    cleanupReturns500 = true;
    await expect(
      runCommissioning({ config: scriptConfig, token: TOKEN, caFile: scriptFake.caFile, cases: buildS8Cases(scriptConfig), pythonBin }),
    ).rejects.toThrow(/cleanup uncertainty.*returned HTTP 500/);

    const stores = new Map<string, Record<string, unknown>[]>();
    for (const type of HELPER_TYPES) stores.set(type, []);
    const entities: { entity_id: string; platform: string; unique_id: string }[] = [];
    const states: { entity_id: string; state: string; attributes: Record<string, unknown> }[] = [];
    const hRef: { server?: FakeHa } = {};
    const ws: Record<string, WsReply> = {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
    };
    for (const type of HELPER_TYPES) {
      ws[`${type}/list`] = { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(stores.get(type) ?? []) }] };
      ws[`${type}/delete`] = {
        frames: (id) => {
          const msg = recordSchema.parse(hRef.server?.messages.at(-1));
          const targetId = msg[`${type}_id`];
          stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
          const idx = entities.findIndex((row) => row.platform === type && row.unique_id === targetId);
          if (idx !== -1) entities.splice(idx, 1);
          return [{ id, type: "result", success: true, result: null }];
        },
      };
    }

    const helperFake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states": { handle: () => ({ status: 200, json: structuredClone(states) }) },
      },
      ws,
    });
    hRef.server = helperFake;
    servers.push(helperFake);

    const ac020Config = { origin: helperFake.origin, runId, allowWrites: true, cases: ["AC-020"] };
    await expect(
      runCommissioning({
        config: ac020Config,
        token: TOKEN,
        caFile: helperFake.caFile,
        cases: buildS8Cases(ac020Config),
        runAxi: (args, runOptions) => {
          const type = args[2] ?? "";
          if (args[0] === "helpers" && args[1] === "create" && !args.includes("--execute")) {
            return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-create" }));
          }
          if (args[0] === "helpers" && args[1] === "create" && args.includes("--execute")) {
            const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
            const id = "srv_id_99";
            stores.get(type)?.push({ ...body, id });
            entities.push({ entity_id: `${type}.srv_entity_99`, platform: type, unique_id: id });
            states.push({ entity_id: `${type}.srv_assigned_orphan_42`, state: "off", attributes: {} });
            return Promise.resolve(toonOk({ outcome: "executed_verified", details: { id } }));
          }
          if (args[0] === "helpers" && args[1] === "update" && !args.includes("--execute")) {
            return Promise.resolve(toonError("UPSTREAM_ERROR", "update preview failed"));
          }
          return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
        },
      }),
    ).rejects.toThrow(/original error:.*update preview failed.*post-cleanup verification failed:.*srv_assigned_orphan_42/s);
  });

  it("test gap (notification guard): stops before the next write case when drift occurs during the previous case's post-case target verification", async () => {
    const runId = "20261202_a11ng";
    const notifications: { notification_id: string; message: string }[] = [];
    let targetReads = 0;
    let secondCaseRan = false;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states/sensor.probe_target": {
          handle: () => {
            targetReads += 1;
            if (targetReads === 2) {
              notifications.push({ notification_id: "http-login", message: "Drift during post-case target verify" });
            }
            return { status: 404, text: "404: Not Found" };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_b2" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_b2", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }] },
      },
    });
    servers.push(fake);

    const cases: readonly CommissioningCase[] = [
      {
        id: "CASE-1-READ",
        writes: false,
        targets: [
          {
            kind: "custom",
            id: "state:sensor.probe_target",
            read: async (client) => {
              const res = await client.rest({ method: "GET", path: "/api/states/sensor.probe_target" });
              return res.status;
            },
          },
        ],
        run: async () => Promise.resolve(),
      },
      {
        id: "CASE-2-WRITE",
        writes: true,
        run: async () => {
          secondCaseRan = true;
          await Promise.resolve();
        },
      },
    ];

    const config = { origin: fake.origin, runId, allowWrites: true };
    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases }),
    ).rejects.toThrow(/Stopped before case CASE-2-WRITE: persistent notifications changed unexpectedly/);
    expect(secondCaseRan).toBe(false);
  });
});
