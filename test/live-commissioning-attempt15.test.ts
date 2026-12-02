import { afterEach, describe, expect, it } from "vitest";
import {
  CommissioningError,
  runCommissioning,
  type CommissioningConfig,
  type CommissioningErrorCode,
  type LiveClient,
} from "../scripts/commissioning/harness.ts";
import { createAndLoadRunBackup, waitForBackupCompletion } from "../scripts/commissioning/backup-config.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { buildEmptyValidBackupTar, getTestPyYaml603Python } from "./support/backup-tar.ts";
import { startFakeHa, type FakeHa } from "./support/fake-ha.ts";

const TOKEN = "test-attempt15-backup-regressions-token";
const PY_603 = getTestPyYaml603Python();

const servers: FakeHa[] = [];

function nowIso(): string {
  return new Date().toISOString();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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

describe("attempt 15 backup completion regressions", () => {
  it("refuses Core-only ID collision on failed creation before sending any download request", async () => {
    const runId = "20261202_a15_failcol";
    const collidingId = "deadbeef";
    const oldDate = new Date(Date.now() - 3_600_000).toISOString();

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${collidingId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(collidingId, oldDate) }),
        },
        "GET /api/states": { status: 200, json: [] },
        [`GET /api/config/script/config/ha_axi_probe_${runId}*`]: { status: 404, json: { message: "not found" } },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: collidingId } }],
        },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                state: "idle",
                last_action_event: {
                  manager_state: "create_backup",
                  state: "failed",
                  reason: "disk_full",
                },
                backups: [
                  {
                    backup_id: collidingId,
                    name: "older colliding backup",
                    date: oldDate,
                    agents: { "backup.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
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
        backupWaitTimeoutMs: 1_000,
        backupPollMs: 20,
      }),
      "UPSTREAM_ERROR",
      /failed.*disk_full/i,
    );
    expect(fake.requests.filter((req) => req.url.startsWith("/api/backup/download/"))).toHaveLength(0);
  });

  it("refuses colliding older or future-dated backup rows in backup/info before any download request", async () => {
    const runId = "20261202_a15_oldrow";
    const collidingId = "cafebabe";
    const oldDate = new Date(Date.now() - 3_600_000).toISOString();

    const oldFake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${collidingId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(collidingId, oldDate) }),
        },
        "GET /api/states": { status: 200, json: [] },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: collidingId } }],
        },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                state: "idle",
                last_action_event: {
                  manager_state: "create_backup",
                  state: "completed",
                  reason: null,
                },
                backups: [
                  {
                    backup_id: collidingId,
                    name: "older colliding backup",
                    date: oldDate,
                    agents: { "backup.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(oldFake);

    const oldConfig: CommissioningConfig = { origin: oldFake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expectCommissioningError(
      runCommissioning({
        config: oldConfig,
        token: TOKEN,
        caFile: oldFake.caFile,
        cases: buildS8Cases(oldConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 1_000,
        backupPollMs: 20,
      }),
      "UNEXPECTED_STATE_CHANGE",
      /before this run started/i,
    );
    expect(oldFake.requests.filter((req) => req.url.startsWith("/api/backup/download/"))).toHaveLength(0);

    const futureDate = new Date(Date.now() + 3_600_000).toISOString();
    const futureFake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${collidingId}`]: {
          handle: () => ({ status: 200, body: buildEmptyValidBackupTar(collidingId, futureDate) }),
        },
        "GET /api/states": { status: 200, json: [] },
      },
      ws: {
        "backup/generate": {
          frames: (id) => [{ id, type: "result", success: true, result: { backup_job_id: collidingId } }],
        },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                state: "idle",
                last_action_event: {
                  manager_state: "create_backup",
                  state: "completed",
                  reason: null,
                },
                backups: [
                  {
                    backup_id: collidingId,
                    name: "future colliding backup",
                    date: futureDate,
                    agents: { "backup.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(futureFake);

    const futureConfig: CommissioningConfig = { origin: futureFake.origin, runId, allowWrites: true, cases: ["AC-029"] };
    await expectCommissioningError(
      runCommissioning({
        config: futureConfig,
        token: TOKEN,
        caFile: futureFake.caFile,
        cases: buildS8Cases(futureConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 1_000,
        backupPollMs: 20,
      }),
      "UNEXPECTED_STATE_CHANGE",
      /in the future/i,
    );
    expect(futureFake.requests.filter((req) => req.url.startsWith("/api/backup/download/"))).toHaveLength(0);
  });

  it("refuses Supervisor job responses missing uuid or errors on HA OS with hassio.local", async () => {
    const runId = "20261202_a15_jobbind";
    const jobId = "11223344556677889900aabbccddeeff";
    const resolvedBackupId = "3f263c48";

    const missingUuidFake = await startFakeHa({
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
                done: true,
                reference: resolvedBackupId,
                errors: [],
              },
            },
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
                backups: [
                  {
                    backup_id: resolvedBackupId,
                    date: nowIso(),
                    agents: { "hassio.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(missingUuidFake);

    const missingUuidConfig: CommissioningConfig = {
      origin: missingUuidFake.origin,
      runId,
      allowWrites: true,
      backupAgentId: "hassio.local",
      cases: ["AC-029"],
    };
    await expectCommissioningError(
      runCommissioning({
        config: missingUuidConfig,
        token: TOKEN,
        caFile: missingUuidFake.caFile,
        cases: buildS8Cases(missingUuidConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 1_000,
        backupPollMs: 20,
      }),
      "UPSTREAM_ERROR",
      /unexpected shape|uuid/i,
    );
    expect(missingUuidFake.requests.filter((req) => req.url.startsWith("/api/backup/download/"))).toHaveLength(0);

    const missingErrorsFake = await startFakeHa({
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
                uuid: jobId,
                done: true,
                reference: resolvedBackupId,
              },
            },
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
                backups: [
                  {
                    backup_id: resolvedBackupId,
                    date: nowIso(),
                    agents: { "hassio.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
        },
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(missingErrorsFake);

    const missingErrorsConfig: CommissioningConfig = {
      origin: missingErrorsFake.origin,
      runId,
      allowWrites: true,
      backupAgentId: "hassio.local",
      cases: ["AC-029"],
    };
    await expectCommissioningError(
      runCommissioning({
        config: missingErrorsConfig,
        token: TOKEN,
        caFile: missingErrorsFake.caFile,
        cases: buildS8Cases(missingErrorsConfig),
        pythonBin: PY_603,
        backupWaitTimeoutMs: 1_000,
        backupPollMs: 20,
      }),
      "UPSTREAM_ERROR",
      /unexpected shape|errors/i,
    );
    expect(missingErrorsFake.requests.filter((req) => req.url.startsWith("/api/backup/download/"))).toHaveLength(0);
  });

  it("enforces the shared deadline across backup download retries", async () => {
    const runId = "20261202_a15_dlbudget";
    const backupId = "a15dl404";
    const budgetMs = 200;
    let generateReturnedAt = 0;
    const downloadAttemptOffsetsMs: number[] = [];

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        [`GET /api/backup/download/${backupId}`]: {
          handle: () => {
            downloadAttemptOffsetsMs.push(Date.now() - generateReturnedAt);
            return { status: 404, text: "not ready yet", delayMs: 120 };
          },
        },
        "GET /api/states": { status: 200, json: [] },
      },
      ws: {
        "backup/generate": {
          frames: (id) => {
            generateReturnedAt = Date.now();
            return [{ id, type: "result", success: true, result: { backup_job_id: backupId } }];
          },
        },
        "backup/info": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: {
                state: "idle",
                last_action_event: {
                  manager_state: "create_backup",
                  state: "completed",
                  reason: null,
                },
                backups: [
                  {
                    backup_id: backupId,
                    date: nowIso(),
                    agents: { "backup.local": { protected: false, size: 1024 } },
                    failed_agent_ids: [],
                  },
                ],
              },
            },
          ],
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
        backupWaitTimeoutMs: budgetMs,
        backupPollMs: 10,
      }),
      "UPSTREAM_ERROR",
      /did not complete within 200ms/i,
    );
    expect(downloadAttemptOffsetsMs.length).toBeGreaterThanOrEqual(1);
    expect(downloadAttemptOffsetsMs.length).toBeLessThan(3);
    for (const offset of downloadAttemptOffsetsMs) {
      expect(offset).toBeLessThanOrEqual(budgetMs);
    }
  });

  it("refuses without downloading when backup/info itself responds after the deadline expires", async () => {
    const runId = "20261202_a15_lateinfo";
    const backupId = "a15late1";
    let backupInfoCalls = 0;
    let downloadCalls = 0;

    const stubClient: LiveClient = {
      origin: "https://127.0.0.1:8123",
      rest: () => {
        downloadCalls += 1;
        return Promise.resolve({
          status: 200,
          contentType: "application/x-tar",
          text: "",
          body: buildEmptyValidBackupTar(backupId, nowIso()),
        });
      },
      ws: async (type) => {
        if (type === "backup/generate") {
          return { backup_job_id: backupId };
        }
        if (type === "supervisor/api") {
          throw new CommissioningError("UPSTREAM_ERROR", "unknown command", "unknown_command");
        }
        if (type === "backup/info") {
          backupInfoCalls += 1;
          await delay(60);
          return {
            state: "idle",
            last_action_event: {
              manager_state: "create_backup",
              state: "completed",
              reason: null,
            },
            backups: [
              {
                backup_id: backupId,
                date: nowIso(),
                agents: { "backup.local": { protected: false, size: 1024 } },
                failed_agent_ids: [],
              },
            ],
          };
        }
        throw new CommissioningError("UPSTREAM_ERROR", `Unexpected ws command ${type}`);
      },
      runAxi: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      readNotifications: () => Promise.resolve([]),
      readRegistry: () => Promise.resolve([]),
      updateDeviceRegistry: () => Promise.resolve({}),
    };

    const runStartedAtMs = Date.now();
    await expectCommissioningError(
      waitForBackupCompletion(stubClient, {
        backupId,
        agentId: "backup.local",
        runStartedAtMs,
        requireRowDate: true,
        deadline: runStartedAtMs + 30,
        timeoutMs: 30,
        pollMs: 10,
        caseId: "pre-write backup",
      }),
      "UPSTREAM_ERROR",
      /did not complete within 30ms/i,
    );
    expect(backupInfoCalls).toBe(1);
    expect(downloadCalls).toBe(0);

    await expectCommissioningError(
      createAndLoadRunBackup(stubClient, {
        runId,
        agentId: "backup.local",
        runStartedAtMs: Date.now(),
        waitTimeoutMs: 30,
        pollMs: 10,
      }),
      "UPSTREAM_ERROR",
      /did not complete within 30ms/i,
    );
    expect(backupInfoCalls).toBe(2);
    expect(downloadCalls).toBe(0);
  });
});
