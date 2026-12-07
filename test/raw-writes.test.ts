import { execFileSync, spawn } from "node:child_process";
import { constants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, gate, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";
import { virtualClock } from "./support/virtual-clock.ts";

const CANARY = 'canary"rawlog/tok+3';
const EVENT = "/api/events/ha_axi_probe";
const EVENT_FIRED = { message: "Event ha_axi_probe fired." };
const ON = { entity_id: "sensor.probe", state: "on", attributes: {}, last_changed: "2026-11-30T20:00:00+00:00" };
const HASH = /^[0-9a-f]{64}$/;
const line = z.looseObject({ kind: z.enum(["intent", "outcome"]), entryId: z.string() });
const status = z.looseObject({ entryId: z.string(), state: z.string(), target: z.string(), origin: z.string() });
const failure = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
let home = "";
let fake: FakeHa | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-rawlog-"));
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

function journal(): z.infer<typeof line>[] {
  const path = writeLog(home);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((entry) => entry !== "").map((entry) => line.parse(JSON.parse(entry)));
}

function armLockProbe(lock: string) {
  execFileSync("mkfifo", [`${lock}.next`]);
  renameSync(`${lock}.next`, lock);
  const opened = open(lock, "w");
  let closed = false;
  return {
    reached: async (run: Promise<unknown>) => await Promise.race([opened.then(() => "blocked" as const), run.then(() => "finished" as const)]),
    holdWith: async (holder: string): Promise<void> => {
      writeFileSync(`${lock}.holder`, holder);
      renameSync(`${lock}.holder`, lock);
      const writer = await opened;
      await writer.writeFile(holder);
      closed = true;
      await writer.close();
    },
    release: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      const reader = await open(lock, constants.O_RDONLY | constants.O_NONBLOCK);
      await (await opened).close();
      await reader.close();
    },
  };
}

const callService: WsReply = { frames: (id) => [{ id, type: "result", success: true, result: { context: { id: "ctx" } } }] };

describe("AC-1 raw writes are journaled", () => {
  it("appends an intent and an outcome for a raw api write that writes status can show", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED } });
    const run = await runCli(["api", "POST", EVENT, "--stdin", "--request-id", "raw-1"], env(ha), '{"probe":true}');
    expect(run.code, run.stdout).toBe(0);
    const [intent, outcome, ...rest] = journal();
    expect(rest).toEqual([]);
    expect(intent).toMatchObject({ kind: "intent", requestId: "raw-1", target: `POST ${EVENT}`, origin: ha.origin });
    expect(intent?.["requestHash"]).toMatch(HASH);
    expect(intent?.["timestamp"]).toEqual(expect.any(String));
    expect(intent).not.toHaveProperty("grantId");
    expect(outcome).toMatchObject({ kind: "outcome", entryId: intent?.entryId, outcome: "executed_unverified" });
    const shown = await runCli(["writes", "status", intent?.entryId ?? ""], isolatedEnv(home));
    expect(shown.code, shown.stdout).toBe(0);
    expect(status.parse(decode(shown.stdout))).toMatchObject({ state: "executed_unverified", target: `POST ${EVENT}`, origin: ha.origin, requestId: "raw-1" });
    const pending = await runCli(["writes", "pending"], isolatedEnv(home));
    expect(decode(pending.stdout)).toMatchObject({ count: 0 });
  });

  it("journals the intent before the request reaches Home Assistant", async () => {
    const held = gate();
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED, until: held.closed } });
    const child = spawn(process.execPath, ["src/cli.ts", "api", "POST", EVENT], { env: env(ha), stdio: "ignore" });
    try {
      await ha.requested((request) => request.method === "POST" && request.url === EVENT);
      expect(journal().map((entry) => entry.kind)).toEqual(["intent"]);
    } finally {
      held.open();
      child.kill("SIGKILL");
    }
  });

  it("journals a raw api write that Home Assistant rejects as failed and still returns the vendor reply", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { status: 500, text: "boom" } });
    const run = await runCli(["api", "POST", EVENT], env(ha));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("status: 500");
    expect(journal().map((entry) => entry["outcome"] ?? entry.kind)).toEqual(["intent", "failed"]);
  });

  it("journals a raw ws write and shows it through writes status", async () => {
    let kindsAtDispatch: string[] = [];
    const ha = await serve({}, {
      call_service: {
        frames: (id) => {
          kindsAtDispatch = journal().map((entry) => entry.kind);
          return [{ id, type: "result", success: true, result: { context: { id: "ctx" } } }];
        },
      },
    });
    const payload = '{"domain":"light","service":"turn_on"}';
    const run = await runCli(["ws", "call_service", "--stdin"], env(ha), payload);
    expect(run.code, run.stdout).toBe(0);
    expect(kindsAtDispatch).toEqual(["intent"]);
    const [intent, outcome] = journal();
    expect(intent).toMatchObject({ kind: "intent", target: "WebSocket command call_service", origin: ha.origin });
    expect(intent?.["requestHash"]).toMatch(HASH);
    expect(outcome).toMatchObject({ kind: "outcome", entryId: intent?.entryId, outcome: "executed_unverified" });
    const shown = await runCli(["writes", "status", intent?.entryId ?? ""], isolatedEnv(home));
    expect(status.parse(decode(shown.stdout))).toMatchObject({ state: "executed_unverified", target: "WebSocket command call_service" });
  });

  it("journals a raw ws write that Home Assistant rejects as failed", async () => {
    const ha = await serve({}, { call_service: { frames: (id) => [{ id, type: "result", success: false, error: { code: "not_found", message: "no such service" } }] } });
    const run = await runCli(["ws", "call_service"], env(ha));
    expect(run.code).toBe(0);
    expect(journal().map((entry) => entry["outcome"] ?? entry.kind)).toEqual(["intent", "failed"]);
  });

  it("keeps secrets out of the journaled target", async () => {
    const path = "/api/events/journal.canary%22rawlog%2Ftok%2B3";
    const ha = await serve({ [`POST ${path}`]: { json: EVENT_FIRED } });
    const run = await runCli(["api", "POST", `/api/events/journal.${CANARY}`], env(ha));
    expect(run.code, run.stdout).toBe(0);
    expect(readFileSync(writeLog(home), "utf8")).not.toContain("canary");
  });

  it("marks a raw write whose connection resets after dispatch as unknown_outcome", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { reset: true } });
    const run = await runCli(["api", "POST", EVENT], env(ha));
    expect(run.code).toBe(6);
    expect(run.stdout).toContain("The write outcome is unknown");
    expect(journal().map((entry) => entry["outcome"] ?? entry.kind)).toEqual(["intent", "unknown_outcome"]);
    const pending = await runCli(["writes", "pending"], isolatedEnv(home));
    expect(decode(pending.stdout)).toMatchObject({ count: 1 });
  });
});

describe("AC-1 failure cases", () => {
  it("leaves an orphaned intent that writes status reports as pending after a crash", async () => {
    const held = gate();
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED, until: held.closed } });
    const child = spawn(process.execPath, ["src/cli.ts", "api", "POST", EVENT], { env: env(ha), stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.once("exit", () => { resolve(); }));
    try {
      await ha.requested((request) => request.method === "POST" && request.url === EVENT);
    } finally {
      child.kill("SIGKILL");
      await exited;
      held.open();
    }
    const [intent] = journal();
    expect(journal().map((entry) => entry.kind)).toEqual(["intent"]);
    const shown = await runCli(["writes", "status", intent?.entryId ?? ""], isolatedEnv(home));
    expect(status.parse(decode(shown.stdout)).state).toBe("pending");
    const pending = await runCli(["writes", "pending"], isolatedEnv(home));
    expect(decode(pending.stdout)).toMatchObject({ count: 1, pending: [{ entryId: intent?.entryId, state: "pending" }] });
  });

  it("does not dispatch or journal again when a raw write repeats a request ID", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED } });
    const args = ["api", "POST", EVENT, "--request-id", "raw-replay"];
    expect((await runCli(args, env(ha))).code).toBe(0);
    const again = await runCli(args, env(ha));
    expect(again.code, again.stdout).toBe(0);
    expect(decode(again.stdout)).toMatchObject({ outcome: "executed_unverified", replayed: true });
    expect(ha.requests).toHaveLength(1);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });

  it("refuses a request ID already bound to a different raw write", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED }, "POST /api/events/other": { json: EVENT_FIRED } });
    expect((await runCli(["api", "POST", EVENT, "--request-id", "raw-bound"], env(ha))).code).toBe(0);
    const other = await runCli(["api", "POST", "/api/events/other", "--request-id", "raw-bound"], env(ha));
    expect(other.code).toBe(2);
    expect(failure.parse(decode(other.stdout)).error.code).toBe("INVALID_ARGUMENT");
    expect(ha.requests).toHaveLength(1);
  });

  it("refuses to resend a raw ws write whose recorded outcome is unknown", async () => {
    const ha = await serve({}, { call_service: { drop: true } });
    const args = ["ws", "call_service", "--request-id", "raw-ws-1"];
    expect((await runCli(args, env(ha))).code).toBe(6);
    const again = await runCli(args, env(ha));
    expect(again.code).toBe(7);
    expect(failure.parse(decode(again.stdout)).error.code).toBe("UNKNOWN_OUTCOME");
    expect(ha.messages.filter((message) => z.looseObject({ type: z.string() }).parse(message).type === "call_service")).toHaveLength(1);
  });

  it("appends whole entries when raw and dedicated writes run concurrently", async () => {
    const ha = await serve({
      [`POST ${EVENT}`]: { json: EVENT_FIRED },
      "GET /api/states/sensor.probe": { json: ON },
      "POST /api/states/sensor.probe": { json: ON },
    });
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["states.set"] });
    const base = isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile });
    const preview = await runCli(["states", "set", "sensor.probe", "on"], base);
    const confirm = z.object({ confirm: z.string() }).parse(decode(preview.stdout)).confirm;
    const runs = await Promise.all([
      ...Array.from({ length: 5 }, () => runCli(["api", "POST", EVENT], base)),
      ...Array.from({ length: 5 }, (_unused, index) => runCli(["states", "set", "sensor.probe", "on", "--execute", "--confirm", confirm, "--request-id", `dedicated-${String(index)}`], base)),
    ]);
    expect(runs.map((run) => run.code)).toEqual(Array.from({ length: 10 }, () => 0));
    const raw = readFileSync(writeLog(home), "utf8").split("\n").filter((entry) => entry !== "");
    expect(raw.map((entry) => line.parse(JSON.parse(entry)).kind).sort()).toEqual([...Array.from({ length: 10 }, () => "intent"), ...Array.from({ length: 10 }, () => "outcome")]);
    const intents = raw.map((entry) => line.parse(JSON.parse(entry))).filter((entry) => entry.kind === "intent");
    expect(intents.filter((entry) => entry["target"] === `POST ${EVENT}`)).toHaveLength(5);
  });

  it("appends the outcome under the journal lock", async () => {
    const held = gate();
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED, until: held.closed } });
    const run = runCli(["api", "POST", EVENT], env(ha));
    await ha.requested((request) => request.method === "POST" && request.url === EVENT);
    const lock = `${writeLog(home)}.lock`;
    const probe = armLockProbe(lock);
    try {
      held.open();
      expect(await probe.reached(run)).toBe("blocked");
      expect(journal().map((entry) => entry.kind)).toEqual(["intent"]);
      await probe.holdWith(String(process.pid));
    } finally {
      await probe.release();
    }
    rmSync(lock);
    expect((await run).code).toBe(0);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });

  it("keeps waiting for the journal lock beyond the acquisition limit before journaling the outcome", async () => {
    const held = gate();
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED, until: held.closed } });
    const clock = virtualClock(home, 1_800_000_000_000);
    const run = runCli(["api", "POST", EVENT], env(ha, clock.env));
    await ha.requested((request) => request.method === "POST" && request.url === EVENT);
    const lock = `${writeLog(home)}.lock`;
    const first = armLockProbe(lock);
    try {
      held.open();
      expect(await first.reached(run)).toBe("blocked");
      await first.holdWith(String(process.pid));
    } finally {
      await first.release();
    }
    await clock.advance(40_000, run);
    const second = armLockProbe(lock);
    try {
      expect(await second.reached(run)).toBe("blocked");
      await second.holdWith(String(process.pid));
    } finally {
      await second.release();
    }
    rmSync(lock);
    expect((await run).code).toBe(0);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });

  it("keeps waiting for the journal lock while successive holders take it in turn", async () => {
    const held = gate();
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED, until: held.closed } });
    const clock = virtualClock(home, 1_800_000_000_000);
    const run = runCli(["api", "POST", EVENT], env(ha, clock.env));
    await ha.requested((request) => request.method === "POST" && request.url === EVENT);
    const lock = `${writeLog(home)}.lock`;
    const holders = [process.pid, process.ppid, process.pid];
    for (const [index, holder] of holders.entries()) {
      const probe = armLockProbe(lock);
      try {
        if (index === 0) held.open();
        expect(await probe.reached(run)).toBe("blocked");
        await probe.holdWith(String(holder));
      } finally {
        await probe.release();
      }
      if (index < holders.length - 1) await clock.advance(60_000, run);
    }
    rmSync(lock);
    expect((await run).code).toBe(0);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });

  it.each([
    ["a GET outside the read allowlist", ["api", "GET", "/api/error_log"], "GET /api/error_log", undefined],
    ["an allowlisted GET with a body", ["api", "GET", "/api/states", "--stdin"], "GET /api/states", "{}"],
  ])("journals %s as a raw write", async (_case, args, target, input) => {
    const ha = await serve({ "GET /api/error_log": { text: "log" }, "GET /api/states": { json: [] } });
    const run = await runCli(args, env(ha), input);
    expect(run.code, run.stdout).toBe(0);
    expect(journal().map((entry) => entry["target"] ?? entry.kind)).toEqual([target, "outcome"]);
  });

  it("keeps a writes.log without raw entries readable", async () => {
    const path = writeLog(home);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const entry = {
      kind: "intent", entryId: "legacy-1", grantId: "states.set", target: "sensor.probe", origin: "https://ha.example.com:8123",
      requestHash: "a".repeat(64), digest: `1.${"b".repeat(64)}`, timestamp: "2026-11-30T20:00:00.000Z",
    };
    writeFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    const shown = await runCli(["writes", "status", "legacy-1"], isolatedEnv(home));
    expect(shown.code, shown.stdout).toBe(0);
    expect(decode(shown.stdout)).toMatchObject({ entryId: "legacy-1", state: "pending", grantId: "states.set" });
  });
});

describe("AC-2 passthrough policy is unchanged", () => {
  it.each([
    ["true", ["api", "POST", EVENT]],
    ["1", ["api", "DELETE", "/api/config/automation/config/ha_axi_probe"]],
    ["true", ["ws", "call_service"]],
  ])("refuses a raw write under HA_AXI_READ_ONLY=%s before any request and any log entry", async (readOnly, args) => {
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED } });
    const run = await runCli(args, env(ha, { HA_AXI_READ_ONLY: readOnly }));
    expect(run.code).toBe(4);
    expect(run.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
    expect(existsSync(writeLog(home))).toBe(false);
  });

  it("writes nothing to writes.log for raw reads", async () => {
    const ha = await serve({ "GET /api/calendars": { json: [] }, "POST /api/template": { text: "ok" } }, { get_config: callService });
    expect((await runCli(["api", "GET", "/api/calendars"], env(ha))).code).toBe(0);
    expect((await runCli(["api", "POST", "/api/template"], env(ha))).code).toBe(0);
    expect((await runCli(["ws", "get_config"], env(ha))).code).toBe(0);
    expect(existsSync(writeLog(home))).toBe(false);
    expect((await runCli(["api", "POST", EVENT], env(ha))).code).toBe(0);
    expect((await runCli(["api", "GET", "/api/calendars"], env(ha))).code).toBe(0);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });

  it("sends and journals a raw write with no grant, preview or confirmation when the profile grants nothing", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED } });
    writeProfile(home, ha.origin, { allowWrites: false, operations: [] });
    const run = await runCli(["api", "POST", EVENT], isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile }));
    expect(run.code, run.stdout).toBe(0);
    expect(ha.requests).toHaveLength(1);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });

  it.each([
    ["api", ["api", "GET", "/api/calendars", "--request-id", "raw-read"]],
    ["ws", ["ws", "get_config", "--request-id", "raw-read"]],
  ])("rejects --request-id on a raw %s read before resolving any profile or credential", async (_transport, args) => {
    const run = await runCli(args, isolatedEnv(home));
    expect(run.code).toBe(2);
    expect(failure.parse(decode(run.stdout)).error.code).toBe("INVALID_ARGUMENT");
  });
});
