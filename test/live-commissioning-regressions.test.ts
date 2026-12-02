import { encode } from "@toon-format/toon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CommissioningError,
  commissioningConfigSchema,
  createLiveClient,
  runCommissioning,
  type AxiCliResult,
  type AxiCliRunner,
} from "../scripts/commissioning/harness.ts";
import { axiExecuteVerified, axiPreview } from "../scripts/commissioning/probes.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { buildEmptyValidBackupTar, getTestPyYaml603Python } from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa, type WsReply } from "./support/fake-ha.ts";

const TOKEN = "test-live-commissioning-regressions-token";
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

describe("S8 commissioning safety regressions (findings 1-8)", () => {
  it("finding 1a: AC-013 cleans up after READBACK_MISMATCH on create and preserves colliding automation on ALREADY_EXISTS", async () => {
    const runId = "20261201_f1a";
    const probeId = `ha_axi_probe_${runId}`;
    const path = `/api/config/automation/config/${probeId}`;
    let stored: Record<string, unknown> | undefined;
    let restDeleteCount = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f1a": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_f1a") }) },
        "GET /api/states": { status: 200, json: [] },
        [`GET ${path}*`]: {
          handle: () =>
            stored === undefined
              ? { status: 404, json: { message: "Resource not found" } }
              : { status: 200, json: stored },
        },
        [`DELETE ${path}*`]: {
          handle: () => {
            restDeleteCount += 1;
            stored = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_f1a" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_f1a", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const pythonBin = getTestPyYaml603Python();
    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };

    const mismatchRunner: AxiCliRunner = (args, runOptions) => {
      if (args[0] === "automations" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      if (args[0] === "automations" && args[1] === "create" && args.includes("--execute")) {
        stored = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        return Promise.resolve(toonError("READBACK_MISMATCH", "Write acknowledged but readback mismatched"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: mismatchRunner, pythonBin }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(restDeleteCount).toBe(1);
    expect(stored).toBeUndefined();

    const realCollision: Record<string, unknown> = { id: probeId, alias: "Real user automation" };
    const collisionRunner: AxiCliRunner = (args) => {
      if (args[0] === "automations" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      if (args[0] === "automations" && args[1] === "create" && args.includes("--execute")) {
        stored = realCollision;
        return Promise.resolve(toonError("ALREADY_EXISTS", "Automation already exists"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: collisionRunner, pythonBin }),
    ).rejects.toThrow();
    expect(restDeleteCount).toBe(1);
    expect(stored).toEqual(realCollision);
  });

  it("finding 1b: AC-022 cleans up after READBACK_MISMATCH on create and preserves colliding dashboard on ALREADY_EXISTS", async () => {
    const runId = "20261201_f1b";
    const dashboards: Record<string, unknown>[] = [];
    let deleteCount = 0;
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "lovelace/dashboards/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(dashboards) }] },
        "lovelace/dashboards/delete": {
          frames: (id) => {
            deleteCount += 1;
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const targetId = msg["dashboard_id"];
            const index = dashboards.findIndex((row) => row["id"] === targetId);
            if (index !== -1) dashboards.splice(index, 1);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "lovelace/config": {
          frames: (id) => [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }],
        },
      },
    });
    ref.server = fake;
    servers.push(fake);

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-022"] };

    const mismatchRunner: AxiCliRunner = (args, runOptions) => {
      if (args[0] === "dashboards" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      if (args[0] === "dashboards" && args[1] === "create" && args.includes("--execute")) {
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const urlPath = typeof body["url_path"] === "string" ? body["url_path"] : "";
        dashboards.push({ id: urlPath.replaceAll("-", "_"), url_path: urlPath, title: body["title"], mode: "storage" });
        return Promise.resolve(toonError("READBACK_MISMATCH", "Dashboard create readback mismatched"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: mismatchRunner }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(deleteCount).toBe(1);
    expect(dashboards).toEqual([]);

    let collidingRow: Record<string, unknown> | undefined;
    const collisionRunner: AxiCliRunner = (args, runOptions) => {
      if (args[0] === "dashboards" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      if (args[0] === "dashboards" && args[1] === "create" && args.includes("--execute")) {
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const urlPath = typeof body["url_path"] === "string" ? body["url_path"] : "";
        collidingRow = { id: urlPath.replaceAll("-", "_"), url_path: urlPath, title: "Real dashboard", mode: "storage" };
        dashboards.push(collidingRow);
        return Promise.resolve(toonError("ALREADY_EXISTS", "Dashboard already exists"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: collisionRunner }),
    ).rejects.toThrow();
    expect(deleteCount).toBe(1);
    expect(dashboards).toEqual([collidingRow]);
  });

  it("finding 2: AC-010 cleans up helper and notification when notification create drops after commit", async () => {
    const runId = "20261201_f2";
    let helpers: { id: string; name: string }[] = [];
    let entities: { entity_id: string; platform: string; unique_id: string; labels: string[]; state: string }[] = [];
    let notifications: { notification_id: string; title: string; message: string }[] = [];
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f4": { status: 200, body: buildEmptyValidBackupTar() },
        "GET /api/states": {
          handle: () => ({ status: 200, json: entities.map((row) => ({ entity_id: row.entity_id, state: row.state, attributes: {} })) }),
        },
        "POST /api/services/input_boolean/toggle": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            const target = entities.find((row) => row.entity_id === body["entity_id"]);
            if (target !== undefined) target.state = target.state === "off" ? "on" : "off";
            return { status: 200, json: [] };
          },
        },
        "POST /api/services/persistent_notification/create": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            notifications.push({
              notification_id: String(body["notification_id"]),
              title: String(body["title"]),
              message: String(body["message"]),
            });
            return { reset: true };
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
            const item = { id: name, name };
            helpers.push(item);
            entities.push({ entity_id: `input_boolean.${item.id}`, platform: "input_boolean", unique_id: item.id, labels: [], state: "off" });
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

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-010"] };
    let caught: unknown;
    try {
      await runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config) });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof CommissioningError) {
      expect(caught.code).not.toBe("UNEXPECTED_STATE_CHANGE");
    }
    expect(fake.requests.some((req) => req.method === "POST" && req.url === "/api/services/persistent_notification/create")).toBe(true);
    expect(fake.requests.some((req) => req.method === "POST" && req.url === "/api/services/persistent_notification/dismiss")).toBe(true);
    expect(helpers).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it("finding 3: preflights renamed entities and catches leftover entity registry rows in AC-020", async () => {
    const runId = "20261201_f3";
    const renamedRealEntity = `input_boolean.ha_axi_probe_flag_${runId}`;
    const entities: { entity_id: string; platform: string; unique_id: string; labels: string[] }[] = [
      { entity_id: renamedRealEntity, platform: "template", unique_id: "real_user_entity", labels: [] },
    ];

    const fakeCollision = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states": { status: 200, json: [{ entity_id: renamedRealEntity, state: "off", attributes: {} }] },
        "POST /api/services/input_boolean/toggle": { status: 200, json: [] },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "input_boolean/create": { frames: (id) => [{ id, type: "result", success: true, result: { id: `ha_axi_probe_flag_${runId}`, name: `ha_axi_probe_flag_${runId}` } }] },
        "input_boolean/delete": { frames: (id) => [{ id, type: "result", success: true, result: null }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
      },
    });
    servers.push(fakeCollision);

    const ac010Config = { origin: fakeCollision.origin, runId, allowWrites: true, cases: ["AC-010"] };
    await expect(
      runCommissioning({ config: ac010Config, token: TOKEN, caFile: fakeCollision.caFile, cases: buildS8Cases(ac010Config) }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(sentWsTypes(fakeCollision)).not.toContain("input_boolean/create");
    expect(fakeCollision.requests.some((req) => req.url.includes("toggle"))).toBe(false);

    const stores = new Map<string, Record<string, unknown>[]>();
    for (const type of HELPER_TYPES) stores.set(type, []);
    const ac020Entities: { entity_id: string; platform: string; unique_id: string }[] = [];
    const ws: Record<string, WsReply> = {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(ac020Entities) }] },
    };
    const ref: { server?: FakeHa } = {};
    for (const type of HELPER_TYPES) {
      ws[`${type}/list`] = { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(stores.get(type) ?? []) }] };
      ws[`${type}/create`] = {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const name = String(msg["name"]);
          const row: Record<string, unknown> = { ...msg, id: `${type}_storage_id`, name };
          delete row["type"];
          stores.get(type)?.push(row);
          ac020Entities.push({ entity_id: `${type}.${type}_custom_entity`, platform: type, unique_id: `${type}_storage_id` });
          return [{ id, type: "result", success: true, result: structuredClone(row) }];
        },
      };
      ws[`${type}/update`] = { frames: (id) => [{ id, type: "result", success: true, result: (stores.get(type) ?? [])[0] ?? null }] };
      ws[`${type}/delete`] = {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const targetId = msg[`${type}_id`];
          stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
          return [{ id, type: "result", success: true, result: null }];
        },
      };
    }

    const fakeLeftover = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states": { status: 200, json: [] },
      },
      ws,
    });
    ref.server = fakeLeftover;
    servers.push(fakeLeftover);

    const ac020Config = { origin: fakeLeftover.origin, runId, allowWrites: true, cases: ["AC-020"] };
    const helperRunner: AxiCliRunner = (args, runOptions) => {
      const isExecute = args.includes("--execute");
      if (args[0] === "helpers" && args[1] === "create") {
        const type = args[2] ?? "";
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-create" }));
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const row = { ...body, id: `${type}_storage_id` };
        stores.get(type)?.push(row);
        ac020Entities.push({ entity_id: `${type}.${type}_custom_entity`, platform: type, unique_id: `${type}_storage_id` });
        return Promise.resolve(toonOk({ outcome: "executed_verified", details: { id: `${type}_storage_id` } }));
      }
      if (args[0] === "helpers" && args[1] === "update") {
        const type = args[2] ?? "";
        const targetId = args[3] ?? "";
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-update" }));
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const list = stores.get(type) ?? [];
        const existing = list.find((row) => row["id"] === targetId);
        if (existing !== undefined) {
          Object.assign(existing, body);
          if (args.includes("--clear-icon")) delete existing["icon"];
        }
        return Promise.resolve(toonOk({ outcome: "executed_verified" }));
      }
      if (args[0] === "helpers" && args[1] === "delete") {
        const type = args[2] ?? "";
        const targetId = args[3] ?? "";
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-delete" }));
        stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
        return Promise.resolve(toonOk({ outcome: "executed_verified" }));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    await expect(
      runCommissioning({
        config: ac020Config,
        token: TOKEN,
        caFile: fakeLeftover.caFile,
        cases: buildS8Cases(ac020Config),
        runAxi: helperRunner,
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
  });

  it("finding 4: AC-013 and AC-030 refuse before any write when an unrelated automation or scene lacks an id", async () => {
    const runId = "20261201_f4";
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f4": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_f4") }) },
        "GET /api/states": {
          status: 200,
          json: [
            { entity_id: "automation.legacy_without_id", state: "on", attributes: { friendly_name: "Legacy" } },
            { entity_id: "scene.legacy_without_id", state: "scening", attributes: { friendly_name: "Legacy Scene" } },
          ],
        },
        [`GET /api/config/automation/config/ha_axi_probe_${runId}*`]: { status: 404, text: "404: Not Found" },
        [`GET /api/config/scene/config/ha_axi_probe_${runId}*`]: { status: 404, text: "404: Not Found" },
        [`POST /api/config/scene/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
        [`DELETE /api/config/scene/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_f4" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_f4", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const pythonBin = getTestPyYaml603Python();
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
          ac013Calls.push(args);
          return Promise.resolve(toonOk({ outcome: "preview", confirm: "unexpected" }));
        },
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(ac013Calls).toHaveLength(0);
    expect(fake.requests.filter((req) => req.method !== "GET")).toHaveLength(0);

    const ac030Config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-030"] };
    await expect(
      runCommissioning({ config: ac030Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac030Config), pythonBin }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_STATE_CHANGE" });
    expect(fake.requests.filter((req) => req.method !== "GET")).toHaveLength(0);
  });

  it("finding 5: AC-022 derives unique run-specific dashboard url_path slugs", () => {
    const config = { origin: "https://127.0.0.1:8123", runId: "20261201_f5", allowWrites: true, cases: ["AC-022"] };
    const first = buildS8Cases(config).find((item) => item.id === "AC-022")?.targets?.[0]?.id;
    const second = buildS8Cases(config).find((item) => item.id === "AC-022")?.targets?.[0]?.id;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
    expect(first).toContain("20261201-f5");
  });

  it("finding 6: AC-020 uses CLI update with --clear-icon and never sends icon: null", async () => {
    const runId = "20261201_f6";
    const stores = new Map<string, Record<string, unknown>[]>();
    for (const type of HELPER_TYPES) stores.set(type, []);
    let entities: { entity_id: string; platform: string; unique_id: string }[] = [];
    const ref: { server?: FakeHa } = {};

    const ws: Record<string, WsReply> = {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
    };
    for (const type of HELPER_TYPES) {
      ws[`${type}/list`] = { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(stores.get(type) ?? []) }] };
      ws[`${type}/create`] = {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const row: Record<string, unknown> = { ...msg, id: `${type}_probe` };
          delete row["type"];
          stores.get(type)?.push(row);
          entities.push({ entity_id: `${type}.${type}_probe`, platform: type, unique_id: `${type}_probe` });
          return [{ id, type: "result", success: true, result: structuredClone(row) }];
        },
      };
      ws[`${type}/update`] = {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          if (msg["icon"] === null) {
            return [{ id, type: "result", success: false, error: { code: "invalid_format", message: "expected string for dictionary value @ data['icon']" } }];
          }
          const list = stores.get(type) ?? [];
          const found = list.find((row) => row["id"] === msg[`${type}_id`]);
          if (found !== undefined) {
            for (const [k, v] of Object.entries(msg)) {
              if (k === "id" || k === "type" || k === `${type}_id`) continue;
              found[k] = v;
            }
            if (!Object.hasOwn(msg, "icon")) delete found["icon"];
          }
          return [{ id, type: "result", success: true, result: structuredClone(found ?? null) }];
        },
      };
      ws[`${type}/delete`] = {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const targetId = String(msg[`${type}_id`]);
          stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
          entities = entities.filter((row) => !(row.platform === type && row.unique_id === targetId));
          return [{ id, type: "result", success: true, result: null }];
        },
      };
    }

    const fake = await startFakeHa({
      token: TOKEN,
      routes: { "GET /api/states": { status: 200, json: [] } },
      ws,
    });
    ref.server = fake;
    servers.push(fake);

    const cliCalls: (readonly string[])[] = [];
    const runner: AxiCliRunner = (args, runOptions) => {
      cliCalls.push([...args]);
      const isExecute = args.includes("--execute");
      const type = args[2] ?? "";
      if (args[0] === "helpers" && args[1] === "create") {
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-create" }));
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const row = { ...body, id: `${type}_probe` };
        stores.get(type)?.push(row);
        entities.push({ entity_id: `${type}.${type}_probe`, platform: type, unique_id: `${type}_probe` });
        return Promise.resolve(toonOk({ outcome: "executed_verified", details: { id: `${type}_probe` } }));
      }
      if (args[0] === "helpers" && args[1] === "update") {
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-update" }));
        const targetId = args[3] ?? "";
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const found = (stores.get(type) ?? []).find((row) => row["id"] === targetId);
        if (found !== undefined) {
          Object.assign(found, body);
          if (args.includes("--clear-icon")) delete found["icon"];
        }
        return Promise.resolve(toonOk({ outcome: "executed_verified" }));
      }
      if (args[0] === "helpers" && args[1] === "delete") {
        if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-delete" }));
        const targetId = args[3] ?? "";
        stores.set(type, (stores.get(type) ?? []).filter((row) => row["id"] !== targetId));
        entities = entities.filter((row) => !(row.platform === type && row.unique_id === targetId));
        return Promise.resolve(toonOk({ outcome: "executed_verified" }));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-020"] };
    const summary = await runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: runner });
    expect(summary.completedCases).toEqual(["AC-020"]);
    expect(cliCalls.some((call) => call[0] === "helpers" && call[1] === "update" && call.includes("--clear-icon"))).toBe(true);
  });

  it("finding 7a: AC-007 asserts NOT_FOUND and AC-024/AC-025W assert read-only WRITE_DISABLED without sending writes", async () => {
    const runId = "20261201_f7a";
    let labels: { label_id: string; name: string }[] = [];
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f1a": { status: 200, body: buildEmptyValidBackupTar() },
        "GET /api/events": { status: 200, json: [] },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/states/sensor.ha_axi_missing_${runId}`]: { status: 404, json: { message: "Entity not found." } },
        [`POST /api/events/ha_axi_probe_raw_${runId}`]: { status: 200, json: { message: "Event fired." } },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(labels) }] },
        "config/label_registry/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const item = { label_id: "raw_lbl_1", name: String(msg["name"]) };
            labels.push(item);
            return [{ id, type: "result", success: true, result: structuredClone(item) }];
          },
        },
        "config/label_registry/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            labels = labels.filter((row) => row.label_id !== msg["label_id"]);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
      },
    });
    ref.server = fake;
    servers.push(fake);

    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-007", "AC-024", "AC-025W"] };
    const realClient = createLiveClient({ origin: fake.origin, token: TOKEN, caFile: fake.caFile, allowWrites: true });
    const observedCliCalls: { readonly args: readonly string[]; readonly readOnly: boolean }[] = [];
    const spyRunAxi: AxiCliRunner = (args, runOptions) => {
      observedCliCalls.push({ args: [...args], readOnly: runOptions?.readOnly === true });
      return realClient.runAxi(args, runOptions);
    };
    const summary = await runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), runAxi: spyRunAxi });
    expect(summary.completedCases).toEqual(["AC-007", "AC-024", "AC-025W"]);
    expect(
      observedCliCalls.some(
        (call) =>
          call.readOnly &&
          call.args[0] === "api" &&
          call.args[1] === "POST" &&
          call.args[2] === `/api/events/ha_axi_probe_raw_${runId}`,
      ),
    ).toBe(true);
    expect(
      observedCliCalls.some(
        (call) => call.readOnly && call.args[0] === "ws" && call.args[1] === "config/label_registry/create",
      ),
    ).toBe(true);
    expect(fake.requests.some((req) => req.method === "GET" && req.url === `/api/states/sensor.ha_axi_missing_${runId}`)).toBe(true);
    expect(fake.requests.filter((req) => req.method === "POST" && req.url === `/api/events/ha_axi_probe_raw_${runId}`)).toHaveLength(1);
    expect(sentWsTypes(fake).filter((type) => type === "config/label_registry/create")).toHaveLength(1);
    expect(labels).toEqual([]);
  });

  it("finding 7b: default spawning runner verifies create readback from fake state and arms cleanup on READBACK_MISMATCH", async () => {
    const runId = "20261201_f7b";
    const probeAuto = `ha_axi_probe_${runId}`;
    const autoPath = `/api/config/automation/config/${probeAuto}`;
    const initialBody = JSON.stringify({ alias: probeAuto, triggers: [], conditions: [], actions: [] });
    let storedAuto: Record<string, unknown> | undefined;
    let corruptReadback = false;
    let postCount = 0;
    let readbackGetCount = 0;
    let deleteCount = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_f1a": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_f1a") }) },
        "GET /api/states": { status: 200, json: [] },
        [`GET ${autoPath}*`]: {
          handle: () => {
            if (storedAuto === undefined) return { status: 404, json: { message: "Resource not found" } };
            readbackGetCount += 1;
            const payload = corruptReadback ? { ...storedAuto, alias: "corrupted-readback" } : storedAuto;
            return { status: 200, json: payload };
          },
        },
        [`POST ${autoPath}*`]: {
          handle: (req) => {
            postCount += 1;
            storedAuto = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE ${autoPath}*`]: {
          handle: () => {
            deleteCount += 1;
            storedAuto = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_f1a" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_f1a", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const client = createLiveClient({ origin: fake.origin, token: TOKEN, caFile: fake.caFile, allowWrites: true });
    const confirm = await axiPreview(client, ["automations", "create", probeAuto, "--stdin"], "AC-013", initialBody);
    const created = await axiExecuteVerified(client, ["automations", "create", probeAuto, "--stdin"], confirm, "AC-013", initialBody);
    expect(created.outcome).toBe("executed_verified");
    expect(postCount).toBe(1);
    expect(readbackGetCount).toBe(1);
    expect(storedAuto).toEqual({ id: probeAuto, alias: probeAuto, triggers: [], conditions: [], actions: [] });

    storedAuto = undefined;
    corruptReadback = true;
    const config = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };
    await expect(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), pythonBin: getTestPyYaml603Python() }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR", axiErrorCode: "READBACK_MISMATCH" });
    expect(postCount).toBe(2);
    expect(readbackGetCount).toBe(3);
    expect(deleteCount).toBe(1);
    expect(storedAuto).toBeUndefined();
  });

  it("finding 8: rejects unsafe runId values before any network traffic", async () => {
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: { "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] } },
    });
    servers.push(fake);

    const badRunIds = ["../escape", "a/b", "a\\b", ".", "..", "abc?x=1", "abc#frag", "UPPER", "", "a".repeat(33)];
    for (const badRunId of badRunIds) {
      expect(commissioningConfigSchema.safeParse({ origin: fake.origin, runId: badRunId }).success).toBe(false);
      await expect(
        runCommissioning({
          config: { origin: fake.origin, runId: badRunId, allowWrites: false },
          token: TOKEN,
          caFile: fake.caFile,
          cases: [],
        }),
      ).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    }
    expect(fake.requests).toHaveLength(0);
    expect(fake.messages).toHaveLength(0);
  });
});
