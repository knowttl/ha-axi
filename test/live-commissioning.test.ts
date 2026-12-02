import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CommissioningError, createLiveClient } from "../scripts/commissioning/harness.ts";
import { startFakeHa, type FakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runNode } from "./support/run.ts";

const TOKEN = "test-live-commissioning-token";
const wsTypeSchema = z.object({ type: z.string() });
const deviceUpdateFrameSchema = z.object({
  type: z.literal("config/device_registry/update"),
  device_id: z.string(),
  labels: z.array(z.string()).optional(),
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

  it("runs P-017D against a disposable device, excludes modified_at from exact-restore, and catches real field drift", async () => {
    const device: { id: string; name: string; labels: string[]; modified_at: number } = {
      id: "disposable_dev_1",
      name: "Disposable Test Device",
      labels: [],
      modified_at: 1700000000,
    };
    let dropRestore = false;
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
        "config/label_registry/create": { frames: (id) => [{ id, type: "result", success: true, result: { label_id: "probe_label_1" } }] },
        "config/label_registry/delete": { frames: (id) => [{ id, type: "result", success: true, result: null }] },
        "config/device_registry/update": {
          frames: (id) => {
            const parsed = deviceUpdateFrameSchema.safeParse(ref.server?.messages.at(-1));
            if (parsed.success && parsed.data.device_id === device.id && parsed.data.labels !== undefined) {
              if (!dropRestore || parsed.data.labels.length > 0) {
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

    const passRun = await runNode(
      ["scripts/live-commissioning.ts", "--config", configPath],
      isolatedEnv(dir, {
        NODE_EXTRA_CA_CERTS: server.caFile,
        HA_COMMISSIONING_TOKEN: TOKEN,
      }),
    );

    expect(passRun.code).toBe(0);
    const summary = summarySchema.parse(JSON.parse(passRun.stdout));
    expect(summary.completedCases).toEqual(["AC-001", "P-017D"]);
    expect(device.modified_at).toBe(1700000025);
    expect(device.labels).toEqual([]);

    dropRestore = true;
    const driftRun = await runNode(
      ["scripts/live-commissioning.ts", "--config", configPath, "--cases", "P-017D"],
      isolatedEnv(dir, {
        NODE_EXTRA_CA_CERTS: server.caFile,
        HA_COMMISSIONING_TOKEN: TOKEN,
      }),
    );
    expect(driftRun.code).toBe(1);
    expect(driftRun.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(driftRun.stderr).toContain("device:disposable_dev_1");
  });
});
