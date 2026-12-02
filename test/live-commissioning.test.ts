import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CommissioningError } from "../scripts/commissioning/errors.ts";
import { runCommissioning } from "../scripts/commissioning/harness.ts";
import { createP017dCase, createReachabilityCase } from "../scripts/commissioning/s8-cases.ts";
import { equalForRestore, normalizeForRestore } from "../scripts/commissioning/snapshot.ts";
import { sendAuthenticatedRest, sendAuthenticatedWs } from "../scripts/commissioning/transport.ts";
import { type FakeHa, loadFixture, startFakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runNode } from "./support/run.ts";

const TOKEN = "test-live-commissioning-token";
const coreConfig = loadFixture("core-config.json");
const wsMessageSchema = z.looseObject({ type: z.string() });
const deviceUpdateSchema = z.object({ device_id: z.string(), labels: z.array(z.string()) });
const labelCreateSchema = z.object({ name: z.string() });
const labelDeleteSchema = z.object({ label_id: z.string() });

let activeServer: FakeHa | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  if (activeServer !== undefined) {
    await activeServer.close();
    activeServer = undefined;
  }
  if (tempDir !== undefined) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

async function expectCommissioningError(promise: Promise<unknown>, code: string): Promise<CommissioningError> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(CommissioningError);
    if (error instanceof CommissioningError) {
      expect(error.code).toBe(code);
      return error;
    }
  }
  throw new Error(`Expected CommissioningError ${code}`);
}

describe("live commissioning harness safety enforcement", () => {
  it("refuses unauthenticated REST, WebSocket and CLI requests before contacting the server", async () => {
    activeServer = await startFakeHa({
      token: TOKEN,
      routes: { "GET /api/config": { json: coreConfig } },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });

    await expectCommissioningError(
      sendAuthenticatedRest({ origin: activeServer.origin, token: undefined, caFile: activeServer.caFile }, { method: "GET", path: "/api/" }),
      "UNAUTHENTICATED_REQUEST_REFUSED",
    );
    await expectCommissioningError(
      sendAuthenticatedRest({ origin: activeServer.origin, token: "   ", caFile: activeServer.caFile }, { method: "GET", path: "/api/" }),
      "UNAUTHENTICATED_REQUEST_REFUSED",
    );
    await expectCommissioningError(
      sendAuthenticatedRest(
        { origin: activeServer.origin, token: TOKEN, caFile: activeServer.caFile },
        { method: "GET", path: "/api/", headers: { Authorization: "" } },
      ),
      "UNAUTHENTICATED_REQUEST_REFUSED",
    );
    await expectCommissioningError(
      sendAuthenticatedWs({ origin: activeServer.origin, token: "", caFile: activeServer.caFile }, "persistent_notification/get"),
      "UNAUTHENTICATED_REQUEST_REFUSED",
    );
    await expectCommissioningError(
      runCommissioning(
        { origin: activeServer.origin, token: undefined, runId: "20261201_unauth", caFile: activeServer.caFile },
        [createReachabilityCase()],
      ),
      "UNAUTHENTICATED_REQUEST_REFUSED",
    );

    tempDir = mkdtempSync(join(tmpdir(), "ha-axi-s8-unauth-"));
    const configPath = join(tempDir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        origin: activeServer.origin,
        runId: "20261201_unauth_cli",
        tokenEnv: "HA_AXI_COMMISSION_TOKEN",
        caFile: activeServer.caFile,
      }),
    );
    const cli = await runNode(["scripts/live-commissioning.ts", "--config", configPath], isolatedEnv(tempDir));
    expect(cli.code).toBe(1);
    expect(cli.stderr).toContain("UNAUTHENTICATED_REQUEST_REFUSED");

    expect(activeServer.requests).toHaveLength(0);
    expect(activeServer.messages).toHaveLength(0);
  });

  it("stops immediately when an unexpected persistent notification appears after a case", async () => {
    const notifications: Record<string, unknown>[] = [];
    activeServer = await startFakeHa({
      token: TOKEN,
      routes: { "GET /api/config": { json: coreConfig } },
      ws: {
        "persistent_notification/get": {
          frames: (id) => [{ id, type: "result", success: true, result: [...notifications] }],
        },
      },
    });

    const executed: string[] = [];
    const error = await expectCommissioningError(
      runCommissioning(
        { origin: activeServer.origin, token: TOKEN, runId: "20261201_notif", caFile: activeServer.caFile },
        [
          {
            id: "CASE-1",
            kind: "read",
            run: async (context) => {
              executed.push("CASE-1");
              await context.client.checkReachability();
              notifications.push({
                notification_id: "http-login",
                title: "Login attempt failed",
                message: "Login attempt failed",
                created_at: "2026-12-02T00:50:05Z",
              });
            },
          },
          {
            id: "CASE-2",
            kind: "read",
            run: () => {
              executed.push("CASE-2");
              return Promise.resolve();
            },
          },
        ],
      ),
      "UNEXPECTED_CHANGE",
    );

    expect(error.message).toContain("CASE-1");
    expect(error.message).toContain("http-login");
    expect(executed).toEqual(["CASE-1"]);
  });

  it("excludes Home Assistant-managed modified_at from exact-restore while stopping on other tracked changes", async () => {
    expect(
      equalForRestore(
        { id: "dev_1", labels: [], modified_at: 1_700_000_000, nested: { modified_at: 1, ok: true } },
        { id: "dev_1", labels: [], modified_at: 1_700_000_999, nested: { modified_at: 2, ok: true } },
      ),
    ).toBe(true);
    expect(normalizeForRestore({ id: "dev_1", modified_at: 123 })).toEqual({ id: "dev_1" });

    let device: Record<string, unknown> = {
      id: "dev_tracked",
      name: "Tracked Device",
      labels: [],
      modified_at: 1_700_000_000,
    };
    activeServer = await startFakeHa({
      token: TOKEN,
      routes: { "GET /api/config": { json: coreConfig } },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/device_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [{ ...device }] }] },
      },
    });

    const report = await runCommissioning(
      { origin: activeServer.origin, token: TOKEN, runId: "20261201_mod", caFile: activeServer.caFile },
      [
        {
          id: "MODIFIED-AT-ONLY",
          kind: "write",
          touchedObjects: [{ kind: "device", deviceId: "dev_tracked" }],
          run: () => {
            device = { ...device, modified_at: 1_700_000_555 };
            return Promise.resolve();
          },
        },
        createReachabilityCase(),
      ],
    );
    expect(report.completedCases).toEqual(["MODIFIED-AT-ONLY", "S8-REACHABILITY"]);

    const executedAfterDrift: string[] = [];
    const driftError = await expectCommissioningError(
      runCommissioning(
        { origin: activeServer.origin, token: TOKEN, runId: "20261201_drift", caFile: activeServer.caFile },
        [
          {
            id: "UNRESTORED-LABEL",
            kind: "write",
            touchedObjects: [{ kind: "device", deviceId: "dev_tracked" }],
            run: () => {
              executedAfterDrift.push("UNRESTORED-LABEL");
              device = { ...device, labels: ["ha_axi_probe_leftover"], modified_at: 1_700_000_999 };
              return Promise.resolve();
            },
          },
          {
            id: "SHOULD-NOT-RUN",
            kind: "read",
            run: () => {
              executedAfterDrift.push("SHOULD-NOT-RUN");
              return Promise.resolve();
            },
          },
        ],
      ),
      "UNEXPECTED_CHANGE",
    );
    expect(driftError.message).toContain("UNRESTORED-LABEL");
    expect(driftError.message).toContain("device:dev_tracked");
    expect(executedAfterDrift).toEqual(["UNRESTORED-LABEL"]);
  });

  it("refuses P-017D without a disposable device and runs it cleanly when a disposable device is configured", async () => {
    const devices = new Map<string, { id: string; name: string; labels: string[]; modified_at: number }>([
      ["sun_builtin", { id: "sun_builtin", name: "Sun", labels: [], modified_at: 1_700_000_000 }],
      ["dev_disposable_1", { id: "dev_disposable_1", name: "Disposable Test Device", labels: [], modified_at: 1_700_000_000 }],
    ]);
    const labels = new Map<string, { label_id: string; name: string }>();

    activeServer = await startFakeHa({
      token: TOKEN,
      routes: { "GET /api/config": { json: coreConfig } },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/device_registry/list": {
          frames: (id) => [{ id, type: "result", success: true, result: [...devices.values()].map((item) => ({ ...item, labels: [...item.labels] })) }],
        },
        "config/label_registry/list": {
          frames: (id) => [{ id, type: "result", success: true, result: [...labels.values()] }],
        },
        "config/label_registry/create": {
          frames: (id) => {
            const latest = activeServer?.messages.at(-1);
            const parsed = labelCreateSchema.parse(latest);
            const entry = { label_id: parsed.name.toLowerCase(), name: parsed.name };
            labels.set(entry.label_id, entry);
            return [{ id, type: "result", success: true, result: entry }];
          },
        },
        "config/label_registry/delete": {
          frames: (id) => {
            const latest = activeServer?.messages.at(-1);
            const parsed = labelDeleteSchema.parse(latest);
            labels.delete(parsed.label_id);
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "config/device_registry/update": {
          frames: (id) => {
            const latest = activeServer?.messages.at(-1);
            const parsed = deviceUpdateSchema.parse(latest);
            const existing = devices.get(parsed.device_id);
            if (existing === undefined) {
              return [{ id, type: "result", success: false, error: { code: "not_found", message: "device not found" } }];
            }
            const updated = { ...existing, labels: [...parsed.labels], modified_at: existing.modified_at + 10 };
            devices.set(parsed.device_id, updated);
            return [{ id, type: "result", success: true, result: updated }];
          },
        },
      },
    });

    await expectCommissioningError(
      runCommissioning(
        { origin: activeServer.origin, token: TOKEN, runId: "20261201_no_disp", caFile: activeServer.caFile },
        [createP017dCase({ runId: "20261201_no_disp" })],
      ),
      "DISPOSABLE_DEVICE_REQUIRED",
    );
    await expectCommissioningError(
      runCommissioning(
        {
          origin: activeServer.origin,
          token: TOKEN,
          runId: "20261201_real_dev",
          disposableDeviceIds: ["dev_disposable_1"],
          caFile: activeServer.caFile,
        },
        [createP017dCase({ runId: "20261201_real_dev", deviceId: "sun_builtin" })],
      ),
      "DISPOSABLE_DEVICE_REQUIRED",
    );

    tempDir = mkdtempSync(join(tmpdir(), "ha-axi-s8-p017d-"));
    const refusedConfigPath = join(tempDir, "refused.json");
    writeFileSync(
      refusedConfigPath,
      JSON.stringify({
        origin: activeServer.origin,
        runId: "20261201_cli_refused",
        tokenEnv: "HA_AXI_COMMISSION_TOKEN",
        includeP017d: true,
        p017dDeviceId: "sun_builtin",
        disposableDeviceIds: [],
        caFile: activeServer.caFile,
      }),
    );
    const refusedCli = await runNode(
      ["scripts/live-commissioning.ts", "--config", refusedConfigPath],
      isolatedEnv(tempDir, { HA_AXI_COMMISSION_TOKEN: TOKEN }),
    );
    expect(refusedCli.code).toBe(1);
    expect(refusedCli.stderr).toContain("DISPOSABLE_DEVICE_REQUIRED");
    expect(activeServer.requests).toHaveLength(0);
    expect(activeServer.messages).toHaveLength(0);

    const allowedConfigPath = join(tempDir, "allowed.json");
    writeFileSync(
      allowedConfigPath,
      JSON.stringify({
        origin: activeServer.origin,
        runId: "20261201_cli_ok",
        tokenEnv: "HA_AXI_COMMISSION_TOKEN",
        includeP017d: true,
        p017dDeviceId: "dev_disposable_1",
        disposableDeviceIds: ["dev_disposable_1"],
        caFile: activeServer.caFile,
      }),
    );
    const allowedCli = await runNode(
      ["scripts/live-commissioning.ts", "--config", allowedConfigPath],
      isolatedEnv(tempDir, { HA_AXI_COMMISSION_TOKEN: TOKEN }),
    );
    expect(allowedCli.code).toBe(0);
    const parsedReport = z.object({ completedCases: z.array(z.string()) }).parse(JSON.parse(allowedCli.stdout));
    expect(parsedReport.completedCases).toEqual(["S8-REACHABILITY", "P-017D"]);

    const updatedDisposable = devices.get("dev_disposable_1");
    expect(updatedDisposable?.labels).toEqual([]);
    expect(updatedDisposable?.modified_at).toBe(1_700_000_020);
    expect(labels.size).toBe(0);
    const sentTypes = activeServer.messages.map((msg) => wsMessageSchema.parse(msg).type);
    expect(sentTypes.filter((type) => type === "config/device_registry/update")).toHaveLength(2);
    expect(sentTypes.filter((type) => type === "persistent_notification/get").length).toBeGreaterThanOrEqual(3);
  });
});
