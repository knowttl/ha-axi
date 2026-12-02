import { encode } from "@toon-format/toon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CommissioningError,
  runCommissioning,
  type AxiCliResult,
  type CommissioningConfig,
  type CommissioningErrorCode,
} from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { buildEmptyValidBackupTar, getTestPyYaml603Python } from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa } from "./support/fake-ha.ts";

const TOKEN = "test-attempt13-regressions-token";
const recordSchema = z.record(z.string(), z.unknown());
const PY_603 = getTestPyYaml603Python();

const servers: FakeHa[] = [];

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

describe("attempt 13 commissioning safety regressions (items 2, 5, 6)", () => {
  it("item 2: AC-030 catches an orphaned attempt-owned scene registry row under platform homeassistant and a different entity ID", async () => {
    const runId = "20261202_a13i2";
    let sceneStored: Record<string, unknown> | undefined;
    const entityRegistry: Record<string, unknown>[] = [];

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_a13_scene": {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_a13_scene", nowIso()) }),
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/scene/config/ha_axi_probe_${runId}*`]: {
          handle: () => (sceneStored === undefined ? { status: 404, json: { message: "not found" } } : { status: 200, json: sceneStored }),
        },
        [`POST /api/config/scene/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            sceneStored = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
            const sceneId = req.url.split("/").at(-1) ?? "";
            if (!entityRegistry.some((row) => row["unique_id"] === sceneId)) {
              entityRegistry.push({
                entity_id: "scene.custom_renamed_probe_scene",
                platform: "homeassistant",
                unique_id: sceneId,
              });
            }
            return { status: 200, json: { result: "ok" } };
          },
        },
        [`DELETE /api/config/scene/config/ha_axi_probe_${runId}*`]: {
          handle: () => {
            sceneStored = undefined;
            return { status: 200, json: { result: "ok" } };
          },
        },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_a13_scene" } }] },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                state: "idle",
                backups: [
                  {
                    backup_id: "bkp_a13_scene",
                    agents: { "backup.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(entityRegistry) }] },
      },
    });
    servers.push(fake);

    const config: CommissioningConfig = { origin: fake.origin, runId, allowWrites: true, cases: ["AC-030"] };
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
      /homeassistant.*scene\.custom_renamed_probe_scene|scene\.custom_renamed_probe_scene/i,
    );
  });

  it("item 5: refuses AC-024 and AC-028 without firing when /api/events has a wildcard '*' listener", async () => {
    const runId = "20261202_a13i5";
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/events": {
          status: 200,
          json: [{ event: "*", listener_count: 1 }],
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
      /\*|listener/i,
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
      /\*|listener/i,
    );

    expect(fake.requests.some((req) => req.method === "POST" && req.url.startsWith("/api/events/"))).toBe(false);
  });

  it("item 6: waits for backup completion before downloading after 500 ms and refuses on timeout without downloading a partial archive", async () => {
    const runId = "20261202_a13i6";
    let scriptStored: Record<string, unknown> | undefined;
    let backupReadyAt = 0;
    let backupInfoCalls = 0;
    let downloadBeforeReady = false;

    const delayedFake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_a13_delayed": {
          handle: () => {
            if (Date.now() < backupReadyAt) {
              downloadBeforeReady = true;
              const partial = buildEmptyValidBackupTar("bkp_a13_delayed", nowIso()).subarray(0, 512);
              return { status: 200, body: partial };
            }
            return { status: 200, body: buildEmptyValidBackupTar("bkp_a13_delayed", nowIso()) };
          },
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: () => (scriptStored === undefined ? { status: 404, json: { message: "not found" } } : { status: 200, json: scriptStored }),
        },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: {
          handle: (req) => {
            scriptStored = recordSchema.parse(JSON.parse(req.body.toString("utf8")));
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
        "backup/generate": {
          frames: (id) => {
            backupReadyAt = Date.now() + 500;
            return [{ id, type: "result", success: true, result: { backup_id: "bkp_a13_delayed" } }];
          },
        },
        "backup/info": {
          frames: (id) => {
            backupInfoCalls += 1;
            if (Date.now() < backupReadyAt) {
              return [{ id, type: "result", success: true, result: { state: "create_backup", backups: [] } }];
            }
            return [
              {
                id,
                type: "result",
                success: true,
                result: {
                  state: "idle",
                  backups: [
                    {
                      backup_id: "bkp_a13_delayed",
                      agents: { "backup.local": { protected: false, size: 1024 } },
                      failed_agent_ids: [],
                    },
                  ],
                },
              },
            ];
          },
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(delayedFake);

    const delayedConfig: CommissioningConfig = { origin: delayedFake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    const delayedSummary = await runCommissioning({
      config: delayedConfig,
      token: TOKEN,
      caFile: delayedFake.caFile,
      cases: buildS8Cases(delayedConfig),
      pythonBin: PY_603,
      backupWaitTimeoutMs: 2_000,
      backupPollMs: 40,
    });
    expect(delayedSummary.completedCases).toEqual(["AC-029"]);
    expect(downloadBeforeReady).toBe(false);
    expect(backupInfoCalls).toBeGreaterThanOrEqual(2);

    const timeoutFake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/backup/download/bkp_a13_never": {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar("bkp_a13_never", nowIso()) }),
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 404, json: { message: "not found" } },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
      },
      ws: {
        "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: "bkp_a13_never" } }] },
        "backup/info": {
          frames: (id) => [{ id, type: "result", success: true, result: { state: "create_backup", backups: [] } }],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(timeoutFake);

    const timeoutConfig: CommissioningConfig = { origin: timeoutFake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expectCommissioningError(
      runCommissioning({
        config: timeoutConfig,
        token: TOKEN,
        caFile: timeoutFake.caFile,
        cases: buildS8Cases(timeoutConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 120,
        backupPollMs: 25,
      }),
      "UPSTREAM_ERROR",
      /did not complete|timed out|timeout/i,
    );
    expect(timeoutFake.requests.some((req) => req.url.startsWith("/api/backup/download/"))).toBe(false);
    expect(timeoutFake.requests.some((req) => req.method === "POST")).toBe(false);
  });
});
