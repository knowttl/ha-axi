import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli } from "./support/run.ts";

const CANARY = "canary-diagnostics-token-5d1";
const frame = z.record(z.string(), z.unknown());
const SYSTEM_LOG = z.object({ result: z.array(frame) }).parse(loadFixture("system-log-list.json")).result;
const [WARNING = {}] = SYSTEM_LOG;
const REPAIRS = frame.parse(loadFixture("repairs-list.json"));
const CONFIG_ENTRIES = z.object({ config_entries: frame }).parse(loadFixture("P-004-repairs-entries-response.json")).config_entries;
const TEMPLATE = readFileSync(join(import.meta.dirname, "fixtures", "template-response.txt"), "utf8");
const ISO_SECONDS = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z";
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-diagnostics-"));
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(routes: Readonly<Record<string, Reply>>, ws: Readonly<Record<string, WsReply>> = {}): Promise<FakeHa> {
  fake = await startFakeHa({ token: CANARY, routes, ws });
  return fake;
}

const env = (ha: FakeHa, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_ORIGIN: ha.origin, HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...extra });

const reply = (recorded: Readonly<Record<string, unknown>>): WsReply => ({ frames: (id) => [{ ...recorded, id }] });
const result = (value: unknown): WsReply => ({ frames: (id) => [{ id, type: "result", success: true, result: value }] });

function window(url: string, path: string, query: string): { start: number; end: number } {
  const match = new RegExp(`^${path}(${ISO_SECONDS})\\?${query}end_time=(${ISO_SECONDS.replaceAll(":", "%3A")})`).exec(url);
  expect(match, url).not.toBeNull();
  return { start: Date.parse(match?.[1] ?? ""), end: Date.parse(decodeURIComponent(match?.[2] ?? "")) };
}

describe("AC-003 logs list", () => {
  it("returns system log entries at or above --level warning with source file and count", async () => {
    const info = { ...WARNING, level: "INFO", message: ["Routine startup note"], source: ["components/example/__init__.py", 7] };
    const ha = await serve({}, { "system_log/list": result([WARNING, info]) });
    const run = await runCli(["logs", "list", "--level", "warning"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      count: 1,
      entries: [{
        level: "WARNING",
        source: "components/example/sensor.py:42",
        occurrences: 2,
        lastOccurred: "2026-11-30T21:20:00.123Z",
        message: "Example warning message from integration",
      }],
      total: 2,
    });
    expect(ha.messages.slice(1)).toEqual([{ id: 1, type: "system_log/list" }]);
  });

  it("states the empty result when no entry reaches --level error", async () => {
    const ha = await serve({}, { "system_log/list": reply(frame.parse(loadFixture("system-log-list.json"))) });
    const run = await runCli(["logs", "list", "--level", "error"], env(ha));
    expect(decode(run.stdout)).toEqual({ count: 0, entries: "0 results: no log entries at level error or above", total: 1 });
  });
});

describe("AC-004 repairs and integrations", () => {
  it("prints an explicit 0 results state when there are no repair issues", async () => {
    const ha = await serve({}, { "repairs/list_issues": reply(REPAIRS) });
    const run = await runCli(["repairs", "list"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ count: 0, issues: "0 results: no repair issues", active: 0 });
  });

  it("lists config entries with domain and state", async () => {
    const ha = await serve({}, { "config_entries/get": reply(CONFIG_ENTRIES) });
    const run = await runCli(["integrations", "list"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      count: 1,
      integrations: [{ domain: "sun", title: "Sun", state: "loaded", entryId: "01EXAMPLECONFIGENTRY000001" }],
      loaded: 1,
    });
  });

  it.each([
    ["a result with an unexpected shape", result({ issues: [{ domain: "example" }] }), 6, "INVALID_RESPONSE"],
    ["a non-admin token", { frames: (id: number) => [{ id, type: "result", success: false, error: { code: "unauthorized", message: "Unauthorized" } }] }, 3, "FORBIDDEN"],
  ])("maps %s to a structured error", async (_case, ws, code, error) => {
    const ha = await serve({}, { "repairs/list_issues": ws });
    const run = await runCli(["repairs", "list"], env(ha));
    expect(run.code).toBe(code);
    expect(run.stdout).toContain(`code: ${error}`);
  });
});

describe("AC-005 template render", () => {
  it("returns the text/plain rendering through a read-only POST under HA_AXI_READ_ONLY=true", async () => {
    const ha = await serve({ "POST /api/template": { text: TEMPLATE } });
    const run = await runCli(["template", "render", "{{ states('sun.sun') }}"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ result: TEMPLATE });
    expect(ha.requests.map(({ method, url, body }): unknown[] => [method, url, z.unknown().parse(JSON.parse(body.toString("utf8")))])).toEqual([
      ["POST", "/api/template", { template: "{{ states('sun.sun') }}" }],
    ]);
  });

  it("reports a template Home Assistant cannot render as INVALID_ARGUMENT", async () => {
    const ha = await serve({ "POST /api/template": { status: 400, text: "Error rendering template: TemplateSyntaxError: unexpected '}'" } });
    const run = await runCli(["template", "render", "{{ }"], env(ha));
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("code: INVALID_ARGUMENT");
    expect(run.stdout).toContain("TemplateSyntaxError");
  });
});

describe("AC-006 history get", () => {
  it("returns timeline rows for the last hour", async () => {
    const ha = await serve({ "GET /api/history/period/*": { json: loadFixture("history-minimal.json") } });
    const before = Date.now();
    const run = await runCli(["history", "get", "sun.sun", "--since", "1h"], env(ha));
    expect(run.code).toBe(0);
    const output = z.object({ since: z.string() }).loose().parse(decode(run.stdout));
    expect(output).toEqual({
      entity: "sun.sun",
      since: output.since,
      count: 1,
      history: [{ lastChanged: "2026-11-30T15:30:00+00:00", state: "above_horizon" }],
    });
    const [request] = ha.requests;
    const { start, end } = window(request?.url ?? "", "/api/history/period/", "filter_entity_id=sun\\.sun&");
    expect(request?.url.endsWith("&minimal_response=&no_attributes=")).toBe(true);
    expect(end - start).toBe(3_600_000);
    expect(end).toBeGreaterThanOrEqual(before - 1_000);
    expect(end).toBeLessThanOrEqual(Date.now());
    expect(output.since).toBe(new Date(start).toISOString().replace(".000Z", "Z"));
  });
});

describe("AC-031 logbook list", () => {
  it("returns a definitive 0 results state for an empty window", async () => {
    const ha = await serve({ "GET /api/logbook/*": { json: loadFixture("logbook-empty.json") } });
    const run = await runCli(["logbook", "list", "--entity", "sun.sun", "--since", "1h"], env(ha));
    expect(run.code).toBe(0);
    const output = z.object({ since: z.string() }).loose().parse(decode(run.stdout));
    expect(output).toEqual({
      entity: "sun.sun",
      since: output.since,
      count: 0,
      entries: `0 results: no logbook entries for sun.sun since ${output.since}`,
      help: ["Widen the window with a longer --since"],
    });
    const { start, end } = window(ha.requests[0]?.url ?? "", "/api/logbook/", "entity=sun\\.sun&");
    expect(end - start).toBe(3_600_000);
  });
});

describe("diagnostics argument validation", () => {
  it.each([
    [["logs", "list", "--level", "verbose"], "--level must be one of"],
    [["history", "get", "sun.sun"], "--since must be a duration"],
    [["history", "get", "sun.sun", "--since", "366d"], "--since must be a duration"],
    [["history", "get", "Sun Sun", "--since", "1h"], "must be an entity ID"],
    [["logbook", "list", "--entity", "sun", "--since", "1h"], "--entity must be an entity ID"],
  ])("rejects %j before contacting Home Assistant", async (args, message) => {
    const ha = await serve({});
    const run = await runCli(args, env(ha));
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("code: INVALID_ARGUMENT");
    expect(run.stdout).toContain(message);
    expect(ha.requests).toEqual([]);
  });
});
