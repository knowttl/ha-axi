import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CommissioningError, createLiveClient, runCommissioning } from "../scripts/commissioning/harness.ts";
import { buildS8Cases } from "../scripts/live-commissioning.ts";
import { startFakeHa, type FakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runNode } from "./support/run.ts";

const TOKEN = "test-live-commissioning-token";
const wsTypeSchema = z.object({ type: z.string() });
const deviceUpdateFrameSchema = z.object({
  type: z.literal("config/device_registry/update"),
  device_id: z.string(),
  labels: z.array(z.string()).optional(),
});
const labelCreateFrameSchema = z.object({
  type: z.literal("config/label_registry/create"),
  name: z.string(),
});
const labelDeleteFrameSchema = z.object({
  type: z.literal("config/label_registry/delete"),
  label_id: z.string(),
});
const summarySchema = z.object({
  runId: z.string(),
  completedCases: z.array(z.string()),
  baselineNotificationCount: z.number(),
});

const tempDirs: string[] = [];
const servers: FakeHa[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-commissioning-test-"));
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

describe("live commissioning harness", () => {
  it("refuses unauthenticated requests before sending anything to the live origin", async () => {
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/": { status: 200, json: { message: "API running." } },
        "GET /api/config": { status: 200, json: { version: "2026.11.3", state: "RUNNING" } },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
      },
    });
    servers.push(fake);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_unauth",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: false,
      cases: ["AC-001"],
    });

    const result = await runNode(
      ["scripts/live-commissioning.ts", "--config", configPath],
      isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("UNAUTHENTICATED_REQUEST_REFUSED");
    expect(fake.requests).toHaveLength(0);
    expect(fake.messages).toHaveLength(0);

    expect(() => createLiveClient({ origin: fake.origin, token: "   ", caFile: fake.caFile })).toThrow(CommissioningError);

    const client = createLiveClient({ origin: fake.origin, token: TOKEN, caFile: fake.caFile });
    await expect(
      client.rest({ method: "GET", path: "/api/", headers: { authorization: "" } }),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED_REQUEST_REFUSED" });
    expect(fake.requests).toHaveLength(0);
    expect(fake.messages).toHaveLength(0);
  });

  it("stops immediately with a clear error when an unexpected persistent notification appears", async () => {
    const notifications: { notification_id: string; title: string; message: string }[] = [];
    let notificationReads = 0;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/": { status: 200, json: { message: "API running." } },
        "GET /api/config": { status: 200, json: { version: "2026.11.3", state: "RUNNING" } },
      },
      ws: {
        "persistent_notification/get": {
          frames: (id) => {
            notificationReads += 1;
            if (notificationReads === 2) {
              notifications.push({
                notification_id: "http-login",
                title: "Login attempt failed",
                message: "Login attempt or request with invalid authentication",
              });
            }
            return [{ id, type: "result", success: true, result: structuredClone(notifications) }];
          },
        },
        get_config: {
          frames: (id) => [{ id, type: "result", success: true, result: { version: "2026.11.3" } }],
        },
      },
    });
    servers.push(fake);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_notif",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: false,
      cases: ["AC-001", "AC-025"],
    });

    const result = await runNode(
      ["scripts/live-commissioning.ts", "--config", configPath],
      isolatedEnv(dir, {
        NODE_EXTRA_CA_CERTS: fake.caFile,
        HA_COMMISSIONING_TOKEN: TOKEN,
      }),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(result.stderr).toContain("AC-001");
    expect(result.stderr).toContain("http-login");

    const wsTypes = fake.messages
      .map((frame) => wsTypeSchema.safeParse(frame))
      .filter((parsed) => parsed.success)
      .map((parsed) => parsed.data.type);
    expect(wsTypes).not.toContain("get_config");
  });

  it("refuses P-017D before sending any request when no disposable device is configured", async () => {
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/device_registry/list": {
          frames: (id) => [
            {
              id,
              type: "result",
              success: true,
              result: [{ id: "sun_service_device", name: "Sun", labels: [], modified_at: 1700000000 }],
            },
          ],
        },
      },
    });
    servers.push(fake);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: fake.origin,
      runId: "20261201_nodev",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: true,
      cases: ["P-017D"],
    });

    const result = await runNode(
      ["scripts/live-commissioning.ts", "--config", configPath],
      isolatedEnv(dir, {
        NODE_EXTRA_CA_CERTS: fake.caFile,
        HA_COMMISSIONING_TOKEN: TOKEN,
      }),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("DISPOSABLE_DEVICE_REQUIRED");
    expect(result.stderr).toContain("P-017D");
    expect(fake.requests).toHaveLength(0);
    expect(fake.messages).toHaveLength(0);

    const client = createLiveClient({
      origin: fake.origin,
      token: TOKEN,
      caFile: fake.caFile,
      disposableDeviceIds: new Set(["disposable_only"]),
    });
    await expect(
      client.updateDeviceRegistry("sun_service_device", { labels: ["probe"] }, "P-017D"),
    ).rejects.toMatchObject({ code: "DISPOSABLE_DEVICE_REQUIRED" });
    expect(fake.messages).toHaveLength(0);
  });

  it("runs P-017D against a disposable device, verifies readback and label cleanup, excludes device modified_at, and catches drift", async () => {
    const device: { id: string; name: string; labels: string[]; modified_at: number } = {
      id: "disposable_dev_1",
      name: "Disposable Test Device",
      labels: [],
      modified_at: 1700000000,
    };
    let labels: { label_id: string; name: string }[] = [];
    let dropRestore = false;
    let ignoreAssign = false;
    let skipLabelDelete = false;
    const ref: { server?: FakeHa } = {};

    const server = await startFakeHa({
      token: TOKEN,
      routes: {
        "GET /api/": { status: 200, json: { message: "API running." } },
        "GET /api/config": { status: 200, json: { version: "2026.11.3", state: "RUNNING" } },
      },
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/device_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: [structuredClone(device)] }] },
        "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(labels) }] },
        "config/label_registry/create": {
          frames: (id) => {
            const parsed = labelCreateFrameSchema.safeParse(ref.server?.messages.at(-1));
            const created = { label_id: "probe_label_1", name: parsed.success ? parsed.data.name : "probe" };
            labels.push(created);
            return [{ id, type: "result", success: true, result: structuredClone(created) }];
          },
        },
        "config/label_registry/delete": {
          frames: (id) => {
            const parsed = labelDeleteFrameSchema.safeParse(ref.server?.messages.at(-1));
            if (!skipLabelDelete && parsed.success) {
              labels = labels.filter((entry) => entry.label_id !== parsed.data.label_id);
            }
            return [{ id, type: "result", success: true, result: null }];
          },
        },
        "config/device_registry/update": {
          frames: (id) => {
            const parsed = deviceUpdateFrameSchema.safeParse(ref.server?.messages.at(-1));
            if (parsed.success && parsed.data.device_id === device.id && parsed.data.labels !== undefined) {
              const isAssign = parsed.data.labels.length > 0;
              if ((!isAssign && !dropRestore) || (isAssign && !ignoreAssign)) {
                device.labels = [...parsed.data.labels];
              }
              device.modified_at += 12.5;
            }
            return [{ id, type: "result", success: true, result: structuredClone(device) }];
          },
        },
      },
    });
    ref.server = server;
    servers.push(server);

    const dir = makeTempDir();
    const configPath = writeConfig(dir, {
      origin: server.origin,
      runId: "20261201_disp",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      disposableDeviceId: "disposable_dev_1",
      allowWrites: true,
      cases: ["AC-001", "P-017D"],
    });
    const env = isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: server.caFile, HA_COMMISSIONING_TOKEN: TOKEN });

    const passRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath], env);
    expect(passRun.code).toBe(0);
    const summary = summarySchema.parse(JSON.parse(passRun.stdout));
    expect(summary.completedCases).toEqual(["AC-001", "P-017D"]);
    expect(device.modified_at).toBe(1700000025);
    expect(device.labels).toEqual([]);
    expect(labels).toEqual([]);

    ignoreAssign = true;
    const ignoredAssignRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath, "--cases", "P-017D"], env);
    expect(ignoredAssignRun.code).toBe(1);
    expect(ignoredAssignRun.stderr).toContain("did not take effect on readback");
    ignoreAssign = false;

    skipLabelDelete = true;
    const leftoverLabelRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath, "--cases", "P-017D"], env);
    expect(leftoverLabelRun.code).toBe(1);
    expect(leftoverLabelRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(leftoverLabelRun.stderr).toContain("ha_axi_probe_p017d_20261201_disp");
    skipLabelDelete = false;
    labels = [];

    dropRestore = true;
    const driftRun = await runNode(["scripts/live-commissioning.ts", "--config", configPath, "--cases", "P-017D"], env);
    expect(driftRun.code).toBe(1);
    expect(driftRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(driftRun.stderr).toContain("device:disposable_dev_1");
  });

  it("verifies baseline after a failed case and catches modified_at drift outside device records", async () => {
    const notifications: { notification_id: string; message: string; modified_at: number }[] = [
      { notification_id: "existing", message: "ok", modified_at: 100 },
    ];
    let mutateOnFail = false;

    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": {
          frames: (id) => [{ id, type: "result", success: true, result: structuredClone(notifications) }],
        },
      },
    });
    servers.push(fake);

    let caught: unknown;
    try {
      await runCommissioning({
        config: { origin: fake.origin, runId: "20261201_fail", allowWrites: false },
        token: TOKEN,
        caFile: fake.caFile,
        cases: [
          {
            id: "FAILING-CASE",
            writes: false,
            run: () => {
              mutateOnFail = true;
              notifications[0] = { notification_id: "existing", message: "ok", modified_at: 200 };
              return Promise.reject(new CommissioningError("UPSTREAM_ERROR", "simulated timeout after write"));
            },
          },
        ],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommissioningError);
    if (caught instanceof CommissioningError) {
      expect(caught.code).toBe("UNEXPECTED_STATE_CHANGE");
      expect(caught.message).toMatch(/existing.*simulated timeout after write/);
    }
    expect(mutateOnFail).toBe(true);
  });

  it("exposes and routes all documented standalone S8 replay and write cases through the guarded runner", async () => {
    const allIds = buildS8Cases({
      origin: "https://127.0.0.1:8123",
      runId: "20261201_all",
      allowWrites: true,
      disposableDeviceId: "disp_1",
    }).map((item) => item.id);

    for (const expectedId of [
      "AC-001", "AC-002", "AC-003", "AC-004", "AC-005", "AC-006", "AC-031", "AC-007", "AC-009",
      "AC-012", "AC-014", "AC-015", "AC-016", "AC-019", "AC-021", "AC-023", "AC-025", "AC-027",
      "AC-011", "AC-028", "AC-029", "AC-013", "AC-017", "AC-018", "AC-010", "AC-020", "AC-022",
      "AC-030", "AC-024", "AC-025W",
    ]) {
      expect(allIds).toContain(expectedId);
    }

    let labels: { label_id: string; name: string }[] = [];
    const ref: { server?: FakeHa } = {};
    const fake = await startFakeHa({
      token: TOKEN,
      routes: {},
      ws: {
        "persistent_notification/get": { frames: (id) => [{ id, type: "result", success: true, result: [] }] },
        "config/label_registry/list": { frames: (id) => [{ id, type: "result", success: true, result: structuredClone(labels) }] },
        "config/label_registry/create": {
          frames: (id) => {
            const parsed = labelCreateFrameSchema.safeParse(ref.server?.messages.at(-1));
            const created = { label_id: "ac017_label", name: parsed.success ? parsed.data.name : "probe" };
            labels.push(created);
            return [{ id, type: "result", success: true, result: structuredClone(created) }];
          },
        },
        "config/label_registry/update": { frames: (id) => [{ id, type: "result", success: true, result: labels[0] ?? null }] },
        "config/label_registry/delete": {
          frames: (id) => {
            const parsed = labelDeleteFrameSchema.safeParse(ref.server?.messages.at(-1));
            if (parsed.success) labels = labels.filter((entry) => entry.label_id !== parsed.data.label_id);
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
      runId: "20261201_ac017",
      tokenEnv: "HA_COMMISSIONING_TOKEN",
      allowWrites: true,
      cases: ["AC-017"],
    });
    const run = await runNode(
      ["scripts/live-commissioning.ts", "--config", configPath],
      isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: fake.caFile, HA_COMMISSIONING_TOKEN: TOKEN }),
    );
    expect(run.code).toBe(0);
    expect(summarySchema.parse(JSON.parse(run.stdout)).completedCases).toEqual(["AC-017"]);
  });
});
