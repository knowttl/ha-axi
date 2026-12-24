import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, loadFixture, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { SECRETS_HINT } from "../src/core/credentials/redact.ts";
import { isolatedEnv, runCli } from "./support/run.ts";

const CANARY = "canary-diagnostics-token-5d1";
const frame = z.record(z.string(), z.unknown());
const SYSTEM_LOG = z.object({ result: z.array(frame) }).parse(loadFixture("system-log-list.json")).result;
const [WARNING = {}] = SYSTEM_LOG;
const REPAIRS = frame.parse(loadFixture("repairs-list.json"));
const CONFIG_ENTRIES = z.object({ config_entries: frame }).parse(loadFixture("P-004-repairs-entries-response.json")).config_entries;
const TEMPLATE = readFileSync(join(import.meta.dirname, "fixtures", "template-response.txt"), "utf8");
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

function expectWindow(url: URL, path: string, before: number, after: number, duration: number): string {
  const end = Date.parse(url.searchParams.get("end_time") ?? "");
  expect(end).toBeGreaterThanOrEqual(before);
  expect(end).toBeLessThanOrEqual(after);
  expect(url.searchParams.get("end_time")).toBe(new Date(end).toISOString());
  const start = new Date(end - duration).toISOString();
  expect(url.pathname).toBe(`${path}${start}`);
  return start;
}

describe("AC-003 logs list", () => {
  it("treats mixed-case --level WaRnInG as a minimum severity", async () => {
    const info = { ...WARNING, level: "INFO", message: ["Routine startup note"], source: ["components/example/__init__.py", 7] };
    const error = { ...WARNING, level: "ERROR", message: ["Update failed"] };
    const ha = await serve({}, { "system_log/list": result([WARNING, info, error]) });
    const run = await runCli(["logs", "list", "--level", "WaRnInG"], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({
      count: 2,
      entries: [{
        level: "WARNING",
        source: "components/example/sensor.py:42",
        occurrences: 2,
        lastOccurred: "2026-11-30T21:20:00.123Z",
        message: "Example warning message from integration",
      }, {
        level: "ERROR",
        source: "components/example/sensor.py:42",
        occurrences: 2,
        lastOccurred: "2026-11-30T21:20:00.123Z",
        message: "Update failed",
      }],
      total: 3,
    });
    expect(ha.messages.slice(1)).toEqual([{ id: 1, type: "system_log/list" }]);
  });

  it("states the empty result when no entry reaches --level error", async () => {
    const ha = await serve({}, { "system_log/list": reply(frame.parse(loadFixture("system-log-list.json"))) });
    const run = await runCli(["logs", "list", "--level", "error"], env(ha));
    expect(decode(run.stdout)).toEqual({ count: 0, entries: "0 results: no log entries at level error or above", total: 1 });
  });

  it("masks a password in a retained log message even without a logger name", async () => {
    const entry = {
      level: "WARNING",
      message: ["Earlier message", '{"password":"synthetic-secret"}'],
      source: ["components/example/sensor.py", 42],
      timestamp: 1_000,
      count: 2,
    };
    const ha = await serve({}, { "system_log/list": result([entry]) });
    const run = await runCli(["logs", "list"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toMatchObject({ entries: [{ message: '{"password":"[REDACTED]"}' }] });
  });

  it("rejects a log entry with no retained message before filtering", async () => {
    const ha = await serve({}, { "system_log/list": result([{ ...WARNING, message: [] }]) });
    const run = await runCli(["logs", "list", "--level", "error"], env(ha));
    expect(run.code).toBe(6);
    expect(decode(run.stdout)).toMatchObject({ error: { code: "INVALID_RESPONSE" } });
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

  it("counts only non-ignored repairs as active and only loaded entries as loaded", async () => {
    const issue = { domain: "example", issue_id: "deprecated_yaml", severity: "warning", is_fixable: false, ignored: false };
    const entry = z.object({ result: z.array(frame) }).parse(CONFIG_ENTRIES).result[0] ?? {};
    const ha = await serve({}, {
      "repairs/list_issues": result({ issues: [issue, { ...issue, issue_id: "old_option", ignored: true }] }),
      "config_entries/get": result([entry, { ...entry, entry_id: "01EXAMPLECONFIGENTRY000002", domain: "example", title: "Example", state: "setup_retry" }]),
    });
    const repairs = await runCli(["repairs", "list"], env(ha));
    expect(decode(repairs.stdout)).toMatchObject({ count: 2, active: 1 });
    const integrations = await runCli(["integrations", "list"], env(ha));
    expect(decode(integrations.stdout)).toMatchObject({ count: 2, loaded: 1 });
  });

  it("maps a repairs result with an unexpected shape to INVALID_RESPONSE", async () => {
    const ha = await serve({}, { "repairs/list_issues": result({ issues: [{ domain: "example" }] }) });
    const run = await runCli(["repairs", "list"], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("code: INVALID_RESPONSE");
  });

  it("maps the administrator-only system log refusal for a non-admin token to FORBIDDEN", async () => {
    const ha = await serve({}, {
      "system_log/list": { frames: (id) => [{ id, type: "result", success: false, error: { code: "unauthorized", message: "Unauthorized" } }] },
    });
    const run = await runCli(["logs", "list"], env(ha));
    expect(run.code).toBe(3);
    expect(run.stdout).toContain("code: FORBIDDEN");
    expect(run.stdout).toContain("administrator account");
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
    const message = 'Error rendering template: TemplateSyntaxError near {"password":"synthetic-secret"}';
    const ha = await serve({ "POST /api/template": { status: 400, json: { message } } });
    const run = await runCli(["template", "render", "{{ }"], env(ha));
    expect(run.code).toBe(2);
    expect(decode(run.stdout)).toEqual({
      error: {
        code: "INVALID_ARGUMENT",
        message: 'Home Assistant could not render the template: Error rendering template: TemplateSyntaxError near {"password":"[REDACTED]"}',
      },
      secrets: { hidden: true, help: SECRETS_HINT },
    });
  });

  it("redacts the response text when a template 400 has no string message", async () => {
    const ha = await serve({ "POST /api/template": { status: 400, text: 'Proxy response {"password":"synthetic-secret"}' } });
    const run = await runCli(["template", "render", "{{ }"], env(ha));
    expect(run.code).toBe(2);
    expect(decode(run.stdout)).toEqual({
      error: {
        code: "INVALID_ARGUMENT",
        message: 'Home Assistant could not render the template: Proxy response {"password":"[REDACTED]"}',
      },
      secrets: { hidden: true, help: SECRETS_HINT },
    });
  });

  it("keeps a template HTTP 400 diagnostic short when the response exceeds 16 MiB", async () => {
    const message = "x".repeat(16 * 1024 * 1024);
    const ha = await serve({ "POST /api/template": { status: 400, json: { message } } });
    const run = await runCli(["template", "render", "{{ } }"], env(ha));
    expect(run.code).toBe(2);
    expect(decode(run.stdout)).toEqual({
      error: { code: "INVALID_ARGUMENT", message: "Home Assistant could not render the template: the response exceeded the size bound" },
    });
  });

  it("gives token and administrator guidance when Home Assistant returns HTTP 401", async () => {
    const ha = await serve({ "POST /api/template": { status: 401, text: "401: Unauthorized" } });
    const run = await runCli(["template", "render", "{{ 5 }}"], env(ha));
    expect(run.code).toBe(3);
    expect(decode(run.stdout)).toEqual({
      error: { code: "AUTH_FAILED", message: "Home Assistant refused authentication for POST /api/template (HTTP 401)" },
      help: ["Check that the profile's SecretRef points to a valid long-lived access token from a Home Assistant administrator account"],
    });
  });

  it("treats a dash-prefixed template after -- as literal text", async () => {
    const ha = await serve({ "POST /api/template": { text: "-5" } });
    const run = await runCli(["template", "render", "--", "-5"], env(ha));
    expect(run.code).toBe(0);
    expect(decode(run.stdout)).toEqual({ result: "-5" });
    const requestBody: unknown = JSON.parse(ha.requests[0]?.body.toString("utf8") ?? "");
    expect(requestBody).toEqual({ template: "-5" });
  });

  it("rejects an HTML response even when the request succeeds", async () => {
    const ha = await serve({ "POST /api/template": { contentType: "text/html", text: "<html>Sign in</html>" } });
    const run = await runCli(["template", "render", "{{ 5 }}"], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("code: INVALID_RESPONSE");
    expect(run.stdout).toContain("POST /api/template did not return text/plain");
  });
});

describe("AC-006 history get", () => {
  it("returns timeline rows for the last hour", async () => {
    const ha = await serve({ "GET /api/history/period/*": { json: loadFixture("history-minimal.json") } });
    const before = Date.now();
    const run = await runCli(["history", "get", "sun.sun", "--since", "1h"], env(ha));
    const after = Date.now();
    expect(run.code).toBe(0);
    const url = new URL(ha.requests[0]?.url ?? "", ha.origin);
    const start = expectWindow(url, "/api/history/period/", before, after, 3_600_000);
    expect([...url.searchParams.keys()].sort()).toEqual(["end_time", "filter_entity_id", "minimal_response", "no_attributes"]);
    expect(url.searchParams.get("filter_entity_id")).toBe("sun.sun");
    expect(decode(run.stdout)).toEqual({
      entity: "sun.sun",
      since: start,
      count: 1,
      history: [{ time: "2026-11-30T15:30:00+00:00", state: "above_horizon" }],
    });
  });
});

describe("history get entity IDs", () => {
  it("accepts Unicode decimal digits that Home Assistant allows in entity IDs", async () => {
    const ha = await serve({ "GET /api/history/period/*": { json: [] } });
    const run = await runCli(["history", "get", "sensor.meter_\u0662", "--since", "1h"], env(ha));
    expect(run.code).toBe(0);
    expect(new URL(ha.requests[0]?.url ?? "", ha.origin).searchParams.get("filter_entity_id")).toBe("sensor.meter_\u0662");
    expect(decode(run.stdout)).toMatchObject({ entity: "sensor.meter_\u0662", count: 0 });
  });
});

describe("AC-031 logbook list", () => {
  it("returns a definitive 0 results state for an empty window", async () => {
    const ha = await serve({ "GET /api/logbook/*": { json: loadFixture("logbook-empty.json") } });
    const before = Date.now();
    const run = await runCli(["logbook", "list", "--entity", "sun.sun", "--since", "1h"], env(ha));
    const after = Date.now();
    expect(run.code).toBe(0);
    const url = new URL(ha.requests[0]?.url ?? "", ha.origin);
    const start = expectWindow(url, "/api/logbook/", before, after, 3_600_000);
    expect(url.searchParams.get("entity")).toBe("sun.sun");
    expect(decode(run.stdout)).toEqual({
      entity: "sun.sun",
      since: start,
      count: 0,
      entries: `0 results: no logbook entries for sun.sun since ${start}`,
      help: ["Widen the window with a longer --since"],
    });
  });

  it("lists state and message entries for every entity over a seven-digit seconds window", async () => {
    const entries = [
      { when: "2026-11-30T15:30:00.000000+00:00", state: "above_horizon", entity_id: "sun.sun", name: "Sun" },
      { when: "2026-11-30T15:31:00.000000+00:00", name: "Home Assistant", message: "started", domain: "homeassistant" },
    ];
    const ha = await serve({ "GET /api/logbook/*": { json: entries } });
    const before = Date.now();
    const run = await runCli(["logbook", "list", "--since", "1000000s"], env(ha));
    const after = Date.now();
    expect(run.code).toBe(0);
    const url = new URL(ha.requests[0]?.url ?? "", ha.origin);
    const start = expectWindow(url, "/api/logbook/", before, after, 1_000_000_000);
    expect(url.searchParams.has("entity")).toBe(false);
    expect(decode(run.stdout)).toEqual({
      since: start,
      count: 2,
      entries: [
        { when: "2026-11-30T15:30:00.000000+00:00", name: "Sun", entityId: "sun.sun", event: "above_horizon" },
        { when: "2026-11-30T15:31:00.000000+00:00", name: "Home Assistant", entityId: null, event: "started" },
      ],
    });
  });
});

describe("diagnostics argument validation", () => {
  it.each([
    [["logs", "list", "--level", "verbose"], "--level must be one of"],
    [["template", "render", "--unknown", "--", "-5"], "Unknown flag --unknown"],
    [["history", "get", "sun.sun"], "--since must be a duration"],
    [["history", "get", "sun.sun", "--since", "366d"], "--since must be a duration"],
    [["history", "get", "Sun Sun", "--since", "1h"], "must be an entity ID"],
    [["history", "get", "sun._sun", "--since", "1h"], "must be an entity ID"],
    [["logbook", "list", "--entity", "sun", "--since", "1h"], "--entity must be an entity ID"],
    [["logbook", "list", "--entity", "sun.sun__rise", "--since", "1h"], "--entity must be an entity ID"],
  ])("rejects %j before contacting Home Assistant", async (args, message) => {
    const ha = await serve({});
    const run = await runCli(args, env(ha));
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("code: INVALID_ARGUMENT");
    expect(run.stdout).toContain(message);
    expect(ha.requests).toEqual([]);
  });
});
