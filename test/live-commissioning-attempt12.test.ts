import { encode } from "@toon-format/toon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  inspectStoredCollectionFromFiles,
  loadHomeAssistantBackupFiles,
  parseTar,
} from "../scripts/commissioning/backup-config.ts";
import {
  CommissioningError,
  commissioningConfigSchema,
  runCommissioning,
  type AxiCliResult,
  type AxiCliRunner,
  type CommissioningCase,
  type CommissioningConfig,
  type CommissioningErrorCode,
} from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import {
  buildEmptyValidBackupTar,
  buildHaBackupTar,
  getTestPyYaml603Python,
  makeTestPythonWithPyYamlVersion,
} from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa } from "./support/fake-ha.ts";

const TOKEN = "test-attempt12-regressions-token";
const recordSchema = z.record(z.string(), z.unknown());
const PY_603 = getTestPyYaml603Python();

const servers: FakeHa[] = [];

function toonOk(payload: unknown): AxiCliResult {
  return { code: 0, stdout: encode(payload), stderr: "" };
}

function toonError(code: string, message: string): AxiCliResult {
  return { code: 1, stdout: encode({ error: { code, message } }), stderr: "" };
}

function nowIso(): string {
  return new Date().toISOString();
}

async function expectCommissioningError(
  promise: Promise<unknown>,
  expectedCode: CommissioningErrorCode,
  pattern: RegExp,
): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected CommissioningError(${expectedCode}) matching ${String(pattern)}`);
  } catch (error) {
    expect(error).toBeInstanceOf(CommissioningError);
    if (error instanceof CommissioningError) {
      expect(error.code).toBe(expectedCode);
      expect(error.message).toMatch(pattern);
    }
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

describe("attempt 12 commissioning safety regressions (items 1-6)", () => {
  it("item 1: foreign object during cleanup stops with unresolved-cleanup error across AC-029, AC-030, AC-013, AC-022, AC-010 and P-017E", async () => {
    const runId = "20261202_a12i1";
    let scriptStored: Record<string, unknown> | undefined;
    let scriptPostCount = 0;
    let sceneStored: Record<string, unknown> | undefined;
    let scenePostCount = 0;
    let autoStored: Record<string, unknown> | undefined;
    const dashboards: Record<string, unknown>[] = [];
    const notifications: Record<string, unknown>[] = [];
    const helpers: { id: string; name: string }[] = [];
    const entities: { entity_id: string; platform: string; unique_id: string; labels: string[]; state: string }[] = [];
    const labels: { label_id: string; name: string }[] = [];
    const floors: { floor_id: string; name: string }[] = [];
    const areas: { area_id: string; name: string }[] = [];
    const devices: { id: string; labels: string[]; modified_at: number }[] = [{ id: "dev_disp", labels: [], modified_at: 1 }];
    const ref: { server?: FakeHa } = {};

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_i1": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_i1", nowIso()) }) },
        "GET /api/states": {
          handle: () => ({ status: 200, json: entities.map((row) => ({ entity_id: row.entity_id, state: row.state, attributes: {} })) }),
        },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => (scriptStored === undefined ? { status: 404, json: { message: "not found" } } : { status: 200, json: scriptStored }),
        },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            scriptPostCount += 1;
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            scriptStored = scriptPostCount >= 2 ? { alias: "Foreign script", description: "foreign-marker", sequence: [] } : body;
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`GET /api/config/scene/config/ha_axi_probe_${runId}*`]: {
          handle: () => (sceneStored === undefined ? { status: 404, json: { message: "not found" } } : { status: 200, json: sceneStored }),
        },
        [`POST /api/config/scene/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            scenePostCount += 1;
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            sceneStored = scenePostCount >= 2 ? { name: "Foreign scene without marker", entities: {} } : body;
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`GET /api/config/automation/config/ha_axi_probe_${runId}*`]: {
          handle: () => (autoStored === undefined ? { status: 404, json: { message: "not found" } } : { status: 200, json: autoStored }),
        },
        "POST /api/services/input_boolean/toggle": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            const ent = entities.find((row) => row.entity_id === body["entity_id"]);
            if (ent !== undefined) ent.state = ent.state === "off" ? "on" : "off";
            return { status: 200, json: [] };
          },
        },
        "POST /api/services/persistent_notification/create": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            notifications.push({ notification_id: body["notification_id"], title: body["title"], message: body["message"] });
            return { status: 200, json: [] };
          },
        },
        "POST /api/services/persistent_notification/dismiss": {
          handle: (req) => {
            const body = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            const found = notifications.find((row) => row["notification_id"] === body["notification_id"]);
            if (found !== undefined) found["message"] = "foreign-notification-marker";
            return { status: 200, json: [] };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_i1" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_i1", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }] },
        "config/device_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(devices) }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entities) }] },
        "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(labels) }] },
        "config/label_registry/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const labelId = `lbl_${String(labels.length + 1)}`;
            labels.push({ label_id: labelId, name: String(msg["name"]) });
            return [{ id, type: "result", success: true, result: { label_id: labelId, name: String(msg["name"]) } }];
          },
        },
        "config/label_registry/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const idx = labels.findIndex((row) => row.label_id === msg["label_id"]);
            if (idx !== -1) labels.splice(idx, 1);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "config/floor_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(floors) }] },
        "config/floor_registry/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const floorId = `flr_${String(floors.length + 1)}`;
            floors.push({ floor_id: floorId, name: String(msg["name"]) });
            return [{ id, type: "result", success: true, result: { floor_id: floorId, name: String(msg["name"]) } }];
          },
        },
        "config/floor_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: floors[0] ?? null }] },
        "config/floor_registry/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const idx = floors.findIndex((row) => row.floor_id === msg["floor_id"]);
            if (idx !== -1) floors.splice(idx, 1);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "config/area_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(areas) }] },
        "config/area_registry/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const areaId = `area_${String(areas.length + 1)}`;
            areas.push({ area_id: areaId, name: String(msg["name"]) });
            return [{ id, type: "result", success: true, result: { area_id: areaId, name: String(msg["name"]) } }];
          },
        },
        "config/area_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: areas[0] ?? null }] },
        "config/area_registry/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const idx = areas.findIndex((row) => row.area_id === msg["area_id"]);
            if (idx !== -1) areas.splice(idx, 1);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "config/entity_registry/update": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const ent = entities.find((row) => row.entity_id === msg["entity_id"]);
            if (ent !== undefined) {
              if (Array.isArray(msg["labels"])) ent.labels = msg["labels"].map(String);
              if (typeof msg["new_entity_id"] === "string") {
                ent.entity_id = msg["new_entity_id"];
                const helper = helpers.find((row) => row.id === ent.unique_id);
                if (helper !== undefined) helper.name = "foreign_helper_name";
              }
            }
            return [{ id, type: "result", success: true, result: ent ?? null }];
          },
        },
        "input_boolean/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(helpers) }] },
        "input_boolean/create": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const helperId = `helper_${String(helpers.length + 1)}`;
            helpers.push({ id: helperId, name: String(msg["name"]) });
            entities.push({ entity_id: `input_boolean.${helperId}`, platform: "input_boolean", unique_id: helperId, labels: [], state: "off" });
            return [{ id, type: "result", success: true, result: { id: helperId, name: String(msg["name"]) } }];
          },
        },
        "input_boolean/delete": {
          frames: (id) => {
            const msg = recordSchema.parse(ref.server?.messages.at(-1));
            const idx = helpers.findIndex((row) => row.id === msg["input_boolean_id"]);
            if (idx !== -1) helpers.splice(idx, 1);
            const entIdx = entities.findIndex((row) => row.unique_id === msg["input_boolean_id"]);
            if (entIdx !== -1) entities.splice(entIdx, 1);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "lovelace/dashboards/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(dashboards) }] },
        "lovelace/config": {
          frames: (id) => [{ id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }],
        },
      },
    });
    ref.server = fake;
    servers.push(fake);

    const ac029Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expectCommissioningError(
      runCommissioning({ config: ac029Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac029Config), pythonBin: PY_603 }),
      "UNEXPECTED_STATE_CHANGE",
      /unresolved/i,
    );

    const ac030Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-030"] };
    await expectCommissioningError(
      runCommissioning({ config: ac030Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac030Config), pythonBin: PY_603 }),
      "UNEXPECTED_STATE_CHANGE",
      /unresolved/i,
    );

    const ac013Runner: AxiCliRunner = (args, runOptions) => {
      if (args[0] === "automations" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "c1" }));
      }
      if (args[0] === "automations" && args[1] === "create" && args.includes("--execute")) {
        autoStored = { alias: "Foreign automation", description: "wrong-marker", triggers: [], conditions: [], actions: [] };
        return Promise.resolve(toonError("READBACK_MISMATCH", "mismatch"));
      }
      return Promise.resolve(toonError("UNEXPECTED", `${args.join(" ")} ${runOptions?.input ?? ""}`));
    };
    const ac013Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-013"] };
    await expectCommissioningError(
      runCommissioning({
        config: ac013Config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(ac013Config),
        runAxi: ac013Runner,
        pythonBin: PY_603,
      }),
      "UNEXPECTED_STATE_CHANGE",
      /unresolved/i,
    );

    const ac022Runner: AxiCliRunner = (args, runOptions) => {
      if (args[0] === "dashboards" && args[1] === "create" && !args.includes("--execute")) {
        return Promise.resolve(toonOk({ outcome: "preview", confirm: "c2" }));
      }
      if (args[0] === "dashboards" && args[1] === "create" && args.includes("--execute")) {
        const body = recordSchema.parse(JSON.parse(runOptions?.input ?? "{}"));
        const urlPath = String(body["url_path"]);
        dashboards.push({ id: urlPath.replaceAll("-", "_"), url_path: urlPath, title: "Foreign dashboard without marker", mode: "storage" });
        return Promise.resolve(toonError("READBACK_MISMATCH", "mismatch"));
      }
      return Promise.resolve(toonError("UNEXPECTED", args.join(" ")));
    };
    const ac022Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-022"] };
    await expectCommissioningError(
      runCommissioning({ config: ac022Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac022Config), runAxi: ac022Runner }),
      "UNEXPECTED_STATE_CHANGE",
      /unresolved/i,
    );

    const ac010Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-010"] };
    await expectCommissioningError(
      runCommissioning({ config: ac010Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac010Config) }),
      "UNEXPECTED_STATE_CHANGE",
      /unresolved/i,
    );
    notifications.length = 0;

    const p017eConfig: CommissioningConfig = { origin: fake.origin, runId, disposableDeviceId: "dev_disp", allowWrites: true, cases: ["AC-018"] };
    await expectCommissioningError(
      runCommissioning({ config: p017eConfig, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(p017eConfig) }),
      "UNEXPECTED_STATE_CHANGE",
      /unresolved/i,
    );
  });

  it("item 2: post-cleanup verifies runtime /api/states and entity registry absence with bounded wait and reports timeout with original error", async () => {
    const runId = "20261202_a12i2";
    let scriptStored: Record<string, unknown> | undefined;
    let scriptEntityId = "";
    let stateReadsAfterDelete = 0;
    let asyncClearOnRead = 0;
    let failSecondPost = false;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_i2": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_i2", nowIso()) }) },
        "GET /api/states": {
          handle: () => {
            if (scriptStored === undefined && scriptEntityId.length > 0) {
              stateReadsAfterDelete += 1;
              if (asyncClearOnRead > 0 && stateReadsAfterDelete >= asyncClearOnRead) {
                scriptEntityId = "";
              }
            }
            return {
              status: 200,
              json: scriptEntityId.length > 0 ? [{ entity_id: scriptEntityId, state: "off", attributes: {} }] : [],
            };
          },
        },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => (scriptStored === undefined ? { status: 404, json: { message: "not found" } } : { status: 200, json: scriptStored }),
        },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            if (failSecondPost && scriptStored !== undefined) {
              return { status: 500, json: { message: "update exploded" } };
            }
            scriptStored = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            const id = req.url.split("/").at(-1) ?? "";
            scriptEntityId = `script.${id}`;
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            scriptStored = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_i2" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_i2", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-029"] };

    asyncClearOnRead = 3;
    const asyncPass = await runCommissioning({
      config,
      token: TOKEN,
      caFile: fake.caFile,
      cases: buildS8Cases(config),
      pythonBin: PY_603,
      postCleanupWaitMs: 300,
      postCleanupPollMs: 10,
    });
    expect(asyncPass.completedCases).toEqual(["AC-029"]);
    expect(stateReadsAfterDelete).toBeGreaterThanOrEqual(3);

    asyncClearOnRead = 0;
    stateReadsAfterDelete = 0;
    failSecondPost = true;
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        pythonBin: PY_603,
        postCleanupWaitMs: 80,
        postCleanupPollMs: 15,
      }),
      "UNEXPECTED_STATE_CHANGE",
      /original error:.*HTTP 500.*cleanup unresolved/i,
    );
  });

  it("item 3: re-reads notifications once more after the last case's target verification even in a single-case run", async () => {
    let targetReads = 0;
    const notifications: Record<string, unknown>[] = [];

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }] },
        "config/label_registry/list": {
          frames: (id) => {
            targetReads += 1;
            if (targetReads === 2) {
              notifications.push({ notification_id: "late_drift", title: "Late", message: "appeared during target verification" });
            }
            return [{ id, type: "result", success: true, result: [] }];
          },
        },
      },
    });
    servers.push(fake);

    const singleCase: CommissioningCase = {
      id: "SINGLE-DRIFT",
      writes: false,
      targets: [{ kind: "label", id: "probe_label" }],
      run: () => Promise.resolve(),
    };

    const config: CommissioningConfig = { origin: fake.origin, runId: "20261202_a12i3", allowWrites: false, cases: ["SINGLE-DRIFT"] };
    await expectCommissioningError(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: [singleCase] }),
      "UNEXPECTED_STATE_CHANGE",
      /late_drift/,
    );
  });

  it("item 4: refuses YAML-backed runs before the first write when python3 is missing or PyYAML does not match 6.0.3", async () => {
    const runId = "20261202_a12i4";
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_i4": { handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_i4", nowIso()) }) },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 404, json: { message: "not found" } },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
        [`DELETE /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_i4" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_i4", agents: { "backup.local": {} } }] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expectCommissioningError(
      runCommissioning({
        config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(config),
        pythonBin: "/nonexistent-python3-for-test",
      }),
      "INVALID_CONFIG",
      /6\.0\.3/,
    );
    const wrongPyYaml = makeTestPythonWithPyYamlVersion("6.0.1");
    await expectCommissioningError(
      runCommissioning({ config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(config), pythonBin: wrongPyYaml }),
      "INVALID_CONFIG",
      /6\.0\.3/,
    );
    expect(fake.requests.some((req) => req.method === "POST")).toBe(false);
  });

  it("item 5: refuses AC-024 and AC-028 without firing when /api/events shows a listener for the probe event", async () => {
    const runId = "20261202_a12i5";
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/events": {
          status: 200,
          json: [
            { event: `ha_axi_probe_${runId}`, listener_count: 1 },
            { event: `ha_axi_probe_raw_${runId}`, listener_count: 2 },
          ],
        },
        [`POST /api/events/ha_axi_probe_${runId}`]: { status: 200, json: { message: "Event fired." } },
        [`POST /api/events/ha_axi_probe_raw_${runId}`]: { status: 200, json: { message: "Event fired." } },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const ac028Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-028"] };
    await expectCommissioningError(
      runCommissioning({ config: ac028Config, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(ac028Config) }),
      "UNEXPECTED_STATE_CHANGE",
      /listener/i,
    );

    const ac024Config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-024"] };
    await expectCommissioningError(
      runCommissioning({
        config: ac024Config,
        token: TOKEN,
        caFile: fake.caFile,
        cases: buildS8Cases(ac024Config),
        runAxi: () => Promise.resolve(toonError("WRITE_DISABLED", "Read-only")),
      }),
      "UNEXPECTED_STATE_CHANGE",
      /listener/i,
    );

    expect(fake.requests.some((req) => req.method === "POST" && req.url.startsWith("/api/events/"))).toBe(false);
  });

  it("item 6: strict backup binding rejects caller-supplied backupId/runStartedAt, truncated tar, future-dated backup, and ambiguous .yaml/.yml includes", async () => {
    const validTar = buildEmptyValidBackupTar("bkp_i6", nowIso());
    const truncatedNoEndBlocks = validTar.subarray(0, validTar.byteLength - 1024);
    expect(() => parseTar(truncatedNoEndBlocks)).toThrow(/end|incomplete|truncated/i);

    const futureDate = new Date(Date.now() + 300_000).toISOString();
    const futureBackup = buildEmptyValidBackupTar("bkp_future", futureDate);
    expect(() =>
      loadHomeAssistantBackupFiles(futureBackup, {
        expectedBackupId: "bkp_future",
        minCreatedAtMs: Date.now() - 1000,
      }),
    ).toThrow(/future/i);

    const ambiguousBackup = buildHaBackupTar(
      {
        "configuration.yaml": "homeassistant:\n  packages: !include_dir_named packages\nautomation: !include automations.yaml\n",
        "automations.yaml": "[]\n",
        "packages/lighting.yaml": "automation:\n  - id: ok_1\n    alias: Ok\n",
        "packages/lighting.yml": "automation:\n  - alias: Missing id in yml\n",
      },
      { slug: "bkp_ambig", date: nowIso() },
    );
    const files = loadHomeAssistantBackupFiles(ambiguousBackup, { expectedBackupId: "bkp_ambig" });
    expect(() => inspectStoredCollectionFromFiles(files, "automation", "AC-013", PY_603)).toThrow(/ambiguous|duplicate/i);

    const runId = "20261202_a12i6";
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_created_by_harness": {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar("wrong_slug_inside", nowIso()) }),
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_created_by_harness" } }] },
        "backup/info": {
          frames: (id) => [
            { id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: "bkp_created_by_harness", agents: { "backup.local": {} } }] } },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    expect(
      commissioningConfigSchema.safeParse({
        origin: fake.origin,
        runId,
        backupId: "caller_backup",
        runStartedAt: "2026-12-01T00:00:00Z",
        allowWrites: true,
        cases: ["AC-029"],
      }).success,
    ).toBe(false);

    const strictConfig: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expectCommissioningError(
      runCommissioning({ config: strictConfig, token: TOKEN, caFile: fake.caFile, cases: buildS8Cases(strictConfig), pythonBin: PY_603 }),
      "UNEXPECTED_STATE_CHANGE",
      /does not match requested backup ID/i,
    );
  });
});
