import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createLiveClient } from "../scripts/commissioning/harness.ts";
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
const summarySchema = z.object({
  runId: z.string(),
  completedCases: z.array(z.string()),
  baselineNotificationCount: z.number(),
});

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
  it("AC-020 catches leftover renamed helpers and pre-existing updated names", async () => {
    const stores = new Map<string, { id: string; name: string }[]>();
    for (const type of HELPER_TYPES) stores.set(type, []);
    let skipDeleteType: string | undefined;
    const ref: { server?: FakeHa } = {};

    const ws: Record<string, WsReply> = {
      "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
    };
    for (const type of HELPER_TYPES) {
      ws[`${type}/list`] = {
        frames: (id) => [{ id, type: "result", success: true, result: structuredClone(stores.get(type) ?? []) }],
      };
      ws[`${type}/create`] = {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const name = msg.success && typeof msg.data["name"] === "string" ? msg.data["name"] : type;
          const item = { id: `${type}_stable_id`, name };
          stores.get(type)?.push(item);
          return [{ id, type: "result", success: true, result: structuredClone(item) }];
        },
      };
      ws[`${type}/update`] = {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          const list = stores.get(type) ?? [];
          if (msg.success) {
            const targetId = msg.data[`${type}_id`];
            const found = list.find((row) => row.id === targetId);
            if (found !== undefined && typeof msg.data["name"] === "string") {
              found.name = msg.data["name"];
            }
          }
          return [{ id, type: "result", success: true, result: list[0] ?? null }];
        },
      };
      ws[`${type}/delete`] = {
        frames: (id) => {
          const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
          if (msg.success && skipDeleteType !== type) {
            const targetId = msg.data[`${type}_id`];
            stores.set(
              type,
              (stores.get(type) ?? []).filter((row) => row.id !== targetId),
            );
          }
          return [{ id, type: "result", success: true, result: null }];
        },
      };
    }

    const fake = await startFakeHa({ token: TOKEN, routes: {}, ws });
    ref.server = fake;
    servers.push(fake);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_ac020",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: true,
      cases: ["AC-020"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const cleanRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(cleanRun.code).toBe(0);
    expect(summarySchema.parse(JSON.parse(cleanRun.stdout)).completedCases).toEqual(["AC-020"]);

    skipDeleteType = "input_boolean";
    const leftoverRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(leftoverRun.code).toBe(1);
    expect(leftoverRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    skipDeleteType = undefined;
    stores.set("input_boolean", []);

    stores.get("input_boolean")?.push({ id: "preexisting_id", name: "ha_axi_probe_input_boolean_20261201_ac020 updated" });
    const countBefore = fake.messages.length;
    const preExistingRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(preExistingRun.code).toBe(1);
    expect(preExistingRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    const sentTypes = fake.messages
      .slice(countBefore)
      .map((msg) => recordSchema.safeParse(msg))
      .filter((parsed) => parsed.success)
      .map((parsed) => parsed.data["type"]);
    expect(sentTypes).not.toContain("input_boolean/create");
  });

  it("P-017E checks entity registry rows before/after and cleans up helper when label creation fails", async () => {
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
    let entities: { entity_id: string; labels: string[] }[] = [];
    let failP017eLabelCreate = false;
    let leaveEntityOnDelete = false;
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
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
            if (failP017eLabelCreate && name.includes("p017e")) {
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
            entities.push({ entity_id: `input_boolean.${item.id}`, labels: [] });
            return [{ id, type: "result", success: true, result: structuredClone(item) }];
          },
        },
        "input_boolean/delete": {
          frames: (id) => {
            const msg = recordSchema.safeParse(ref.server?.messages.at(-1));
            const targetId = msg.success && typeof msg.data["input_boolean_id"] === "string" ? msg.data["input_boolean_id"] : "";
            helpers = helpers.filter((row) => row.id !== targetId);
            if (!leaveEntityOnDelete) {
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

    failP017eLabelCreate = true;
    const labelFailRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(labelFailRun.code).toBe(1);
    expect(labelFailRun.stderr).toContain("label create failed");
    expect(helpers).toEqual([]);
    expect(entities).toEqual([]);
    failP017eLabelCreate = false;

    entities.push({ entity_id: "input_boolean.ha_axi_probe_p017e_20261201_p017e_renamed", labels: [] });
    const countBeforeConflict = fake.messages.length;
    const renameConflictRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(renameConflictRun.code).toBe(1);
    expect(renameConflictRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(renameConflictRun.stderr).toContain("input_boolean.ha_axi_probe_p017e_20261201_p017e_renamed");
    const conflictTypes = fake.messages
      .slice(countBeforeConflict)
      .map((msg) => recordSchema.safeParse(msg))
      .filter((parsed) => parsed.success)
      .map((parsed) => parsed.data["type"]);
    expect(conflictTypes).not.toContain("input_boolean/create");
    entities = [];

    leaveEntityOnDelete = true;
    const leftoverEntityRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(leftoverEntityRun.code).toBe(1);
    expect(leftoverEntityRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(leftoverEntityRun.stderr).toContain("input_boolean.ha_axi_probe_p017e_20261201_p017e_renamed");
  });

  it("AC-013 runs duplicate-create and stale-confirmation refusals through the guarded CLI path", async () => {
    const probeId = "ha_axi_probe_20261201_ac013";
    const path = `/api/config/automation/config/${probeId}`;
    let stored: Record<string, unknown> | undefined;
    let postCount = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/states": { status: 200, json: [] },
        [`GET ${path}`]: {
          handle: () =>
            stored === undefined
              ? { status: 404, json: { message: "Resource not found" } }
              : { status: 200, json: stored },
        },
        [`POST ${path}`]: {
          handle: (req) => {
            postCount += 1;
            stored = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE ${path}`]: {
          handle: () => {
            stored = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_ac013",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: true,
      cases: ["AC-013"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const run = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(run.code).toBe(0);
    expect(summarySchema.parse(JSON.parse(run.stdout)).completedCases).toEqual(["AC-013"]);
    expect(postCount).toBe(2);
    expect(stored).toBeUndefined();
  });

  it("AC-022 checks canonical path, verifies saved config cleanup, and runs strategy-overwrite and stale-confirmation guards", async () => {
    let dashboards: Record<string, unknown>[] = [];
    const configs = new Map<string, Record<string, unknown>>();
    let leaveConfigOnDelete = false;
    let saveCount = 0;
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "lovelace/dashboards/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(dashboards) }] },
        "lovelace/dashboards/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const urlPath = typeof msg["url_path"] === "string" ? msg["url_path"] : "";
            const row: Record<string, unknown> = {
              id: urlPath.replaceAll("-", "_"),
              url_path: urlPath,
              title: msg["title"],
              mode: "storage",
              require_admin: msg["require_admin"] ?? false,
              show_in_sidebar: msg["show_in_sidebar"] ?? true,
            };
            dashboards.push(row);
            return [{ id, type: "result", success: true, result: structuredClone(row) }];
          },
        },
        "lovelace/dashboards/update": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const targetId = msg["dashboard_id"];
            dashboards = dashboards.map((row) => (row["id"] === targetId ? { ...row, title: msg["title"] } : row));
            return [{ id, type: "result", success: true, result: dashboards.find((row) => row["id"] === targetId) ?? null }];
          },
        },
        "lovelace/dashboards/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const targetId = msg["dashboard_id"];
            const removed = dashboards.find((row) => row["id"] === targetId);
            dashboards = dashboards.filter((row) => row["id"] !== targetId);
            if (!leaveConfigOnDelete && removed !== undefined && typeof removed["url_path"] === "string") {
              configs.delete(removed["url_path"]);
            }
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "lovelace/config": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const urlPath = typeof msg["url_path"] === "string" ? msg["url_path"] : "";
            const found = configs.get(urlPath);
            if (found !== undefined) {
              return [{ id, type: "result", success: true, result: structuredClone(found) }];
            }
            return [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }];
          },
        },
        "lovelace/config/save": {
          frames: (id) => {
            saveCount += 1;
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const urlPath = typeof msg["url_path"] === "string" ? msg["url_path"] : "";
            configs.set(urlPath, recordSchema.parse(msg["config"]));
            return [{ id, type: "result", success: true, result: null }];
          },
        },
      },
    });
    ref.server = fake;
    servers.push(fake);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_ac022",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: true,
      cases: ["AC-022"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const passRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(passRun.code).toBe(0);
    expect(summarySchema.parse(JSON.parse(passRun.stdout)).completedCases).toEqual(["AC-022"]);
    expect(saveCount).toBe(4);
    expect(dashboards).toEqual([]);
    expect(configs.size).toBe(0);

    dashboards.push({ id: "ha_axi_probe_20261201ac022", url_path: "ha_axi_probe_20261201ac022", title: "Canonical", mode: "storage" });
    const beforeConflictCount = fake.messages.length;
    const canonicalConflictRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(canonicalConflictRun.code).toBe(1);
    expect(canonicalConflictRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    const conflictTypes = fake.messages
      .slice(beforeConflictCount)
      .map((msg) => recordSchema.safeParse(msg))
      .filter((parsed) => parsed.success)
      .map((parsed) => parsed.data["type"]);
    expect(conflictTypes).not.toContain("lovelace/dashboards/create");
    dashboards = [];

    leaveConfigOnDelete = true;
    const leftoverConfigRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(leftoverConfigRun.code).toBe(1);
    expect(leftoverConfigRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(leftoverConfigRun.stderr).toContain("dashboard config");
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
