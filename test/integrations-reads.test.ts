import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { expect, it } from "vitest";
import { isolatedEnv } from "./support/run.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();

it("reads integration entries, handlers and discovery flows through the CLI", async () => {
  const home = mkdtempSync(join(tmpdir(), "integrations-"));
  const result = (value: unknown) => ({ frames: (id: number) => [{ id, type: "result", success: true, result: value }] });
  const entry = { entry_id: "abc", domain: "example", title: "Example", state: "loaded", supports_options: true, supports_reconfigure: false, supported_subentry_types: {}, disabled_by: null, reason: null, num_subentries: 1 };
  const ha = await startFakeHa({ token: "fake-token", routes: { "GET /api/config/config_entries/flow_handlers": { json: ["example"] } }, ws: {
    "config_entries/get": result([entry]),
    "config_entries/get_single": result({ config_entry: entry }),
    "config_entries/subentries/list": result([{ subentry_id: "sub", subentry_type: "child", title: "Child", unique_id: null }]),
    "config_entries/flow/progress": result([{ flow_id: "flow", handler: "example", context: { source: "discovery", unique_id: "unique" }, step_id: "user" }]),
  } });
  try {
    const env = isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile, HA_AXI_READ_ONLY: "true" });
    const expected = [
      [["list", "--domain", "example"], { count: 1, integrations: [{ domain: "example", title: "Example", state: "loaded", entryId: "abc" }], loaded: 1 }],
      [["get", "abc"], { entry, subentries: [{ subentryId: "sub", subentryType: "child", title: "Child", uniqueId: null }] }],
      [["handlers"], { count: 1, total: 1, handlers: ["example"] }],
      [["flows", "list"], { count: 1, flows: [{ flowId: "flow", handler: "example", source: "discovery", stepId: "user", ignorable: true, placeholders: {} }] }],
      [["subentries", "list", "abc"], { count: 1, subentries: [{ subentryId: "sub", subentryType: "child", title: "Child", uniqueId: null }] }],
    ] as const;
    for (const [args, value] of expected) {
      const run = await runCli(["integrations", ...args], env);
      expect(run.code, run.stdout).toBe(0);
      expect(decode(run.stdout)).toMatchObject(value);
    }
    expect(ha.messages).toContainEqual({ id: 1, type: "config_entries/get", domain: "example" });
    const invalid = await runCli(["integrations", "get", "../bad"], env);
    expect(invalid.code).toBe(2);
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it("allows raw flow reads only through the write policy and progress as a read", async () => {
  const home = mkdtempSync(join(tmpdir(), "integrations-raw-"));
  const ha = await startFakeHa({ token: "fake-token", routes: { "POST /api/config/config_entries/flow": { json: { type: "form" } } }, ws: { "config_entries/flow/progress": { frames: (id) => [{ id, type: "result", success: true, result: [] }] }, "config_entries/flow/ignore": { frames: (id) => [{ id, type: "result", success: true, result: null }] } } });
  try {
    const env = isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile, HA_AXI_READ_ONLY: "true" });
    const read = await runCli(["ws", "config_entries/flow/progress"], env);
    expect(read.code, read.stdout).toBe(0);
    const enabled = isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });
    const wsWrite = await runCli(["ws", "config_entries/flow/ignore"], enabled);
    expect(wsWrite.code, wsWrite.stdout).toBe(0);
    expect(ha.messages).toContainEqual({ id: 1, type: "config_entries/flow/ignore" });
    const dispatched = await runCli(["api", "POST", "/api/config/config_entries/flow"], enabled);
    expect(dispatched.code, dispatched.stdout).toBe(0);
    expect(decode(dispatched.stdout)).toMatchObject({ status: 200, body: { type: "form" } });
    expect(ha.requests.some((request) => request.method === "POST" && request.url === "/api/config/config_entries/flow")).toBe(true);
    for (const family of ["flow", "options/flow", "subentries/flow"]) {
      for (const method of ["GET", "POST", "DELETE"]) {
        const path = `/api/config/config_entries/${family}/abc`;
        const write = await runCli(["api", method, path], env);
        expect(write.code, write.stdout).toBe(4);
        expect(write.stdout).toContain("WRITE_DISABLED");
        expect(ha.requests.filter((request) => request.url === path)).toHaveLength(0);
      }
    }
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it("caps and filters handlers and validates IDs before credentials", async () => {
  const home = mkdtempSync(join(tmpdir(), "integration-handlers-"));
  const domains = Array.from({ length: 102 }, (_, index) => `domain_${String(index).padStart(3, "0")}`);
  const ha = await startFakeHa({ token: "fake-token", routes: { "GET /api/config/config_entries/flow_handlers*": { json: domains } } });
  try {
    const env = isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });
    const capped = await runCli(["integrations", "handlers"], env);
    expect(decode(capped.stdout)).toMatchObject({ count: 100, total: 102, handlers: domains.slice(0, 100) });
    const all = await runCli(["integrations", "handlers", "--all"], env);
    expect(decode(all.stdout)).toMatchObject({ count: 102, total: 102, handlers: domains });
    const filtered = await runCli(["integrations", "handlers", "--type", "helper", "--search", "101"], env);
    expect(decode(filtered.stdout)).toMatchObject({ count: 1, total: 1, handlers: ["domain_101"] });
    expect(ha.requests.some((request) => request.url === "/api/config/config_entries/flow_handlers?type=helper")).toBe(true);
    for (const bad of ["../bad", "a/b", "a".repeat(129)]) {
      const invalid = await runCli(["integrations", "subentries", "list", bad], isolatedEnv(home, { NODE_EXTRA_CA_CERTS: ha.caFile }));
      expect(invalid.code, invalid.stdout).toBe(2);
      expect(invalid.stdout).toContain("INVALID_ARGUMENT");
    }
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
