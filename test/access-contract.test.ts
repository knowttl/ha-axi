import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Redactor, redactPayload, SECRETS_HINT } from "../src/core/credentials/redact.ts";
import { type FakeHa, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog } from "./support/run.ts";

const CANARY = "contract-own-token-7f3a";
const ENTITY = "sensor.probe";
const NOTICE = { secrets: { hidden: true, help: SECRETS_HINT } };
const encodedForms = [0, 1, 2].flatMap((offset) => {
  const bytes = Buffer.concat([Buffer.alloc(offset, 7), Buffer.from(CANARY), Buffer.from([9])]);
  return [bytes.toString("base64"), bytes.toString("base64url")];
});
const STATE = {
  entity_id: ENTITY,
  state: "on",
  attributes: { friendly_name: "Probe", webhook_id: "VENDOR-HOOK-4821", access_token: "OWN-ACCESS-1", note: [CANARY, ...encodedForms].join(" ") },
  last_changed: "2026-11-30T20:00:00+00:00",
};
const output = z.record(z.string(), z.unknown());
const failure = (stdout: string) => z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).optional() }).parse(decode(stdout));
const journal = (home: string): Record<string, unknown>[] =>
  existsSync(writeLog(home)) ? readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line !== "").map((line) => output.parse(JSON.parse(line))) : [];

let home: string;
let ha: FakeHa | undefined;

function profile(fields: Record<string, unknown>): void {
  const dir = join(home, ".config", "ha-axi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "home", profiles: { home: { origin: ha?.origin, ...fields } } }), { mode: 0o600 });
}

const env = (extra: Record<string, string> = {}) => isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha?.caFile ?? "", ...extra });
const envProfile = (extra: Record<string, string> = {}) => env({ HA_AXI_ORIGIN: ha?.origin ?? "", ...extra });

async function serve(routes: Record<string, Reply> = {}, ws: Record<string, WsReply> = {}): Promise<FakeHa> {
  ha = await startFakeHa({ token: CANARY, ws, routes: { [`GET /api/states/${ENTITY}`]: { json: STATE }, [`POST /api/states/${ENTITY}`]: { json: STATE }, ...routes } });
  return ha;
}

const posts = (): number => ha?.requests.filter((request) => request.method === "POST" && request.url === `/api/states/${ENTITY}`).length ?? 0;

async function setOn(extra: NodeJS.ProcessEnv): Promise<{ readonly code: number | null; readonly stdout: string }> {
  const previewed = await runCli(["states", "set", ENTITY, "on"], extra);
  const confirm = z.object({ confirm: z.string() }).safeParse(decode(previewed.stdout));
  if (!confirm.success) return previewed;
  return await runCli(["states", "set", ENTITY, "on", "--execute", "--confirm", confirm.data.confirm], extra);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-contract-"));
});

afterEach(async () => {
  await ha?.close();
  ha = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("write settings", () => {
  it.each([
    ["no writes setting", undefined, true],
    ["allowWrites false", { allowWrites: false }, false],
    ["an empty grant list", { allowWrites: true, operations: [] }, false],
    ["another grant", { allowWrites: true, operations: ["events.fire"] }, false],
    ["allowWrites true without a list", { allowWrites: true }, true],
    ["the exact grant", { allowWrites: true, operations: ["states.set"] }, true],
  ])("standalone with %s", async (_label, writes, allowed) => {
    await serve();
    profile(writes === undefined ? {} : { writes });
    const run = await setOn(env());
    expect(posts(), run.stdout).toBe(allowed ? 1 : 0);
    if (!allowed) expect(failure(run.stdout).error.code).toBe("WRITE_DISABLED");
  });

  it("lets HA_AXI_READ_ONLY win over every setting", async () => {
    await serve();
    profile({ writes: { allowWrites: true } });
    expect(failure((await setOn(env({ HA_AXI_READ_ONLY: "true" }))).stdout).error.code).toBe("WRITE_DISABLED");
    expect(posts()).toBe(0);
  });

  it.each([
    ["no writes setting", undefined, false],
    ["allowWrites true without a list", { allowWrites: true }, false],
    ["allowWrites false", { allowWrites: false, operations: ["states.set"] }, false],
    ["the exact grant", { allowWrites: true, operations: ["states.set"] }, true],
  ])("hosted with %s keeps today's behaviour", async (_label, writes, allowed) => {
    await serve();
    profile(writes === undefined ? {} : { writes });
    const run = await setOn(env({ HA_AXI_HOSTED: "1" }));
    expect(posts(), run.stdout).toBe(allowed ? 1 : 0);
    if (writes === undefined) expect(failure(run.stdout).error.message).toBe("states.set is refused: profile home does not allow writes; nothing was sent");
  });

  it("allows writes from a standalone environment profile and refuses them hosted", async () => {
    await serve();
    await setOn(envProfile());
    expect(posts()).toBe(1);
    expect(failure((await setOn(envProfile({ HA_AXI_HOSTED: "1" }))).stdout).error.code).toBe("WRITE_DISABLED");
    expect(posts()).toBe(1);
  });
});

describe("showSecrets", () => {
  const cores = encodedForms.map((form) => form.slice(4, -4));
  const get = async (extra: NodeJS.ProcessEnv) => {
    const run = await runCli(["states", "get", ENTITY], extra);
    expect(run.code, run.stdout).toBe(0);
    for (const secret of [CANARY, "OWN-ACCESS-1", ...cores]) expect(run.stdout).not.toContain(secret);
    const result = output.parse(decode(run.stdout));
    return { webhook: z.object({ attributes: z.object({ webhook_id: z.string() }) }).parse(result).attributes.webhook_id, notice: result["secrets"] };
  };
  const hidden = { webhook: "[REDACTED]", notice: NOTICE.secrets };
  const shown = { webhook: "VENDOR-HOOK-4821", notice: undefined };

  it.each([
    ["absent", {}, {}, hidden],
    ["false", { showSecrets: false }, {}, hidden],
    ["true", { showSecrets: true }, {}, shown],
    ["absent in a hosted run", {}, { HA_AXI_HOSTED: "1" }, { webhook: "[REDACTED]", notice: undefined }],
    ["false in a hosted run", { showSecrets: false }, { HA_AXI_HOSTED: "1" }, { webhook: "[REDACTED]", notice: undefined }],
    ["true in a hosted run", { showSecrets: true }, { HA_AXI_HOSTED: "1" }, shown],
  ])("profile setting %s", async (_label, fields, extra, expected) => {
    await serve();
    profile(fields);
    expect(await get(env(extra))).toEqual(expected);
  });

  it("reads HA_AXI_SHOW_SECRETS for the environment profile and refuses other values", async () => {
    await serve();
    expect(await get(envProfile({ HA_AXI_SHOW_SECRETS: "true" }))).toEqual(shown);
    expect(await get(envProfile({ HA_AXI_SHOW_SECRETS: "false" }))).toEqual(hidden);
    expect(failure((await runCli(["states", "get", ENTITY], envProfile({ HA_AXI_SHOW_SECRETS: "yes" }))).stdout).error.code).toBe("CONFIG_INVALID");
  });

  it("adds no notice when the hidden field is not printed", async () => {
    await serve({ "GET /api/states": { json: [STATE] } });
    profile({});
    const run = await runCli(["states", "list"], env());
    expect(run.stdout).not.toContain("webhook");
    expect(output.parse(decode(run.stdout))["secrets"]).toBeUndefined();
  });

  it("hides the caller's secret in a preview with the switch on and adds no notice", async () => {
    await serve();
    profile({ showSecrets: true });
    const file = join(home, "attributes.json");
    writeFileSync(file, JSON.stringify({ webhook_id: "CALLER-HOOK-9931" }));
    const run = await runCli(["states", "set", ENTITY, "on", "--payload-file", file], env());
    expect(run.stdout).not.toContain("CALLER-HOOK-9931");
    expect(run.stdout).not.toContain("VENDOR-HOOK-4821");
    expect(output.parse(decode(run.stdout))["secrets"]).toBeUndefined();
  });

  it("never cuts the hidden marker and keeps it out of the output", async () => {
    const redactor = new Redactor();
    redactor.configure({ showSecrets: undefined, hosted: false });
    const text = JSON.stringify(redactPayload({ password: "VENDOR-PASS-77", tail: "x".repeat(60) }, redactor));
    for (let limit = 1; limit < 60; limit++) {
      const settled = redactor.settle({ body: redactor.cut(text, limit) });
      expect(String(settled.value["body"]), String(limit)).toMatch(/^\{"password":"(?:\[REDACTED\].*)?$|^.{0,13}$/);
    }
    await serve({ "GET /api/states": { json: { password: "VENDOR-PASS-77", tail: "x".repeat(200) } } });
    profile({});
    for (const limit of [20, 30]) {
      const run = await runCli(["api", "GET", "/api/states", "--max-bytes", String(limit)], env());
      expect(String(output.parse(decode(run.stdout))["body"])).toMatch(/^\{"password":"(?:\[REDACTED\].*)?$/);
      expect(run.stdout).not.toMatch(/REDACTED [0-9a-f]/);
    }
  });

  it("keeps the marker out of the journal", async () => {
    const message = 'invalid {"password":"VENDOR-PASS-77"}';
    await serve({}, { "config/label_registry/create": { frames: (id) => [{ id, type: "result", success: false, error: { code: "invalid_format", message } }] } });
    profile({});
    const run = await runCli(["ws", "config/label_registry/create"], env());
    expect(run.stdout).not.toContain("VENDOR-PASS-77");
    const lines = readFileSync(writeLog(home), "utf8");
    expect(lines).toContain('\\"password\\":\\"[REDACTED]\\"');
    expect(lines).not.toMatch(/REDACTED [0-9a-f]/);
  });

  it("uses a random marker per process", () => {
    const first = new Redactor();
    const second = new Redactor();
    for (const redactor of [first, second]) redactor.configure({ showSecrets: undefined, hosted: false });
    const a = z.object({ password: z.string() }).parse(redactPayload({ password: "VENDOR-PASS-77" }, first));
    const b = z.object({ password: z.string() }).parse(redactPayload({ password: "VENDOR-PASS-77" }, second));
    expect(a.password).not.toBe("[REDACTED]");
    expect(a.password).not.toBe(b.password);
    expect(first.settle({ a })).toEqual({ value: { a: { password: "[REDACTED]" } }, hidden: true });
    expect(second.settle({ a }).hidden).toBe(false);
  });

  it("redacts many registered secrets and their encoded forms quickly", () => {
    const redactor = new Redactor();
    for (let index = 0; index < 300; index++) redactor.register(`registered-secret-value-${String(index)}`);
    const text = "registered-secret-value-".repeat(40_000) + Buffer.from("xregistered-secret-value-299").toString("base64url");
    const start = performance.now();
    const result = redactor.text(text);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(result).not.toContain(Buffer.from("registered-secret-value-299").toString("base64url").slice(4, -4));
    redactor.register("registered-late-value");
    expect(redactor.text("before registered-late-value after")).toBe("before [REDACTED] after");
  });
});

describe("refused and unsent writes", () => {
  it.each([
    [403, "FORBIDDEN", { text: "Blocked\nby policy" }, "Blocked by policy"],
    [401, "AUTH_FAILED", { json: { message: "token expired" } }, "token expired"],
  ])("reports HTTP %s to a write as refused with Home Assistant's reason", async (status, code, reply, reason) => {
    await serve({ [`POST /api/states/${ENTITY}`]: { status, ...reply } });
    profile({});
    const run = await setOn(env());
    const error = failure(run.stdout).error;
    expect(error.code).toBe(code);
    expect(error.message).toBe(`Home Assistant refused POST /api/states/${ENTITY} (HTTP ${String(status)}), so nothing changed: ${reason}`);
    expect(journal(home).map((line) => line["outcome"]).filter(Boolean)).toEqual(["failed"]);
  });

  it("journals a raw write that never reached Home Assistant as not sent", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const address = closed.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => closed.close(() => { resolve(); }));
    const run = await runCli(["api", "POST", "/api/events/probe"], isolatedEnv(home, {
      HA_AXI_ORIGIN: `http://127.0.0.1:${String(port)}`, HA_AXI_ALLOW_INSECURE_HTTP: "true", HA_AXI_TOKEN: CANARY,
    }));
    expect(failure(run.stdout).help).toContain("The write was not sent, so nothing changed.");
    expect(journal(home).map((line) => line["outcome"]).filter(Boolean)).toEqual(["not_sent"]);
  });
});
