import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { FAKE_BACKUP_ID, loadFixture, startFakeHa, type FakeHa, type Reply, type WsReply } from "./support/fake-ha.ts";
import { startFakeArtium, type ArtiumScope, type FakeArtium } from "./support/fake-artium.ts";
import { isolatedEnv, runNode, type Run } from "./support/run.ts";

const TOKEN = "test-live-commissioning-token";
const PRIMARY = `artd_${"P".repeat(43)}`;
const READ_ONLY = `artd_${"R".repeat(43)}`;
const READ_GRANT = `artd_${"G".repeat(43)}`;
const TOOL_VERSION = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;
const summarySchema = z.object({
  completedCases: z.array(z.string()),
  backupId: z.string().optional(),
  evidence: z.array(z.record(z.string(), z.unknown())),
});
const frameSchema = z.object({ type: z.string(), name: z.string().optional(), label_id: z.string().optional() }).loose();

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-artium-test-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function result(id: number, value: unknown): unknown[] {
  return [{ id, type: "result", success: true, result: value }];
}

type HomeOptions = { readonly notificationsAt?: (read: number) => readonly Record<string, unknown>[]; readonly ws?: Readonly<Record<string, WsReply>> };

async function startHome(options: HomeOptions = {}): Promise<FakeHa> {
  const states = new Map<string, unknown>();
  const labels: { label_id: string; name: string; description?: string }[] = [];
  let notificationReads = 0;
  let messages: readonly unknown[] = [];
  const lastFrame = (): z.infer<typeof frameSchema> => frameSchema.parse(messages.at(-1));
  const stateRoute: Reply = {
    handle: (request) => {
      const entity = request.url.split("/").pop() ?? "";
      if (request.method === "POST") {
        const body = z.object({ state: z.string() }).loose().parse(JSON.parse(request.body.toString("utf8")));
        const record = { entity_id: entity, state: body.state, attributes: body["attributes"] ?? {}, last_changed: "2026-12-10T00:00:00+00:00", last_updated: "2026-12-10T00:00:00+00:00", context: { id: "c" } };
        const existed = states.has(entity);
        states.set(entity, record);
        return { status: existed ? 200 : 201, json: record };
      }
      if (request.method === "DELETE") return states.delete(entity) ? { status: 200, json: { message: "Entity removed." } } : { status: 404, json: { message: "Entity not found." } };
      const found = states.get(entity);
      return found === undefined ? { status: 404, json: { message: "Entity not found." } } : { status: 200, json: found };
    },
  };
  const fake = await startFakeHa({
    token: TOKEN,
    routes: {
      "GET /api/": { status: 200, json: { message: "API running." } },
      "GET /api/config": { status: 200, json: loadFixture("core-config.json") },
      "GET /api/states": { handle: () => ({ status: 200, json: [...states.values()] }) },
      "GET /api/states/*": stateRoute,
      "POST /api/states/*": stateRoute,
      "DELETE /api/states/*": stateRoute,
    },
    ws: {
      "persistent_notification/get": {
        frames: (id) => {
          notificationReads += 1;
          return result(id, options.notificationsAt?.(notificationReads) ?? []);
        },
      },
      get_config: { frames: (id) => result(id, { version: "2026.11.3", state: "RUNNING" }) },
      "config/label_registry/list": { frames: (id) => result(id, structuredClone(labels)) },
      "config/label_registry/create": {
        frames: (id) => {
          const created = { label_id: `probe_label_${String(id)}`, name: lastFrame().name ?? "" };
          labels.push(created);
          return result(id, created);
        },
      },
      "config/label_registry/update": { frames: (id) => result(id, labels.find((label) => label.label_id === lastFrame().label_id) ?? null) },
      "config/label_registry/delete": {
        frames: (id) => {
          const index = labels.findIndex((label) => label.label_id === lastFrame().label_id);
          if (index >= 0) labels.splice(index, 1);
          return result(id, null);
        },
      },
      ...options.ws,
    },
  });
  messages = fake.messages;
  cleanups.push(() => fake.close());
  return fake;
}

async function startArtium(ha: FakeHa, scopes: Readonly<Record<string, ArtiumScope>> = { [PRIMARY]: "full" }, readOnlyInstances?: readonly string[]): Promise<FakeArtium> {
  const artium = await startFakeArtium({ ha, haToken: TOKEN, credentials: scopes, toolVersion: TOOL_VERSION, ...(readOnlyInstances === undefined ? {} : { readOnlyInstances }) });
  cleanups.push(() => artium.close());
  return artium;
}

function writeSecret(dir: string, name: string, value: string): string {
  const path = join(dir, name);
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  return path;
}

async function runHarness(dir: string, ha: FakeHa, config: Readonly<Record<string, unknown>>): Promise<Run & { readonly scratch: string }> {
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const configPath = join(dir, "commissioning.json");
  writeFileSync(configPath, JSON.stringify({ origin: ha.origin, tokenEnv: "HA_COMMISSIONING_TOKEN", ...config }));
  const run = await runNode(
    ["scripts/live-commissioning.ts", "--config", configPath],
    isolatedEnv(dir, { NODE_EXTRA_CA_CERTS: ha.caFile, HA_COMMISSIONING_TOKEN: TOKEN, TMPDIR: scratch }),
  );
  return { ...run, scratch };
}

function artiumConfig(dir: string, artium: FakeArtium, extra: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return { dispatch: "artium", artium: { url: artium.url, caFile: artium.caFile, credentialFile: writeSecret(dir, "primary.token", PRIMARY), ...extra } };
}

function wsFrames(ha: FakeHa, type: string): readonly z.infer<typeof frameSchema>[] {
  return ha.messages.map((message) => frameSchema.safeParse(message)).flatMap((parsed) => (parsed.success && parsed.data.type === type ? [parsed.data] : []));
}

function expectNoLeak(run: Run, ha: FakeHa, artium: FakeArtium): void {
  for (const secret of [PRIMARY, READ_ONLY, READ_GRANT, TOKEN]) {
    expect(run.stdout).not.toContain(secret);
    expect(run.stderr).not.toContain(secret);
  }
  for (const request of artium.requests) expect(`${request.authorization} ${request.body}`).not.toContain(TOKEN);
  for (const request of ha.requests) expect(`${JSON.stringify(request.headers)} ${request.body.toString("utf8")}`).not.toContain("artd_");
  expect(JSON.stringify(ha.messages)).not.toContain("artd_");
}

describe("live commissioning through Artium", () => {
  it("dispatches reads and writes through Artium, keeps guard reads direct, and removes the client session", { timeout: 60_000 }, async () => {
    const dir = tempDir();
    const ha = await startHome();
    const artium = await startArtium(ha);

    const run = await runHarness(dir, ha, { runId: "20261210_art", allowWrites: true, cases: ["ART-CRED", "ART-RESYNC", "ART-READ", "ART-WRITE", "AC-017"], ...artiumConfig(dir, artium, { expectedToolVersion: TOOL_VERSION }) });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const summary = summarySchema.parse(JSON.parse(run.stdout));
    expect(summary.completedCases).toEqual(["ART-CRED", "ART-RESYNC", "ART-READ", "ART-WRITE", "AC-017"]);
    expect(summary.backupId).toBe(FAKE_BACKUP_ID);
    expect(summary.evidence).toEqual([
      { caseId: "ART-CRED", response: { doctorExitCode: 0, previewConfirmed: true }, readback: { status: 404 } },
      { caseId: "ART-RESYNC", response: { exitCode: 0, tool: { name: "ha-axi", status: "ok", version: TOOL_VERSION, readOnly: false, instances: 1 } }, readback: { homeAssistantVersion: "2026.11.3" } },
      { caseId: "ART-READ", response: { exitCode: 0, version: "2026.11.3", errorCode: null }, readback: { version: "2026.11.3" } },
      { caseId: "ART-WRITE", response: { outcome: "executed_verified" }, readback: { afterWrite: { status: 200, state: "ok" }, absentAfterCleanup: true } },
    ]);

    const dispatched = artium.runs.map((item) => [item.write, ...item.args.slice(0, 7)]);
    expect(dispatched).toContainEqual([false, "states", "set", "sensor.ha_axi_probe_20261210_art_artium", "ok", "--payload-file", "payload.json"]);
    expect(dispatched).toContainEqual([true, "states", "set", "sensor.ha_axi_probe_20261210_art_artium", "ok", "--payload-file", "payload.json", "--execute"]);
    expect(dispatched).toContainEqual([true, "api", "DELETE", "/api/states/sensor.ha_axi_probe_20261210_art_artium"]);
    expect(dispatched).toContainEqual([true, "ws", "config/label_registry/create", "--payload-file", "payload.json"]);
    expect(dispatched).toContainEqual([true, "ws", "config/label_registry/update", "--payload-file", "payload.json"]);
    expect(dispatched).toContainEqual([true, "ws", "config/label_registry/delete", "--payload-file", "payload.json"]);
    expect(artium.runs.filter((item) => item.write).every((item) => item.scope === "full")).toBe(true);
    expect(artium.runs.some((item) => item.args.includes("persistent_notification/get") || item.args.includes("config/label_registry/list"))).toBe(false);
    expect(wsFrames(ha, "config/label_registry/create")).toHaveLength(artium.runs.filter((item) => item.args[1] === "config/label_registry/create").length);
    expect(wsFrames(ha, "persistent_notification/get").length).toBeGreaterThan(5);
    expect(wsFrames(ha, "backup/generate")).toHaveLength(1);

    expectNoLeak(run, ha, artium);
    expect(artium.revoked).toHaveLength(1);
    expect(readdirSync(run.scratch).filter((name) => name.startsWith("ha-axi-commissioning-artium-"))).toEqual([]);
  });

  it("records Artium's refusal and the Home Assistant readback for a read-only instance, a read-only token and a read grant", { timeout: 60_000 }, async () => {
    const dir = tempDir();
    const ha = await startHome();
    const artium = await startArtium(ha, { [PRIMARY]: "full", [READ_ONLY]: "readOnlyToken", [READ_GRANT]: "readGrant" }, ["ro"]);

    const run = await runHarness(dir, ha, {
      runId: "20261210_ref",
      allowWrites: true,
      cases: ["ART-RO-INSTANCE", "ART-RO-TOKEN", "ART-READ-GRANT"],
      ...artiumConfig(dir, artium, {
        readOnlyInstance: "ro",
        readOnlyCredentialFile: writeSecret(dir, "read-only.token", READ_ONLY),
        readGrantCredentialFile: writeSecret(dir, "read-grant.token", READ_GRANT),
      }),
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(summarySchema.parse(JSON.parse(run.stdout)).evidence).toEqual([
      { caseId: "ART-RO-INSTANCE", response: { exitCode: 2, errorCode: "FLAG_BLOCKED" }, readback: { labelPresent: false } },
      { caseId: "ART-RO-TOKEN", response: { exitCode: 1, errorCode: "DELEGATED_SCOPE_DENIED" }, readback: { labelPresent: false } },
      { caseId: "ART-READ-GRANT", response: { exitCode: 1, errorCode: "DELEGATED_SCOPE_DENIED" }, readback: { labelPresent: false } },
    ]);
    expect(artium.runs.map((item) => [item.scope, item.instance ?? null])).toEqual([["full", "ro"], ["readOnlyToken", null], ["readGrant", null]]);
    expect(wsFrames(ha, "config/label_registry/create")).toHaveLength(0);
    expectNoLeak(run, ha, artium);
    expect(artium.revoked).toHaveLength(3);
    expect(readdirSync(run.scratch).filter((name) => name.startsWith("ha-axi-commissioning-artium-"))).toEqual([]);
  });

  it("stops and cleans up when Artium accepts a write the refusal case expected it to refuse", { timeout: 60_000 }, async () => {
    const dir = tempDir();
    const ha = await startHome();
    const artium = await startArtium(ha, { [PRIMARY]: "full", [READ_ONLY]: "full" });

    const run = await runHarness(dir, ha, {
      runId: "20261210_acc",
      allowWrites: true,
      cases: ["ART-RO-TOKEN"],
      ...artiumConfig(dir, artium, { readOnlyCredentialFile: writeSecret(dir, "read-only.token", READ_ONLY) }),
    });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("UNEXPECTED_STATE_CHANGE");
    expect(run.stderr).toContain("expected Artium to refuse the write with DELEGATED_SCOPE_DENIED");
    expect(wsFrames(ha, "config/label_registry/create")).toHaveLength(1);
    expect(wsFrames(ha, "config/label_registry/delete")).toHaveLength(1);
    expectNoLeak(run, ha, artium);
    expect(artium.revoked).toHaveLength(2);
    expect(readdirSync(run.scratch).filter((name) => name.startsWith("ha-axi-commissioning-artium-"))).toEqual([]);
  });

  it("stops on an unexpected notification before dispatching the next write through Artium", { timeout: 60_000 }, async () => {
    const dir = tempDir();
    const login = { notification_id: "http-login", title: "Login attempt failed", message: "Login attempt or request with invalid authentication" };
    const ha = await startHome({ notificationsAt: (read) => (read >= 3 ? [login] : []) });
    const artium = await startArtium(ha);

    const run = await runHarness(dir, ha, { runId: "20261210_stop", allowWrites: true, cases: ["ART-READ", "ART-WRITE"], ...artiumConfig(dir, artium) });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("UNEXPECTED_STATE_CHANGE: Stopped after case ART-READ: persistent notifications changed unexpectedly (added [http-login])");
    expect(artium.runs.map((item) => item.args.slice(0, 2))).toEqual([["ws", "get_config"]]);
    expect(ha.requests.some((request) => request.method === "POST")).toBe(false);
    expect(artium.revoked).toHaveLength(1);
    expect(readdirSync(run.scratch).filter((name) => name.startsWith("ha-axi-commissioning-artium-"))).toEqual([]);
  });

  it("refuses a local read-only refusal probe in Artium mode before it can write", { timeout: 60_000 }, async () => {
    const dir = tempDir();
    const ha = await startHome();
    const artium = await startArtium(ha);

    const run = await runHarness(dir, ha, { runId: "20261210_ro", allowWrites: true, cases: ["AC-025W"], ...artiumConfig(dir, artium) });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("INVALID_CONFIG: Refused Artium dispatch of ha-axi ws config/label_registry/create");
    expect(artium.runs).toEqual([]);
    expect(wsFrames(ha, "config/label_registry/create")).toHaveLength(0);
    expect(artium.revoked).toHaveLength(1);
  });

  it("refuses Artium mode without an Artium block before any request", { timeout: 30_000 }, async () => {
    const dir = tempDir();
    const ha = await startHome();

    const run = await runHarness(dir, ha, { runId: "20261210_cfg", allowWrites: false, cases: ["AC-001"], dispatch: "artium" });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("INVALID_CONFIG");
    expect(ha.requests).toHaveLength(0);
  });
});

describe("pre-write backup", () => {
  for (const [label, reply] of [
    ["the backup fails", { frames: (id: number) => [{ id, type: "result", success: false, error: { code: "home_assistant_error", message: "Backup manager busy" } }] }],
    ["the backup returns no ID", { frames: (id: number) => result(id, {}) }],
  ] as const) {
    it(`stops a write run with no writes when ${label}`, { timeout: 30_000 }, async () => {
      const dir = tempDir();
      const ha = await startHome({ ws: { "backup/generate": reply } });

      const run = await runHarness(dir, ha, { runId: "20261210_bkp", allowWrites: true, cases: ["AC-017"] });

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("backup/generate");
      expect(wsFrames(ha, "backup/generate")).toHaveLength(1);
      expect(wsFrames(ha, "config/label_registry/create")).toHaveLength(0);
      expect(ha.requests.some((request) => request.method === "POST")).toBe(false);
    });
  }

  it("records the fresh backup ID before the first write of a local run", { timeout: 30_000 }, async () => {
    const dir = tempDir();
    const ha = await startHome();

    const run = await runHarness(dir, ha, { runId: "20261210_lbk", allowWrites: true, cases: ["AC-017"] });

    expect(run.stderr).toBe("");
    expect(summarySchema.parse(JSON.parse(run.stdout)).backupId).toBe(FAKE_BACKUP_ID);
    const types = ha.messages.map((message) => frameSchema.parse(message).type);
    expect(types.indexOf("backup/info")).toBeLessThan(types.indexOf("config/label_registry/create"));
  });
});
