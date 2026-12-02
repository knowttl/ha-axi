import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode, encode } from "@toon-format/toon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CommissioningError,
  createLiveClient,
  runCommissioning,
  type AxiCliResult,
  type AxiCliRunner,
} from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { buildEmptyValidBackupTar, getTestPyYaml603Python } from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runNode } from "./support/run.ts";

const TOKEN = "test-live-commissioning-cases-token";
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

const recordSchema = z.record(z.string(), z.unknown());

const tempDirs: string[] = [];
const servers: FakeHa[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-commissioning-cases-"));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dir: string, config: Readonly<Record<string, unknown>>): string {
  const path = join(dir, "commissioning.json");
  writeFileSync(path, JSON.stringify(config), "utf8");
  return path;
}

function sentWsTypes(fake: FakeHa, fromIndex = 0): readonly unknown[] {
  return fake.messages
    .slice(fromIndex)
    .map((msg) => recordSchema.safeParse(msg))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data["type"]);
}

async function startHelperFake(options: {
  readonly skipDeleteType?: string;
  readonly initialInputBooleans?: readonly { id: string; name: string }[];
} = {}): Promise<{
  readonly fake: FakeHa;
  readonly stores: Map<string, Record<string, unknown>[]>;
  readonly entities: { entity_id: string; platform: string; unique_id: string }[];
  readonly runAxi: AxiCliRunner;
}> {
  const stores = new Map<string, Record<string, unknown>[]>();
  const entities: { entity_id: string; platform: string; unique_id: string }[] = [];
  for (const type of HELPER_TYPES) stores.set(type, []);
  if (options.initialInputBooleans !== undefined) {
    stores.set("input_boolean", options.initialInputBooleans.map((row) => ({ ...row })));
  }
  const ref: { server?: FakeHa } = {};

  const ws: Record<string, WsReply> = {
    "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
    "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
  };
  for (const type of HELPER_TYPES) {
    ws[`${type}/list`] = {
      frames: (id) => [{ id, type: "result", success: true, result: structuredClone(stores.get(type) ?? []) }],
    };
    ws[`${type}/create`] = {
      frames: (id) => {
        const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
        const body = msg.success ? { ...msg.data } : {};
        delete body["type"];
        const name = typeof body["name"] === "string" ? body["name"] : type;
        const item: Record<string, unknown> = { ...body, id: `${type}_stable_id`, name };
        stores.get(type)?.push(item);
        entities.push({ entity_id: `${type}.${type}_stable_id`, platform: type, unique_id: `${type}_stable_id` });
        return [{ id, type: "result", success: true, result: structuredClone(item) }];
      },
    };
    ws[`${type}/update`] = {
      frames: (id) => {
        const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
        if (msg.success && msg.data["icon"] === null) {
          return [{ id, type: "result", success: false, error: { code: "invalid_format", message: "expected string for dictionary value @ data['icon']" } }];
        }
        const list = stores.get(type) ?? [];
        if (msg.success) {
          const targetId = msg.data[`${type}_id`];
          const found = list.find((row) => row["id"] === targetId);
          if (found !== undefined) {
            for (const [k, v] of Object.entries(msg.data)) {
              if (k === "id" || k === "type" || k === `${type}_id`) continue;
              found[k] = v;
            }
            if (!Object.hasOwn(msg.data, "icon")) delete found["icon"];
          }
        }
        return [{ id, type: "result", success: true, result: list[0] ?? null }];
      },
    };
    ws[`${type}/delete`] = {
      frames: (id) => {
        const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
        if (msg.success && options.skipDeleteType !== type) {
          const targetId = msg.data[`${type}_id`];
          stores.set(
            type,
            (stores.get(type) ?? []).filter((row) => row["id"] !== targetId),
          );
          const idx = entities.findIndex((row) => row.platform === type && row.unique_id === targetId);
          if (idx !== -1) entities.splice(idx, 1);
        }
        return [{ id, type: "result", success: true, result: null }];
      },
    };
  }

  const fake = await startFakeHa({
    token: TOKEN,
    routes: {
      "GET /api/states": {
        handle: () => ({ status: 200, json: entities.map((row) => ({ entity_id: row.entity_id, state: "off", attributes: {} })) }),
      },
    },
    ws,
  });
  ref.server = fake;
  servers.push(fake);

  const runAxi: AxiCliRunner = (args, runOptions) => {
    const isExecute = args.includes("--execute");
    const type = args[2] ?? "";
    if (args[0] === "helpers" && args[1] === "create") {
      if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "c-create" }));
      const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
      const item: Record<string, unknown> = { ...body, id: `${type}_stable_id` };
      stores.get(type)?.push(item);
      entities.push({ entity_id: `${type}.${type}_stable_id`, platform: type, unique_id: `${type}_stable_id` });
      return Promise.resolve(toonOk({ outcome: "executed_verified", details: { id: `${type}_stable_id` } }));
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
      if (options.skipDeleteType !== type) {
        stores.set(
          type,
          (stores.get(type) ?? []).filter((row) => row["id"] !== targetId),
        );
        const idx = entities.findIndex((row) => row.platform === type && row.unique_id === targetId);
        if (idx !== -1) entities.splice(idx, 1);
      }
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    return Promise.resolve(toonError("UNEXPECTED_COMMAND", args.join(" ")));
  };

  return { fake, stores, entities, runAxi };
}

async function startP017eFake(options: {
  readonly failLabelCreate?: boolean;
  readonly leaveEntityOnDelete?: boolean;
  readonly initialEntities?: readonly { entity_id: string; labels: string[] }[];
} = {}): Promise<{
  readonly fake: FakeHa;
  readonly getHelpers: () => readonly { id: string; name: string }[];
  readonly getEntities: () => readonly { entity_id: string; labels: string[] }[];
}> {
  const device: { id: string; name: string; labels: string[]; modified_at: number } = {
    id: "disp_e",
    name: "Disposable",
    labels: [],
    modified_at: 1700000000,
  };
  let floors: { floor_id: string; name: string }[] = [];
  let areas: { area_id: string; name: string }[] = [];
  let labels: { label_id: string; name: string }[] = [];
  let helpers: { id: string; name: string }[] = [];
  let entities: { entity_id: string; platform?: string; unique_id?: string; labels: string[] }[] = (options.initialEntities ?? []).map((row) => ({
    entity_id: row.entity_id,
    labels: [...row.labels],
  }));
  const ref: { server?: FakeHa } = {};

  const fake = await startFakeHa({
    token: TOKEN,
    routes: {
      "GET /api/states": {
        handle: () => ({ status: 200, json: entities.map((row) => ({ entity_id: row.entity_id, state: "off", attributes: {} })) }),
      },
    },
    ws: {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      "config/floor_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(floors) }] },
      "config/floor_registry/create": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const item = { floor_id: "floor_1", name: msg.success && typeof msg.data["name"] === "string" ? msg.data["name"] : "floor" };
          floors.push(item);
          return [{ id, type: "result", success: true, result: structuredClone(item) }];
        },
      },
      "config/floor_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: floors[0] ?? null }] },
      "config/floor_registry/delete": {
        frames: (id) => {
          floors = [];
          return [{ id, type: "result", success: true, result: null }];
        },
      },
      "config/area_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(areas) }] },
      "config/area_registry/create": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const item = { area_id: "area_1", name: msg.success && typeof msg.data["name"] === "string" ? msg.data["name"] : "area" };
          areas.push(item);
          return [{ id, type: "result", success: true, result: structuredClone(item) }];
        },
      },
      "config/area_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: areas[0] ?? null }] },
      "config/area_registry/delete": {
        frames: (id) => {
          areas = [];
          return [{ id, type: "result", success: true, result: null }];
        },
      },
      "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(labels) }] },
      "config/label_registry/create": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const name = msg.success && typeof msg.data["name"] === "string" ? msg.data["name"] : "lbl";
          if (options.failLabelCreate === true && name.includes("p017e")) {
            return [{ id, type: "result", success: false, error: { code: "unknown_error", message: "label create failed" } }];
          }
          const item = { label_id: `lbl_${String(labels.length + 1)}`, name };
          labels.push(item);
          return [{ id, type: "result", success: true, result: structuredClone(item) }];
        },
      },
      "config/label_registry/delete": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const labelId = msg.success ? msg.data["label_id"] : undefined;
          labels = labels.filter((row) => row.label_id !== labelId);
          return [{ id, type: "result", success: true, result: null }];
        },
      },
      "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(helpers) }] },
      "input_boolean/create": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const name = msg.success && typeof msg.data["name"] === "string" ? msg.data["name"] : "probe";
          const item = { id: name, name };
          helpers.push(item);
          entities.push({ entity_id: `input_boolean.${item.id}`, platform: "input_boolean", unique_id: item.id, labels: [] });
          return [{ id, type: "result", success: true, result: structuredClone(item) }];
        },
      },
      "input_boolean/delete": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const targetId = msg.success && typeof msg.data["input_boolean_id"] === "string" ? msg.data["input_boolean_id"] : "";
          helpers = helpers.filter((row) => row.id !== targetId);
          if (options.leaveEntityOnDelete !== true) {
            entities = entities.filter((row) => !row.entity_id.startsWith(`input_boolean.${targetId}`));
          }
          return [{ id, type: "result", success: true, result: null }];
        },
      },
      "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
      "config/entity_registry/update": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          if (msg.success) {
            const found = entities.find((row) => row.entity_id === msg.data["entity_id"]);
            if (found !== undefined) {
              if (Array.isArray(msg.data["labels"])) {
                found.labels = msg.data["labels"].filter((item): item is string => typeof item === "string");
              }
              if (typeof msg.data["new_entity_id"] === "string") {
                found.entity_id = msg.data["new_entity_id"];
              }
            }
          }
          return [{ id, type: "result", success: true, result: entities[0] ?? null }];
        },
      },
      "config/device_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [structuredClone(device)] }] },
      "config/device_registry/update": {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          if (msg.success && Array.isArray(msg.data["labels"])) {
            device.labels = msg.data["labels"].filter((item): item is string => typeof item === "string");
            device.modified_at += 1;
          }
          return [{ id, type: "result", success: true, result: structuredClone(device) }];
        },
      },
    },
  });
  ref.server = fake;
  servers.push(fake);
  return { fake, getHelpers: () => helpers, getEntities: () => entities };
}

async function startDashboardFake(options: {
  readonly leaveConfigOnDelete?: boolean;
  readonly initialDashboards?: readonly Record<string, unknown>[];
} = {}): Promise<{
  readonly fake: FakeHa;
  readonly dashboards: Record<string, unknown>[];
  readonly configs: Map<string, Record<string, unknown>>;
}> {
  const dashboards: Record<string, unknown>[] = (options.initialDashboards ?? []).map((row) => structuredClone(row));
  const configs = new Map<string, Record<string, unknown>>();
  const ref: { server?: FakeHa } = {};

  const fake = await startFakeHa({
    token: TOKEN,
    routes: {},
    ws: {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      "lovelace/dashboards/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(dashboards) }] },
      "lovelace/dashboards/delete": {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const targetId = msg["dashboard_id"];
          const index = dashboards.findIndex((row) => row["id"] === targetId);
          const removed = index === -1 ? undefined : dashboards.splice(index, 1)[0];
          if (options.leaveConfigOnDelete !== true && removed !== undefined && typeof removed["url_path"] === "string") {
            configs.delete(removed["url_path"]);
          }
          return [{ id, type: "result", success: true, result: null }];
        },
      },
      "lovelace/config": {
        frames: (id) => {
          const msg = recordSchema.parse(ref.server?.messages.at(-1));
          const urlPath = typeof msg["url_path"] === "string" ? msg["url_path"] : "";
          const registered = dashboards.some((row) => row["url_path"] === urlPath);
          if (!registered) {
            return [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }];
          }
          const found = configs.get(urlPath);
          if (found !== undefined) {
            return [{ id, type: "result", success: true, result: structuredClone(found) }];
          }
          return [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }];
        },
      },
    },
  });
  ref.server = fake;
  servers.push(fake);
  return { fake, dashboards, configs };
}

function toonOk(payload: unknown): AxiCliResult {
  return { code: 0, stdout: encode(payload), stderr: "" };
}

function toonError(code: string, message: string): AxiCliResult {
  return { code: 1, stdout: encode({ error: { code, message } }), stderr: "" };
}

async function expectCommissioningError(promise: Promise<unknown>, code: string, messageFragment: string): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof CommissioningError &&
      error.code === code &&
      error.message.includes(messageFragment),
  );
}

function createScriptedAc013Runner(options: {
  readonly onCreate: (body: Record<string, unknown>) => void;
  readonly onUpdate: (body: Record<string, unknown>) => void;
  readonly onDelete: () => void;
  readonly duplicateCreateResult?: AxiCliResult;
  readonly staleUpdateResult?: AxiCliResult;
  readonly postDeleteGetResult?: AxiCliResult;
}): { readonly runAxi: AxiCliRunner; readonly calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  let created = false;
  let updatePreviews = 0;

  const runAxi: AxiCliRunner = (args, runOptions) => {
    calls.push([...args]);
    const isExecute = args.includes("--execute");
    if (args[0] === "automations" && args[1] === "create") {
      if (created && !isExecute) {
        return Promise.resolve(options.duplicateCreateResult ?? toonError("ALREADY_EXISTS", "Automation already exists"));
      }
      if (!isExecute) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      }
      created = true;
      options.onCreate(recordSchema.parse(JSON.parse(runOptions?.input ?? "{}")));
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    if (args[0] === "automations" && args[1] === "update") {
      if (!isExecute) {
        updatePreviews += 1;
        return Promise.resolve(toonOk({ outcome: "preview", confirm: updatePreviews === 1 ? "confirm-stale" : "confirm-update" }));
      }
      if (args.includes("confirm-stale")) {
        return Promise.resolve(options.staleUpdateResult ?? toonError("CONFIRMATION_MISMATCH", "Stale confirmation digest"));
      }
      options.onUpdate(recordSchema.parse(JSON.parse(runOptions?.input ?? "{}")));
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    if (args[0] === "automations" && args[1] === "delete") {
      if (!isExecute) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-delete" }));
      }
      created = false;
      options.onDelete();
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    if (args[0] === "automations" && args[1] === "get") {
      return Promise.resolve(options.postDeleteGetResult ?? toonError("NOT_FOUND", "Automation not found"));
    }
    return Promise.resolve(toonError("UNEXPECTED_COMMAND", args.join(" ")));
  };

  return { runAxi, calls };
}

function createScriptedAc022Runner(options: {
  readonly urlPath: string;
  readonly onCreate: (row: Record<string, unknown>) => void;
  readonly onSave: (config: Record<string, unknown>) => void;
  readonly onDelete: () => void;
  readonly strategyRefusalResult?: AxiCliResult;
  readonly staleRefusalResult?: AxiCliResult;
  readonly readbackResult?: AxiCliResult;
}): { readonly runAxi: AxiCliRunner; readonly calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const canonicalId = options.urlPath.replaceAll("-", "_");
  let hasStrategy = false;
  let replacePreviews = 0;

  const runAxi: AxiCliRunner = (args, runOptions) => {
    calls.push([...args]);
    const isExecute = args.includes("--execute");
    const replaceStrategy = args.includes("--replace-strategy");
    if (args[0] === "dashboards" && args[1] === "create") {
      if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-create" }));
      const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
      options.onCreate({
        id: canonicalId,
        url_path: options.urlPath,
        title: body["title"],
        mode: "storage",
        require_admin: body["require_admin"] ?? false,
        show_in_sidebar: body["show_in_sidebar"] ?? true,
      });
      return Promise.resolve(toonOk({ outcome: "executed_verified", details: { dashboard_id: canonicalId, url_path: options.urlPath } }));
    }
    if (args[0] === "dashboards" && args[1] === "update") {
      if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-update" }));
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    if (args[0] === "dashboards" && args[1] === "save") {
      const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
      if (!isExecute) {
        if (hasStrategy && !replaceStrategy) {
          return Promise.resolve(options.strategyRefusalResult ?? toonError("STRATEGY_OVERWRITE_REFUSED", "Pass --replace-strategy"));
        }
        if (replaceStrategy) {
          replacePreviews += 1;
          const confirm = replacePreviews === 1 ? "confirm-stale" : replacePreviews === 2 ? "confirm-swap" : "confirm-replace";
          return Promise.resolve(toonOk({ outcome: "preview", confirm }));
        }
        return Promise.resolve(toonOk({ outcome: "preview", confirm: body["strategy"] !== undefined ? "confirm-strategy" : "confirm-views" }));
      }
      if (args.includes("confirm-stale")) {
        return Promise.resolve(options.staleRefusalResult ?? toonError("CONFIRMATION_MISMATCH", "Stale confirmation digest"));
      }
      hasStrategy = body["strategy"] !== undefined;
      options.onSave(body);
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    if (args[0] === "dashboards" && args[1] === "get") {
      return Promise.resolve(options.readbackResult ?? toonOk({ kind: "views" }));
    }
    if (args[0] === "dashboards" && args[1] === "delete") {
      if (!isExecute) return Promise.resolve(toonOk({ outcome: "preview", confirm: "confirm-delete" }));
      options.onDelete();
      return Promise.resolve(toonOk({ outcome: "executed_verified" }));
    }
    return Promise.resolve(toonError("UNEXPECTED_COMMAND", args.join(" ")));
  };

  return { runAxi, calls };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("live commissioning case safety regressions", () => {
  it("AC-020 completes a clean helper lifecycle across all nine types", async () => {
    const { fake, runAxi } = await startHelperFake();
    const config = {
      origin: fake.origin,
      runId: "20261201_ac020",
      allowWrites: true,
      cases: ["AC-020"],
    };

    const summary = await runCommissioning({
      config,
      token: TOKEN,
      caFile: fake.caFile,
      cases: buildS8Cases(config),
      runAxi,
    });
    expect(summary.completedCases).toEqual(["AC-020"]);
  });

  it("AC-020 catches a leftover renamed helper after delete", async () => {
    const { fake, runAxi } = await startHelperFake({ skipDeleteType: "input_boolean" });
    const config = {
      origin: fake.origin,
      runId: "20261201_ac020",
      allowWrites: true,
      cases: ["AC-020"],
    };

    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi,
      }),
      "UNEXPECTED_STATE_CHANGE",
      "input_boolean",
    );
  });

  it("AC-020 refuses before creating when a pre-existing updated helper name exists", async () => {
    const { fake, runAxi } = await startHelperFake({
      initialInputBooleans: [{ id: "preexisting_id", name: "ha_axi_probe_input_boolean_20261201_ac020 updated" }],
    });
    const config = {
      origin: fake.origin,
      runId: "20261201_ac020",
      allowWrites: true,
      cases: ["AC-020"],
    };

    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi,
      }),
      "UNEXPECTED_STATE_CHANGE",
      "input_boolean",
    );
    expect(sentWsTypes(fake)).not.toContain("input_boolean/create");
  });

  it("P-017E cleans up its temporary helper when label creation fails", async () => {
    const { fake, getHelpers, getEntities } = await startP017eFake({ failLabelCreate: true });
    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_p017e",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      disposableDeviceIds: ["disp_e"],
      allowWrites: true,
      cases: ["AC-018"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const labelFailRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(labelFailRun.code).toBe(1);
    expect(labelFailRun.stderr).toContain("label create failed");
    expect(getHelpers()).toEqual([]);
    expect(getEntities()).toEqual([]);
  });

  it("P-017E refuses before creating when the renamed entity already exists", async () => {
    const { fake } = await startP017eFake({
      initialEntities: [{ entity_id: "input_boolean.ha_axi_probe_p017e_20261201_p017e_renamed", labels: [] }],
    });
    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_p017e",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      disposableDeviceIds: ["disp_e"],
      allowWrites: true,
      cases: ["AC-018"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const renameConflictRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(renameConflictRun.code).toBe(1);
    expect(renameConflictRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(renameConflictRun.stderr).toContain("input_boolean.ha_axi_probe_p017e_20261201_p017e_renamed");
    expect(sentWsTypes(fake)).not.toContain("input_boolean/create");
  });

  it("P-017E catches a leftover renamed entity after helper deletion", async () => {
    const { fake } = await startP017eFake({ leaveEntityOnDelete: true });
    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_p017e",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      disposableDeviceIds: ["disp_e"],
      allowWrites: true,
      cases: ["AC-018"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const leftoverEntityRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(leftoverEntityRun.code).toBe(1);
    expect(leftoverEntityRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(leftoverEntityRun.stderr).toMatch(/input_boolean\.ha_axi_probe_p017e_20261201_p017e_[0-9a-f]+_renamed/);
  });

  it("AC-013 issues the exact guarded CLI sequence and fails when any refusal code is missing or wrong", async () => {
    const probeId = "ha_axi_probe_20261201_ac013";
    const path = `/api/config/automation/config/${probeId}`;
    let stored: Record<string, unknown> | undefined;
    let restDeleteCount = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_ac013": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_ac013") }) },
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
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_ac013" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_ac013", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const pythonBin = getTestPyYaml603Python();
    const config = {
      origin: fake.origin,
      runId: "20261201_ac013",
      allowWrites: true,
      cases: ["AC-013"],
    };

    const happy = createScriptedAc013Runner({
      onCreate: (body) => {
        stored = body;
      },
      onUpdate: (body) => {
        stored = body;
      },
      onDelete: () => {
        stored = undefined;
      },
    });
    const summary = await runCommissioning({
      config,
      token: TOKEN,
      caFile: fake.caFile,
      cases: buildS8Cases(config),
      runAxi: happy.runAxi,
      pythonBin,
    });
    expect(summary.completedCases).toEqual(["AC-013"]);
    expect(stored).toBeUndefined();
    const attemptId = happy.calls[0]?.[2] ?? "";
    expect(attemptId.startsWith(`${probeId}_`)).toBe(true);
    expect(happy.calls).toEqual([
      ["automations", "create", attemptId, "--stdin"],
      ["automations", "create", attemptId, "--stdin", "--execute", "--confirm", "confirm-create"],
      ["automations", "create", attemptId, "--stdin"],
      ["automations", "update", attemptId, "--stdin"],
      ["automations", "update", attemptId, "--stdin"],
      ["automations", "update", attemptId, "--stdin", "--execute", "--confirm", "confirm-update"],
      ["automations", "update", attemptId, "--stdin", "--execute", "--confirm", "confirm-stale"],
      ["automations", "delete", attemptId],
      ["automations", "delete", attemptId, "--execute", "--confirm", "confirm-delete"],
      ["automations", "get", attemptId],
    ]);

    const missingDuplicateRefusal = createScriptedAc013Runner({
      onCreate: (body) => {
        stored = body;
      },
      onUpdate: (body) => {
        stored = body;
      },
      onDelete: () => {
        stored = undefined;
      },
      duplicateCreateResult: toonOk({ outcome: "preview", confirm: "unexpected" }),
    });
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi: missingDuplicateRefusal.runAxi,
        pythonBin,
      }),
      "UPSTREAM_ERROR",
      "ALREADY_EXISTS",
    );
    expect(restDeleteCount).toBe(1);
    expect(stored).toBeUndefined();

    const wrongStaleRefusal = createScriptedAc013Runner({
      onCreate: (body) => {
        stored = body;
      },
      onUpdate: (body) => {
        stored = body;
      },
      onDelete: () => {
        stored = undefined;
      },
      staleUpdateResult: toonError("WRONG_CODE", "wrong error"),
    });
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi: wrongStaleRefusal.runAxi,
        pythonBin,
      }),
      "UPSTREAM_ERROR",
      "CONFIRMATION_MISMATCH",
    );
    expect(restDeleteCount).toBe(2);
    expect(stored).toBeUndefined();

    const missingNotFound = createScriptedAc013Runner({
      onCreate: (body) => {
        stored = body;
      },
      onUpdate: (body) => {
        stored = body;
      },
      onDelete: () => {
        stored = undefined;
      },
      postDeleteGetResult: toonOk({ id: probeId }),
    });
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        runAxi: missingNotFound.runAxi,
        pythonBin,
      }),
      "UPSTREAM_ERROR",
      "NOT_FOUND",
    );
  });

  it("AC-022 issues the exact guarded CLI sequence and fails when any refusal code is missing or wrong", async () => {
    const { fake, dashboards, configs } = await startDashboardFake();

    const config = {
      origin: fake.origin,
      runId: "20261201_ac022",
      allowWrites: true,
      cases: ["AC-022"],
    };
    const cases = buildS8Cases(config);
    const urlPath = cases.find((item) => item.id === "AC-022")?.targets?.[0]?.id.slice("dashboard:".length) ?? "";

    const happy = createScriptedAc022Runner({
      urlPath,
      onCreate: (row) => {
        dashboards.push(row);
      },
      onSave: (saved) => {
        configs.set(urlPath, saved);
      },
      onDelete: () => {
        dashboards.length = 0;
        configs.delete(urlPath);
      },
    });
    const summary = await runCommissioning({
      config,
      token: TOKEN,
      caFile: fake.caFile,
      cases,
      runAxi: happy.runAxi,
    });
    expect(summary.completedCases).toEqual(["AC-022"]);
    expect(dashboards).toEqual([]);
    expect(configs.size).toBe(0);
    expect(happy.calls).toEqual([
      ["dashboards", "create", "--stdin"],
      ["dashboards", "create", "--stdin", "--execute", "--confirm", "confirm-create"],
      ["dashboards", "update", "--url-path", urlPath, "--stdin"],
      ["dashboards", "update", "--url-path", urlPath, "--stdin", "--execute", "--confirm", "confirm-update"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--execute", "--confirm", "confirm-views"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--execute", "--confirm", "confirm-strategy"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--replace-strategy"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--replace-strategy"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--replace-strategy", "--execute", "--confirm", "confirm-swap"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--replace-strategy", "--execute", "--confirm", "confirm-stale"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--replace-strategy"],
      ["dashboards", "save", "--url-path", urlPath, "--stdin", "--replace-strategy", "--execute", "--confirm", "confirm-replace"],
      ["dashboards", "get", "--url-path", urlPath],
      ["dashboards", "delete", "--url-path", urlPath],
      ["dashboards", "delete", "--url-path", urlPath, "--execute", "--confirm", "confirm-delete"],
    ]);

    const missingStrategyRefusal = createScriptedAc022Runner({
      urlPath,
      onCreate: (row) => {
        dashboards.push(row);
      },
      onSave: (saved) => {
        configs.set(urlPath, saved);
      },
      onDelete: () => {
        dashboards.length = 0;
        configs.delete(urlPath);
      },
      strategyRefusalResult: toonOk({ outcome: "preview", confirm: "unexpected" }),
    });
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases,
        runAxi: missingStrategyRefusal.runAxi,
      }),
      "UPSTREAM_ERROR",
      "STRATEGY_OVERWRITE_REFUSED",
    );
    expect(dashboards).toEqual([]);
    expect(configs.size).toBe(0);

    const wrongStaleRefusal = createScriptedAc022Runner({
      urlPath,
      onCreate: (row) => {
        dashboards.push(row);
      },
      onSave: (saved) => {
        configs.set(urlPath, saved);
      },
      onDelete: () => {
        dashboards.length = 0;
        configs.delete(urlPath);
      },
      staleRefusalResult: toonError("WRONG_CODE", "wrong error"),
    });
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases,
        runAxi: wrongStaleRefusal.runAxi,
      }),
      "UPSTREAM_ERROR",
      "CONFIRMATION_MISMATCH",
    );
    expect(dashboards).toEqual([]);
    expect(configs.size).toBe(0);
  });

  it("AC-022 rejects a pre-existing canonical dashboard path before creating", async () => {
    const config = {
      origin: "https://127.0.0.1:1",
      runId: "20261201_ac022",
      allowWrites: true,
      cases: ["AC-022"],
    };
    const cases = buildS8Cases(config);
    const urlPath = cases.find((item) => item.id === "AC-022")?.targets?.[0]?.id.slice("dashboard:".length) ?? "";
    const canonicalId = urlPath.replaceAll("-", "_");
    const { fake } = await startDashboardFake({
      initialDashboards: [{ id: canonicalId, url_path: canonicalId, title: "Canonical", mode: "storage" }],
    });

    await expectCommissioningError(
      runCommissioning({
        config: { ...config, origin: fake.origin },
        token: TOKEN,
        caFile: fake.caFile,
        cases,
      }),
      "UNEXPECTED_STATE_CHANGE",
      "registered",
    );
    expect(sentWsTypes(fake)).not.toContain("lovelace/dashboards/create");
  });

  it("AC-022 models core unregistered config lookup order and catches leftover registered dashboard after delete", async () => {
    const { fake, dashboards, configs } = await startDashboardFake({ leaveConfigOnDelete: true });
    const config = {
      origin: fake.origin,
      runId: "20261201_ac022",
      allowWrites: true,
      cases: ["AC-022"],
    };
    const cases = buildS8Cases(config);
    const urlPath = cases.find((item) => item.id === "AC-022")?.targets?.[0]?.id.slice("dashboard:".length) ?? "";

    configs.set(urlPath, { views: [] });
    const client = createLiveClient({ origin: fake.origin, token: TOKEN, caFile: fake.caFile });
    await expect(client.ws("lovelace/config", { url_path: urlPath })).rejects.toMatchObject({ wsErrorCode: "config_not_found" });
    configs.clear();

    const leftoverScripted = createScriptedAc022Runner({
      urlPath,
      onCreate: (row) => {
        dashboards.push(row);
      },
      onSave: (saved) => {
        configs.set(urlPath, saved);
      },
      onDelete: () => undefined,
    });

    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases,
        runAxi: leftoverScripted.runAxi,
      }),
      "UNEXPECTED_STATE_CHANGE",
      "registered",
    );
  });

  it("spawns the real CLI through runAxi for a duplicate-create refusal smoke check", async () => {
    const probeId = "ha_axi_probe_spawn_smoke";
    const path = `/api/config/automation/config/${probeId}`;
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET ${path}`]: { status: 200, json: { id: probeId, alias: probeId, triggers: [], conditions: [], actions: [] } },
      },
      ws: {},
    });
    servers.push(fake);

    const client = createLiveClient({ origin: fake.origin, token: TOKEN, caFile: fake.caFile, allowWrites: true });
    const result = await client.runAxi(["automations", "create", probeId, "--stdin"], {
      input: JSON.stringify({ alias: probeId, triggers: [], conditions: [], actions: [] }),
    });
    expect(result.code).not.toBe(0);
    const parsed = z.object({ error: z.object({ code: z.string() }) }).parse(decode(result.stdout));
    expect(parsed.error.code).toBe("ALREADY_EXISTS");
    expect(fake.requests.some((req) => req.method === "GET" && req.url === path)).toBe(true);
  });

  it("refuses cross-origin REST paths and handles disposableDeviceIds selection", async () => {
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const client = createLiveClient({ origin: fake.origin, token: TOKEN, caFile: fake.caFile });
    await expect(client.rest({ method: "GET", path: "https://other.example/api/" })).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    await expect(client.rest({ method: "GET", path: "//other.example/api/" })).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    expect(fake.requests).toHaveLength(0);

    const dir = makeTempDir();
    const ambiguousConfig = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_ambig",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      disposableDeviceIds: ["dev_a", "dev_b"],
      allowWrites: true,
      cases: ["P-017D"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });
    const ambigRun = await runNode(["scripts/live-commissioning.ts", "--config", ambiguousConfig], env);
    expect(ambigRun.code).toBe(1);
    expect(ambigRun.stderr).toContain("DISPOSABLE_DEVICE_REQUIRED");
    expect(fake.messages).toHaveLength(0);
  });
});
