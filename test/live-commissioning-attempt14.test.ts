import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CommissioningError,
  runCommissioning,
  type CommissioningConfig,
  type CommissioningErrorCode,
} from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { buildEmptyValidBackupTar, getTestPyYaml603Python } from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa } from "./support/fake-ha.ts";

const TOKEN = "test-attempt14-backup-regressions-token";
const recordSchema = z.record(z.string(), z.unknown());
const PY_603 = getTestPyYaml603Python();

const servers: FakeHa[] = [];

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

describe("attempt 14 backup completion regressions (item 6)", () => {
  it("item 6.1: binds to Core 2026.11 backup_job_id, learns backup_id from Supervisor job completion, and enforces strict job binding", async () => {
    const runId = "20261202_a14_shape";
    const jobId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const resolvedBackupId = "3f263c48";
    const unrelatedBackupId = "00000001";
    let scriptStored: Record<string, unknown> | undefined;
    let jobPolls = 0;
    let backupInfoPolls = 0;
    const supervisorEndpoints: string[] = [];

    const haosFake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${resolvedBackupId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(resolvedBackupId, nowIso()) }),
        },
        [`GET /api/backup/download/${unrelatedBackupId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(unrelatedBackupId, nowIso()) }),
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
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: jobId } }],
        },
        "supervisor/api": {
          frames: (id) => {
            jobPolls += 1;
            const lastMsg = haosFake.messages.at(-1);
            if (typeof lastMsg === "object" && lastMsg !== null && "endpoint" in lastMsg && typeof lastMsg.endpoint === "string") {
              supervisorEndpoints.push(lastMsg.endpoint);
            }
            if (jobPolls === 1) {
              return [
                {
                  id,
                  type: "result",
                  success: true,
                  result: {
                    uuid: jobId,
                    name: "backup_manager_partial_backup",
                    reference: null,
                    done: false,
                    stage: "home_assistant",
                    progress: 50,
                    errors: [],
                    child_jobs: [],
                  },
                },
              ];
            }
            return [
              {
                id,
                type: "result",
                success: true,
                result: {
                  uuid: jobId,
                  name: "backup_manager_partial_backup",
                  reference: resolvedBackupId,
                  done: true,
                  stage: "finishing_file",
                  progress: 100,
                  errors: [],
                  child_jobs: [],
                },
              },
            ];
          },
        },
        "backup/info": {
          frames: (id) => {
            backupInfoPolls += 1;
            const unrelated = {
              backup_id: unrelatedBackupId,
              name: "unrelated existing backup",
              date: nowIso(),
              agents: { "hassio.local": { protected: false, size: 512 } },
              failed_agent_ids: [],
            };
            if (backupInfoPolls === 1) {
              return [
                {
                  id,
                  type: "result",
                  success: true,
                  result: {
                    agent_errors: {},
                    agent_error_translations: {},
                    backups: [unrelated],
                    last_action_event: {
                      manager_state: "create_backup",
                      reason: null,
                      stage: "upload_to_agents",
                      state: "in_progress",
                    },
                    state: "create_backup",
                  },
                },
              ];
            }
            return [
              {
                id,
                type: "result",
                success: true,
                result: {
                  agent_errors: {},
                  agent_error_translations: {},
                  backups: [
                    unrelated,
                    {
                      backup_id: resolvedBackupId,
                      name: `ha-axi S8 pre-commissioning ${runId}`,
                      date: nowIso(),
                      agents: { "hassio.local": { protected: false, size: 1024 } },
                      failed_agent_ids: [],
                    },
                  ],
                  last_action_event: {
                    manager_state: "create_backup",
                    reason: null,
                    stage: null,
                    state: "completed",
                  },
                  state: "idle",
                },
              },
            ];
          },
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(haosFake);

    const haosConfig: CommissioningConfig = {
      origin: haosFake.origin,
      runId,
      allowWrites: true,
      backupAgentId: "hassio.local",
      cases: ["AC-029"],
    };
    const summary = await runCommissioning({
      config: haosConfig,
      token: TOKEN,
      caFile: haosFake.caFile,
      cases: buildS8Cases(haosConfig),
      pythonBin: PY_603,
      backupWaitTimeoutMs: 2_000,
      backupPollMs: 20,
    });
    expect(summary.completedCases).toEqual(["AC-029"]);
    expect(supervisorEndpoints).toEqual([`/jobs/${jobId}`, `/jobs/${jobId}`]);
    expect(haosFake.requests.some((req) => req.url === `/api/backup/download/${resolvedBackupId}?agent_id=hassio.local`)).toBe(true);
    expect(haosFake.requests.some((req) => req.url.startsWith(`/api/backup/download/${unrelatedBackupId}`))).toBe(false);

    const wrongJobFake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${resolvedBackupId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(resolvedBackupId, nowIso()) }),
        },
        "GET /api/states": { status: 200, json: [] },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: jobId } }],
        },
        "supervisor/api": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                uuid: "ffffffffffffffffffffffffffffffff",
                reference: resolvedBackupId,
                done: true,
                errors: [],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(wrongJobFake);

    const wrongJobConfig: CommissioningConfig = {
      origin: wrongJobFake.origin,
      runId,
      allowWrites: true,
      backupAgentId: "hassio.local",
      cases: ["AC-029"],
    };
    await expectCommissioningError(
      runCommissioning({
        config: wrongJobConfig,
        token: TOKEN,
        caFile: wrongJobFake.caFile,
        cases: buildS8Cases(wrongJobConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 500,
        backupPollMs: 20,
      }),
      "UPSTREAM_ERROR",
      /job|uuid|mismatch/i,
    );
    expect(wrongJobFake.requests.some((req) => req.url.startsWith("/api/backup/download/"))).toBe(false);
  });

  it("item 6.2: refuses without downloading when a ready backup/info response arrives after the deadline expires", async () => {
    const runId = "20261202_a14_deadline";
    const backupId = "a14dead1";
    let backupInfoCalls = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${backupId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(backupId, nowIso()) }),
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 404, json: { message: "not found" } },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: backupId } }],
        },
        "backup/info": {
          frames: (id) => {
            backupInfoCalls += 1;
            if (backupInfoCalls === 1) {
              return [
                {
                  id,
                  type: "result",
                  success: true,
                  result: {
                    agent_errors: {},
                    agent_error_translations: {},
                    backups: [],
                    last_action_event: {
                      manager_state: "create_backup",
                      reason: null,
                      stage: "home_assistant",
                      state: "in_progress",
                    },
                    state: "create_backup",
                  },
                },
              ];
            }
            return [
              {
                id,
                type: "result",
                success: true,
                result: {
                  agent_errors: {},
                  agent_error_translations: {},
                  backups: [
                    {
                      backup_id: backupId,
                      name: `ha-axi S8 pre-commissioning ${runId}`,
                      date: nowIso(),
                      agents: { "backup.local": { protected: false, size: 1024 } },
                      failed_agent_ids: [],
                    },
                  ],
                  last_action_event: {
                    manager_state: "create_backup",
                    reason: null,
                    stage: null,
                    state: "completed",
                  },
                  state: "idle",
                },
              },
            ];
          },
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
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
        pythonBin: PY_603,
        backupWaitTimeoutMs: 50,
        backupPollMs: 120,
      }),
      "UPSTREAM_ERROR",
      /did not complete|timed out|timeout/i,
    );
    expect(fake.requests.some((req) => req.url.startsWith("/api/backup/download/"))).toBe(false);
    expect(fake.requests.some((req) => req.method === "POST")).toBe(false);
  });

  it("item 6.3: treats a matching backup row without agents as not ready and requires the target agent before download", async () => {
    const runId = "20261202_a14_agent";
    const missingAgentsId = "a14noag1";

    const missingAgentsFake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${missingAgentsId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(missingAgentsId, nowIso()) }),
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 404, json: { message: "not found" } },
        [`POST /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 200, json: { result: "ok" } },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: missingAgentsId } }],
        },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                agent_errors: {},
                agent_error_translations: {},
                backups: [
                  {
                    backup_id: missingAgentsId,
                    name: `ha-axi S8 pre-commissioning ${runId}`,
                    date: nowIso(),
                    failed_agent_ids: [],
                  },
                ],
                last_action_event: {
                  manager_state: "create_backup",
                  reason: null,
                  stage: null,
                  state: "completed",
                },
                state: "idle",
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(missingAgentsFake);

    const missingAgentsConfig: CommissioningConfig = {
      origin: missingAgentsFake.origin,
      runId,
      allowWrites: true,
      cases: ["AC-029"],
    };
    await expectCommissioningError(
      runCommissioning({
        config: missingAgentsConfig,
        token: TOKEN,
        caFile: missingAgentsFake.caFile,
        cases: buildS8Cases(missingAgentsConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 120,
        backupPollMs: 25,
      }),
      "UPSTREAM_ERROR",
      /did not complete|timed out|timeout/i,
    );
    expect(missingAgentsFake.requests.some((req) => req.url.startsWith("/api/backup/download/"))).toBe(false);
    expect(missingAgentsFake.requests.some((req) => req.method === "POST")).toBe(false);

    const delayedAgentId = "a14agok1";
    let scriptStored: Record<string, unknown> | undefined;
    let infoPolls = 0;

    const delayedAgentFake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${delayedAgentId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(delayedAgentId, nowIso()) }),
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
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: delayedAgentId } }],
        },
        "backup/info": {
          frames: (id) => {
            infoPolls += 1;
            if (infoPolls === 1) {
              return [
                {
                  id,
                  type: "result",
                  success: true,
                  result: {
                    agent_errors: {},
                    agent_error_translations: {},
                    backups: [{ backup_id: delayedAgentId, failed_agent_ids: [] }],
                    state: "idle",
                  },
                },
              ];
            }
            if (infoPolls === 2) {
              return [
                {
                  id,
                  type: "result",
                  success: true,
                  result: {
                    agent_errors: {},
                    agent_error_translations: {},
                    backups: [
                      {
                        backup_id: delayedAgentId,
                        agents: { "hassio.other": { protected: false, size: 1024 } },
                        failed_agent_ids: [],
                      },
                    ],
                    state: "idle",
                  },
                },
              ];
            }
            return [
              {
                id,
                type: "result",
                success: true,
                result: {
                  agent_errors: {},
                  agent_error_translations: {},
                  backups: [
                    {
                      backup_id: delayedAgentId,
                      date: nowIso(),
                      agents: {
                        "hassio.other": { protected: false, size: 1024 },
                        "backup.local": { protected: false, size: 1024 },
                      },
                      failed_agent_ids: [],
                    },
                  ],
                  last_action_event: {
                    manager_state: "create_backup",
                    reason: null,
                    stage: null,
                    state: "completed",
                  },
                  state: "idle",
                },
              },
            ];
          },
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/entity_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(delayedAgentFake);

    const delayedAgentConfig: CommissioningConfig = {
      origin: delayedAgentFake.origin,
      runId,
      allowWrites: true,
      cases: ["AC-029"],
    };
    const delayedSummary = await runCommissioning({
      config: delayedAgentConfig,
      token: TOKEN,
      caFile: delayedAgentFake.caFile,
      cases: buildS8Cases(delayedAgentConfig),
      pythonBin: PY_603,
      backupWaitTimeoutMs: 2_000,
      backupPollMs: 20,
    });
    expect(delayedSummary.completedCases).toEqual(["AC-029"]);
    expect(infoPolls).toBe(3);
  });
});
