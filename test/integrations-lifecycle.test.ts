import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { expect, it } from "vitest";
import { z } from "zod";
import { isolatedEnv, writeProfile } from "./support/run.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();
const previewSchema = z.object({ confirm: z.string() });

async function execute(args: readonly string[], env: NodeJS.ProcessEnv) {
  const preview = await runCli(args, env);
  expect(preview.code, preview.stdout).toBe(0);
  const { confirm } = previewSchema.parse(decode(preview.stdout));
  return await runCli([...args, "--execute", "--confirm", confirm], env);
}

it("removes an accidentally created flow entry using its printed undo command", async () => {
  const home = mkdtempSync(join(tmpdir(), "integration-undo-"));
  let exists = false;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      "POST /api/config/config_entries/flow": { handle: () => {
        exists = true;
        return { json: { type: "create_entry", flow_id: "flow_1", handler: "example", title: "Example", result: { entry_id: "entry_1", domain: "example", title: "Example", state: "loaded" } } };
      } },
      "DELETE /api/config/config_entries/entry/entry_1": { handle: () => { exists = false; return { json: { require_restart: false } }; } },
    },
    ws: { "config_entries/get_single": { frames: (id) => exists
      ? [{ id, type: "result", success: true, result: { config_entry: { entry_id: "entry_1", state: "loaded", disabled_by: null } } }]
      : [{ id, type: "result", success: false, error: { code: "not_found", message: "Not found" } }] } },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow", "integrations.delete"] });
    const env = isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });
    const created = await execute(["integrations", "flows", "start", "example"], env);
    expect(created.code, created.stdout).toBe(0);
    const match = /`ha-axi (integrations remove entry_1)`/.exec(created.stdout);
    expect(match, created.stdout).not.toBeNull();
    const removed = await execute((match?.[1] ?? "").split(" "), env);
    expect(removed.code, removed.stdout).toBe(0);
    expect(decode(removed.stdout)).toMatchObject({ outcome: "executed_verified", details: { removed: true, entryId: "entry_1", requireRestart: false } });
    expect(exists).toBe(false);
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it("manages and deletes entries through the confirmed write gate", async () => {
  const home = mkdtempSync(join(tmpdir(), "integration-lifecycle-"));
  let disabledBy: string | null = null;
  let subentryExists = true;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: { "POST /api/config/config_entries/entry/entry_1/reload": { json: { require_restart: false } } },
    ws: {
      "config_entries/get_single": { frames: (id) => [{ id, type: "result", success: true, result: { config_entry: { entry_id: "entry_1", state: "loaded", disabled_by: disabledBy } } }] },
      "config_entries/disable": { frames: (id, message) => {
        disabledBy = z.object({ disabled_by: z.string().nullable() }).parse(message).disabled_by;
        return [{ id, type: "result", success: true, result: { require_restart: false } }];
      } },
      "config_entries/subentries/delete": { frames: (id) => { subentryExists = false; return [{ id, type: "result", success: true, result: null }]; } },
      "config_entries/subentries/list": { frames: (id) => [{ id, type: "result", success: true, result: subentryExists ? [{ subentry_id: "sub_1" }] : [] }] },
    },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.manage", "integrations.delete"] });
    const env = isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });
    const refused = await runCli(["integrations", "disable", "entry_1", "--execute"], env);
    expect(refused.code).not.toBe(0);
    expect(disabledBy).toBeNull();
    for (const [args, details] of [
      [["integrations", "reload", "entry_1"], { state: "loaded", requireRestart: false }],
      [["integrations", "disable", "entry_1"], { disabledBy: "user", requireRestart: false }],
      [["integrations", "enable", "entry_1"], { disabledBy: null, requireRestart: false }],
      [["integrations", "subentries", "delete", "entry_1", "sub_1"], { deleted: true, subentryId: "sub_1" }],
    ] as const) {
      const result = await execute(args, env);
      expect(result.code, result.stdout).toBe(0);
      expect(decode(result.stdout)).toMatchObject({ outcome: "executed_verified", details });
    }
    const previousCount = ha.messages.filter((message) => z.object({ type: z.literal("config_entries/disable") }).safeParse(message).success).length;
    const unchanged = await execute(["integrations", "enable", "entry_1"], env);
    expect(decode(unchanged.stdout)).toMatchObject({ outcome: "executed_verified", details: { unchanged: true } });
    expect(ha.messages.filter((message) => z.object({ type: z.literal("config_entries/disable") }).safeParse(message).success)).toHaveLength(previousCount);
    const unknown = await runCli(["integrations", "update", "entry_1"], env);
    expect(unknown.code).not.toBe(0);
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it("refuses ungranted and read-only writes and reports failed readback", async () => {
  const home = mkdtempSync(join(tmpdir(), "integration-gate-"));
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      "POST /api/config/config_entries/entry/entry_1/reload": { status: 403, text: "Entry cannot be reloaded" },
      "DELETE /api/config/config_entries/entry/entry_1": { json: { require_restart: false } },
    },
    ws: { "config_entries/get_single": { frames: (id) => [{ id, type: "result", success: true, result: { config_entry: { entry_id: "entry_1", state: "loaded", disabled_by: null } } }] } },
  });
  try {
    const env = isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.manage"] });
    const refused = await execute(["integrations", "remove", "entry_1"], env);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).toContain("WRITE_DISABLED");
    expect(ha.requests.filter((request) => request.method === "DELETE")).toHaveLength(0);
    const readonly = await execute(["integrations", "reload", "entry_1"], { ...env, HA_AXI_READ_ONLY: "true" });
    expect(readonly.stdout).toContain("WRITE_DISABLED");
    const reload = await execute(["integrations", "reload", "entry_1"], env);
    expect(reload.code).toBe(5);
    expect(reload.stdout).toContain("NOT_EDITABLE");
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.delete"] });
    const mismatch = await execute(["integrations", "remove", "entry_1"], env);
    expect(mismatch.code).toBe(6);
    expect(mismatch.stdout).toContain("READBACK_MISMATCH");
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
