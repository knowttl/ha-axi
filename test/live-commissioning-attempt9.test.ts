import { encode } from "@toon-format/toon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  runCommissioning,
  type AxiCliResult,
  type AxiCliRunner,
} from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { buildEmptyValidBackupTar, buildHaBackupTar, getTestPyYaml603Python } from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa, type WsReply } from "./support/fake-ha.ts";

const TOKEN = "test-attempt9-regressions-token";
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

function sentWsTypes(fake: FakeHa): readonly unknown[] {
  return fake.messages
    .map((msg) => recordSchema.safeParse(msg))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data["type"]);
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

describe("attempt 9 commissioning safety regressions (findings 1-6)", () => {
  it("finding 1: AC-013 and AC-022 refuse cleanup DELETE on GET-500 collision without ownership marker", async () => {
    const runId = "20261202_a9f1";
    const probeId = `ha_axi_probe_${runId}`;
    const path = `/api/config/automation/config/${probeId}`;
    const concurrentAutomation: Record<string, unknown> = {
      id: probeId,
      alias: "Concurrent user automation",
      description: "owned by user",
    };
    let stored: Record<string, unknown> | undefined;
    let deleteCount = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f1": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_f1") }) },
        "GET /api/states": { status: 200, json: [] },
        [`GET ${path}*`]: {
          handle: () =>
            stored === undefined
              ? { status: 404, json: { message: "Resource not found" } }
              : { status: 200, json: stored },
        },
        [`DELETE ${path}*`]: {
          handle: () => {
            deleteCount += 1;
            stored = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_f1" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_f1", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };
    const get500Runner: AxiCliRunner = (args) => {
      if (args[0] === "automations" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      if (args[0] === "automations" && args[1] === "create" && args.includes("--execute")) {
        stored = concurrentAutomation;
        return Promise.resolve(toonError("UPSTREAM_ERROR", "GET returned HTTP 500"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi: get500Runner,
        pythonBin: getTestPyYaml603Python(),
      }),
    ).rejects.toThrow();
    expect(deleteCount).toBe(0);
    expect(stored).toEqual(concurrentAutomation);

    const dashboards: Record<string, unknown>[] = [];
    let dashDeleteCount = 0;
    const dashFake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_f4" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_f4", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "lovelace/dashboards/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(dashboards) }] },
        "lovelace/dashboards/delete": {
          frames: (id) => {
            dashDeleteCount += 1;
            dashboards.length = 0;
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "lovelace/config": {
          frames: (id) => [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }],
        },
      },
    });
    servers.push(dashFake);

    const dashConfig = { origin: dashFake.origin, runId, allowWrites: true, cases: ["AC-022"] };
    let concurrentDash: Record<string, unknown> | undefined;
    const dash500Runner: AxiCliRunner = (args, runOptions) => {
      if (args[0] === "dashboards" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      if (args[0] === "dashboards" && args[1] === "create" && args.includes("--execute")) {
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const urlPath = typeof body["url_path"] === "string" ? body["url_path"] : "";
        concurrentDash = { id: urlPath.replaceAll("-", "_"), url_path: urlPath, title: "Concurrent user dashboard", mode: "storage" };
        dashboards.push(concurrentDash);
        return Promise.resolve(toonError("UPSTREAM_ERROR", "List returned HTTP 500"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({ config: dashConfig, token: TOKEN, caFile: dashFake.caFile, cases: buildS8Cases(dashConfig), runAxi: dash500Runner }),
    ).rejects.toThrow();
    expect(dashDeleteCount).toBe(0);
    expect(dashboards).toEqual([concurrentDash]);
  });

  it("finding 2: AC-013 and AC-030 inspect stored backup YAML, block id-less rows without runtime state, refuse without backup, and proceed when all rows have ids", async () => {
    const runId = "20261202_a9f2";
    const probeScenePath = `/api/config/scene/config/ha_axi_probe_${runId}`;
    let storedScene: Record<string, unknown> | undefined;

    let activeBackupId: string | undefined = "bkp_idless";
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_idless": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": "automation: !include automations.yaml\nscene: !include scenes.yaml\n",
                "automations.yaml": "- alias: Stored without id\n  triggers: []\n  actions: []\n",
                "scenes.yaml": "- name: Stored scene without id\n  entities: {}\n",
              },
              { slug: "bkp_idless" },
            ),
          }),
        },
        "GET /api/backup/download/bkp_valid": {
          handle: () => ({
            status: 200,
            body: buildHaBackupTar(
              {
                "configuration.yaml": "automation: !include automations.yaml\nscene: !include scenes.yaml\n",
                "automations.yaml": "- id: '1700000000001'\n  alias: Morning\n  triggers: []\n  actions: []\n",
                "scenes.yaml": "- id: '1700000000002'\n  name: Evening\n  entities: {}\n",
              },
              { slug: "bkp_valid" },
            ),
          }),
        },
        "GET /api/states": { status: 200, json: [] },
        "GET /api/config/scene/config/1700000000002": {
          status: 200,
          json: { id: "1700000000002", name: "Evening", entities: {} },
        },
        [`GET /api/config/automation/config/ha_axi_probe_${runId}*`]: { status: 404, text: "404: Not Found" },
        [`GET ${probeScenePath}*`]: {
          handle: () => (storedScene === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedScene }),
        },
        [`POST ${probeScenePath}*`]: {
          handle: (req) => {
            storedScene = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE ${probeScenePath}*`]: {
          handle: () => {
            storedScene = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [
            { id, type: "result", success: true, result: activeBackupId === undefined ? {} : { backup_id: activeBackupId } },
          ],
        },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                state: "idle",
                backups: activeBackupId === undefined ? [] : [{ backup_id: activeBackupId, agents: { "backup.local": {} } }],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const pythonBin = getTestPyYaml603Python();
    const ac013Calls: (readonly string[])[] = [];
    const badAc013 = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };
    await expect(
      runCommissioning({
        config: badAc013,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(badAc013),
        pythonBin,
        runAxi: (args) => {
          ac013Calls.push(args);
          return Promise.resolve(toonOk({ outcome: "preview", confirm: "unexpected" }));
        },
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(ac013Calls).toHaveLength(0);

    const badAc030 = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-030"] };
    await expect(
      runCommissioning({ config: badAc030, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(badAc030), pythonBin }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });

    activeBackupId = undefined;
    const noBackupAc013 = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };
    await expect(
      runCommissioning({ config: noBackupAc013, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(noBackupAc013), pythonBin }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(fake.requests.filter((req) => req.method !== "GET")).toHaveLength(0);

    activeBackupId = "bkp_valid";
    const goodAc030 = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-030"] };
    const summary = await runCommissioning({ config: goodAc030, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(goodAc030), pythonBin });
    expect(summary.completedCases).toEqual(["AC-030"]);
    expect(storedScene).toBeUndefined();
    expect(fake.requests.some((req) => req.method === "POST" && req.url.startsWith(`${probeScenePath}_`))).toBe(true);
    expect(fake.requests.some((req) => req.method === "DELETE" && req.url.startsWith(`${probeScenePath}_`))).toBe(true);
  });

  it("finding 3: AC-020 requires registry resolution before mutation, uses slugified entity preflight, and catches residual updated runtime entity when IDs differ", async () => {
    const runId = "20261202_a9f3";
    const stores = new Map<string, Record<string, unknown>[]>();
    for (const type of HELPER_TYPES) stores.set(type, []);
    const entities: { entity_id: string; platform: string; unique_id: string }[] = [];
    const states: { entity_id: string; state: string; attributes: Record<string, unknown> }[] = [];
    let omitEntityForInputBoolean = true;
    const cliCalls: (readonly string[])[] = [];

    const ws: Record<string, WsReply> = {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
    };
    const ref: { server?: FakeHa } = {};
    for (const type of HELPER_TYPES) {
      ws[`${type}/list`] = { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(stores.get(type) ?? []) }] };
      ws[`${type}/delete`] = {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const targetId = msg[`${type}_id`];
          stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
          return [{ id, type: "result", success: true, result: null }];
        },
      };
    }

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states": { handle: () => ({ status: 200, json: structuredClone(states) }) },
      },
      ws,
    });
    ref.server = fake;
    servers.push(fake);

    const runner: AxiCliRunner = (args, runOptions) => {
      cliCalls.push([...args]);
      const isExecute = args.includes("--execute");
      const type = args[2] ?? "";
      if (args[0] === "helpers" && args[1] === "create") {
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-create" }));
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const storageId = `storage_${type}_99`;
        const row = { ...body, id: storageId };
        stores.get(type)?.push(row);
        if (!(omitEntityForInputBoolean && type === "input_boolean")) {
          const origEntityId = `${type}.orig_entity_${type}_99`;
          entities.push({ entity_id: origEntityId, platform: type, unique_id: storageId });
          states.push({ entity_id: origEntityId, state: "off", attributes: {} });
        }
        return Promise.resolve(toonOk({ outcome: "executed_verified", details: { id: storageId } }));
      }
      if (args[0] === "helpers" && args[1] === "update") {
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-update" }));
        const targetId = args[3] ?? "";
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const found = (stores.get(type) ?? []).find((row) => row["id"] === targetId);
        if (found !== undefined) {
          Object.assign(found, body);
          if (args.includes("--clear-icon")) delete found["icon"];
          if (type === "input_boolean" && typeof body["name"] === "string") {
            const slug = body["name"].toLowerCase().replace(/[^a-z0-9_]+/g, "_");
            states.push({ entity_id: `input_boolean.${slug}`, state: "off", attributes: {} });
          }
        }
        return Promise.resolve(toonOk({ outcome: "executed_verified" }));
      }
      if (args[0] === "helpers" && args[1] === "delete") {
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-delete" }));
        const targetId = args[3] ?? "";
        stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
        const idx = entities.findIndex((row) => row.platform === type && row.unique_id === targetId);
        if (idx !== -1) {
          const [removed] = entities.splice(idx, 1);
          if (removed !== undefined) {
            const sIdx = states.findIndex((s) => s.entity_id === removed.entity_id);
            if (sIdx !== -1) states.splice(sIdx, 1);
          }
        }
        return Promise.resolve(toonOk({ outcome: "executed_verified" }));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-020"] };
    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: runner }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(cliCalls.some((call) => call[0] === "helpers" && call[1] === "update")).toBe(false);
    expect(stores.get("input_boolean")).toEqual([]);

    omitEntityForInputBoolean = false;
    cliCalls.length = 0;
    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: runner }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });

    states.length = 0;
    states.push({ entity_id: `input_boolean.ha_axi_probe_input_boolean_${runId}_updated`, state: "off", attributes: {} });
    cliCalls.length = 0;
    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: runner }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(cliCalls).toHaveLength(0);
  });

  it("finding 4: AC-011, AC-029, AC-030 and AC-010 recover and clean up raw creates when response drops after commit", async () => {
    const runId = "20261202_a9f4";
    const sensorPath = `/api/states/sensor.ha_axi_probe_${runId}`;
    const scriptPath = `/api/config/script/config/ha_axi_probe_${runId}`;
    const scenePath = `/api/config/scene/config/ha_axi_probe_${runId}`;
    let storedState: Record<string, unknown> | undefined;
    let storedScript: Record<string, unknown> | undefined;
    let storedScene: Record<string, unknown> | undefined;
    let helpers: { id: string; name: string }[] = [];
    let entities: { entity_id: string; platform: string; unique_id: string }[] = [];
    const deletes = { state: 0, script: 0, scene: 0, helper: 0 };
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f4": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_f4") }) },
        "GET /api/states": {
          handle: () => ({ status: 200, json: entities.map((row) => ({ entity_id: row.entity_id, state: "off", attributes: {} })) }),
        },
        [`GET ${sensorPath}*`]: {
          handle: () => (storedState === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedState }),
        },
        [`POST ${sensorPath}*`]: {
          handle: (req) => {
            storedState = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { reset: true };
          },
        },
        [`DELETE ${sensorPath}*`]: {
          handle: () => {
            deletes.state += 1;
            storedState = undefined;
            return { status: 200, json: {} };
          },
        },
        [`GET ${scriptPath}*`]: {
          handle: () => (storedScript === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedScript }),
        },
        [`POST ${scriptPath}*`]: {
          handle: (req) => {
            storedScript = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { reset: true };
          },
        },
        [`DELETE ${scriptPath}*`]: {
          handle: () => {
            deletes.script += 1;
            storedScript = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`GET ${scenePath}*`]: {
          handle: () => (storedScene === undefined ? { status: 404, text: "404: Not Found" } : { status: 200, json: storedScene }),
        },
        [`POST ${scenePath}*`]: {
          handle: (req) => {
            storedScene = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { reset: true };
          },
        },
        [`DELETE ${scenePath}*`]: {
          handle: () => {
            deletes.scene += 1;
            storedScene = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_f4" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_f4", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(helpers) }] },
        "input_boolean/create": {
          frames: () => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const name = String(msg["name"]);
            helpers.push({ id: "dropped_helper_1", name });
            entities.push({ entity_id: "input_boolean.dropped_helper_1", platform: "input_boolean", unique_id: "dropped_helper_1" });
            return [];
          },
          drop: true,
        },
        "input_boolean/delete": {
          frames: (id) => {
            deletes.helper += 1;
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
    for (const caseId of ["AC-011", "AC-029", "AC-030", "AC-010"] as const) {
      const config = { origin: fake.origin, runId, allowWrites: true, cases: [caseId] };
      await expect(
        runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), pythonBin }),
      ).rejects.toThrow();
    }
    expect(deletes).toEqual({ state: 1, script: 1, scene: 1, helper: 1 });
    expect(storedState).toBeUndefined();
    expect(storedScript).toBeUndefined();
    expect(storedScene).toBeUndefined();
    expect(helpers).toEqual([]);
    expect(entities).toEqual([]);
  });

  it("finding 5: notification drift during baseline snapshot collection stops with zero writes", async () => {
    const runId = "20261202_a9f5";
    const sensorPath = `/api/states/sensor.ha_axi_probe_${runId}`;
    const notifications: { notification_id: string; message: string }[] = [];

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET ${sensorPath}`]: {
          handle: () => {
            if (notifications.length === 0) {
              notifications.push({ notification_id: "http-login", message: "Drift during baseline" });
            }
            return { status: 404, text: "404: Not Found" };
          },
        },
        [`POST ${sensorPath}`]: { status: 200, json: { state: "ok" } },
        [`DELETE ${sensorPath}`]: { status: 200, json: {} },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }] },
      },
    });
    servers.push(fake);

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-011"] };
    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config) }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(fake.requests.filter((req) => req.method === "POST" || req.method === "DELETE")).toHaveLength(0);
  });

  it("finding 6: AC-010 fails when toggle returns 200 without changing state and P-017E fails when rename/label clear leaves residue", async () => {
    const runId = "20261202_a9f6";
    let helpers: { id: string; name: string }[] = [];
    let entities: { entity_id: string; platform: string; unique_id: string; labels: string[] }[] = [];
    let notifications: { notification_id: string; message: string }[] = [];
    const ref: { server?: FakeHa } = {};

    const fakeToggleNoop = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states": {
          handle: () => ({ status: 200, json: entities.map((row) => ({ entity_id: row.entity_id, state: "off", attributes: {} })) }),
        },
        "POST /api/services/input_boolean/toggle": { status: 200, json: [] },
        "POST /api/services/persistent_notification/create": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            notifications.push({ notification_id: String(body["notification_id"]), message: String(body["message"]) });
            return { status: 200, json: [] };
          },
        },
        "POST /api/services/persistent_notification/dismiss": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            notifications = notifications.filter((entry) => entry.notification_id !== body["notification_id"]);
            return { status: 200, json: [] };
          },
        },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }] },
        "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(helpers) }] },
        "input_boolean/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const name = String(msg["name"]);
            const item = { id: "bool_noop_1", name };
            helpers.push(item);
            entities.push({ entity_id: "input_boolean.bool_noop_1", platform: "input_boolean", unique_id: item.id, labels: [] });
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
    ref.server = fakeToggleNoop;
    servers.push(fakeToggleNoop);

    const ac010Config = { origin: fakeToggleNoop.origin, runId, allowWrites: true, cases: ["AC-010"] };
    await expect(
      runCommissioning({ config: ac010Config, token: TOKEN, caFile: fakeToggleNoop.caFile, cases: buildS8Cases(ac010Config) }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(helpers).toEqual([]);
    expect(sentWsTypes(fakeToggleNoop)).toContain("input_boolean/delete");

    for (const defect of ["keep_labels", "keep_old_id", "wrong_unique_id"] as const) {
      let pHelpers: { id: string; name: string }[] = [];
      let pEntities: { entity_id: string; platform: string; unique_id: string; labels: string[] }[] = [];
      let pLabels: { label_id: string; name: string }[] = [];
      let pFloors: { floor_id: string; name: string }[] = [];
      let pAreas: { area_id: string; name: string }[] = [];
      const device: { id: string; name: string; labels: string[]; modified_at: number } = {
        id: "disp_f6",
        name: "Disposable",
        labels: [],
        modified_at: 1700000000,
      };
      const pRef: { server?: FakeHa } = {};

      const pFake = await startFakeHa({
        token: TOKEN,
        routes: {
          "GET /api/states": {
            handle: () => ({ status: 200, json: pEntities.map((row) => ({ entity_id: row.entity_id, state: "off", attributes: {} })) }),
          },
        },
        ws: {
          "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
          "config/floor_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(pFloors) }] },
          "config/floor_registry/create": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              const item = { floor_id: "fl_1", name: String(msg["name"]) };
              pFloors.push(item);
              return [{ id, type: "result", success: true, result: structuredClone(item) }];
            },
          },
          "config/floor_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: pFloors[0] ?? null }] },
          "config/floor_registry/delete": {
            frames: (id) => {
              pFloors = [];
              return [{ id, type: "result", success: true, result: null }];
            },
          },
          "config/area_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(pAreas) }] },
          "config/area_registry/create": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              const item = { area_id: "ar_1", name: String(msg["name"]) };
              pAreas.push(item);
              return [{ id, type: "result", success: true, result: structuredClone(item) }];
            },
          },
          "config/area_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: pAreas[0] ?? null }] },
          "config/area_registry/delete": {
            frames: (id) => {
              pAreas = [];
              return [{ id, type: "result", success: true, result: null }];
            },
          },
          "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(pLabels) }] },
          "config/label_registry/create": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              const item = { label_id: `lbl_${String(pLabels.length + 1)}`, name: String(msg["name"]) };
              pLabels.push(item);
              return [{ id, type: "result", success: true, result: structuredClone(item) }];
            },
          },
          "config/label_registry/delete": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              pLabels = pLabels.filter((row) => row.label_id !== msg["label_id"]);
              return [{ id, type: "result", success: true, result: null }];
            },
          },
          "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(pHelpers) }] },
          "input_boolean/create": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              const item = { id: "p017e_storage_1", name: String(msg["name"]) };
              pHelpers.push(item);
              pEntities.push({ entity_id: "input_boolean.p017e_orig_1", platform: "input_boolean", unique_id: item.id, labels: [] });
              return [{ id, type: "result", success: true, result: structuredClone(item) }];
            },
          },
          "input_boolean/delete": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              const targetId = String(msg["input_boolean_id"]);
              pHelpers = pHelpers.filter((row) => row.id !== targetId);
              pEntities = pEntities.filter((row) => row.unique_id !== targetId && row.unique_id !== "unrelated_other");
              return [{ id, type: "result", success: true, result: null }];
            },
          },
          "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(pEntities) }] },
          "config/entity_registry/update": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              const found = pEntities.find((row) => row.entity_id === msg["entity_id"]);
              if (found !== undefined) {
                if (typeof msg["new_entity_id"] === "string") {
                  if (defect === "keep_labels") {
                    found.entity_id = msg["new_entity_id"];
                  } else if (defect === "keep_old_id") {
                    pEntities.push({
                      entity_id: msg["new_entity_id"],
                      platform: found.platform,
                      unique_id: found.unique_id,
                      labels: [],
                    });
                  } else {
                    found.entity_id = msg["new_entity_id"];
                    found.unique_id = "unrelated_other";
                    found.labels = [];
                  }
                } else if (Array.isArray(msg["labels"])) {
                  found.labels = msg["labels"].filter((entry): entry is string => typeof entry === "string");
                }
              }
              return [{ id, type: "result", success: true, result: pEntities[0] ?? null }];
            },
          },
          "config/device_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [structuredClone(device)] }] },
          "config/device_registry/update": {
            frames: (id) => {
              const msg = recordSchema.parse(pRef.server?.messages.at(-1));
              if (Array.isArray(msg["labels"])) {
                device.labels = msg["labels"].filter((entry): entry is string => typeof entry === "string");
                device.modified_at += 1;
              }
              return [{ id, type: "result", success: true, result: structuredClone(device) }];
            },
          },
        },
      });
      pRef.server = pFake;
      servers.push(pFake);

      const ac018Config = {
        origin: pFake.origin,
        runId,
        disposableDeviceId: "disp_f6",
        allowWrites: true,
        cases: ["AC-018"],
      };
      await expect(
        runCommissioning({ config: ac018Config, token: TOKEN, caFile: pFake.caFile, cases: buildS8Cases(ac018Config) }),
      ).rejects.toThrow(/P-017E entity rename\/label-clear/);
      expect(pHelpers).toEqual([]);
      expect(pLabels).toEqual([]);
    }
  });
});
