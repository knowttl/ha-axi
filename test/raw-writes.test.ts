import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { constants, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

function liveProcesses(count: number): ChildProcess[] {
  return Array.from({ length: count }, () => spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] }));
}

function holdLock(lock: string, holder: ChildProcess): void {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  writeFileSync(`${lock}.holder`, String(holder.pid));
  renameSync(`${lock}.holder`, lock);
}

let probeCount = 0;

function armLockProbe(lock: string) {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const keep = `${lock}.keep${String((probeCount += 1))}`;
  execFileSync("mkfifo", [`${lock}.next`]);
  linkSync(`${lock}.next`, keep);
  renameSync(`${lock}.next`, lock);
  const opened = open(lock, "w");
  let closed = false;
  return {
    reached: async (run: Promise<unknown>) => await Promise.race([opened.then(() => "blocked" as const), run.then(() => "finished" as const)]),
    holdWith: async (holder: ChildProcess): Promise<void> => {
      holdLock(lock, holder);
      const writer = await opened;
      await writer.writeFile(String(holder.pid));
      closed = true;
      await writer.close();
    },
    release: async (): Promise<void> => {
      if (!closed) {
        closed = true;
        const reader = await open(keep, constants.O_RDONLY | constants.O_NONBLOCK);
        await (await opened).close();
        await reader.close();
      }
      rmSync(keep, { force: true });
    },
  };
}

async function settled(finished: Promise<unknown>, clock: ReturnType<typeof virtualClock>, stepMs: number): Promise<boolean> {
  for (let step = 0; step < 200; step += 1) {
    const done = await Promise.race([finished.then(() => true), clock.advance(stepMs, finished).then(() => false, () => true)]);
    if (done) return true;
  }
  return false;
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
    const target = `/api/events/journal.${CANARY}`;
    const run = await runCli(["api", "POST", target], env(ha));
    expect(run.code, run.stdout).toBe(0);
    const log = readFileSync(writeLog(home), "utf8");
    expect(log).not.toContain("canary");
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

  it("records a dispatched raw outcome while another process holds the journal lock", async () => {
    const held = gate();
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED, until: held.closed } });
    const clock = virtualClock(home, 1_800_000_000_000);
    const run = runCli(["api", "POST", EVENT], env(ha, clock.env));
    const [holder] = liveProcesses(1);
    const lock = `${writeLog(home)}.lock`;
    try {
      await ha.requested((request) => request.method === "POST" && request.url === EVENT);
      if (holder === undefined) throw new Error("no holder");
      holdLock(lock, holder);
      held.open();
      expect(await settled(run, clock, 10_000)).toBe(true);
      const result = await run;
      expect(result.code, result.stdout).toBe(0);
      expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
      expect(readFileSync(lock, "utf8")).toBe(String(holder.pid));
    } finally {
      holder?.kill("SIGKILL");
      rmSync(lock, { force: true });
      await run;
    }
  });

  it("appends every outcome whole when raw and dedicated writes finish while another process holds the lock", async () => {
    const held = gate();
    const ha = await serve({
      "POST /api/events/*": { json: EVENT_FIRED, until: held.closed },
      "GET /api/states/sensor.p0": { json: { ...ON, entity_id: "sensor.p0" } },
      "GET /api/states/sensor.p1": { json: { ...ON, entity_id: "sensor.p1" } },
      "POST /api/states/sensor.p0": { json: { ...ON, entity_id: "sensor.p0" }, until: held.closed },
      "POST /api/states/sensor.p1": { json: { ...ON, entity_id: "sensor.p1" }, until: held.closed },
    });
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["states.set"] });
    const base = isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile });
    const dedicated = ["sensor.p0", "sensor.p1"];
    const confirms = await Promise.all(dedicated.map(async (entity) => {
      const preview = await runCli(["states", "set", entity, "on"], base);
      return z.object({ confirm: z.string() }).parse(decode(preview.stdout)).confirm;
    }));
    const clock = virtualClock(home);
    const running = { ...base, ...clock.env };
    const runs = [
      ...[0, 1].map((index) => runCli(["api", "POST", `/api/events/ha_axi_probe_${String(index)}`], running)),
      ...dedicated.map((entity, index) => runCli(["states", "set", entity, "on", "--execute", "--confirm", confirms[index] ?? "", "--request-id", `dedicated-${String(index)}`], running)),
    ];
    const all = Promise.all(runs);
    const [holder] = liveProcesses(1);
    const lock = `${writeLog(home)}.lock`;
    try {
      await Promise.all([
        ...[0, 1].map((index) => ha.requested((request) => request.method === "POST" && request.url === `/api/events/ha_axi_probe_${String(index)}`)),
        ...dedicated.map((entity) => ha.requested((request) => request.method === "POST" && request.url === `/api/states/${entity}`)),
      ]);
      if (holder === undefined) throw new Error("no holder");
      holdLock(lock, holder);
      held.open();
      expect(await settled(all, clock, 10_000)).toBe(true);
      expect((await all).map((run) => run.code)).toEqual([0, 0, 0, 0]);
    } finally {
      holder?.kill("SIGKILL");
      rmSync(lock, { force: true });
      await all;
    }
    const entries = readFileSync(writeLog(home), "utf8").split("\n").map((entry) => line.parse(JSON.parse(entry)));
    expect(entries.map((entry) => entry.kind).sort()).toEqual([...Array.from({ length: 4 }, () => "intent"), ...Array.from({ length: 4 }, () => "outcome")]);
    expect(entries.filter((entry) => entry.kind === "outcome").map((entry) => String(entry["outcome"]).startsWith("executed_"))).toEqual([true, true, true, true]);
  });

  it("refuses at the fixed acquisition deadline under successive live holders and sends nothing", async () => {
    const ha = await serve({ [`POST ${EVENT}`]: { json: EVENT_FIRED } });
    const clock = virtualClock(home, 1_800_000_000_000);
    const lock = `${writeLog(home)}.lock`;
    const holders = liveProcesses(3);
    const probes = [armLockProbe(lock)];
    const run = runCli(["api", "POST", EVENT], env(ha, clock.env));
    try {
      let done = false;
      for (let turn = 0; turn < 8; turn += 1) {
        const probe = probes[turn];
        if (probe === undefined) break;
        if ((await probe.reached(run)) === "finished") {
          done = true;
          break;
        }
        const holder = holders[turn % holders.length];
        if (holder !== undefined) await probe.holdWith(holder);
        await clock.advance(6_000, run).catch(() => undefined);
        probes.push(armLockProbe(lock));
      }
      expect(done).toBe(true);
    } finally {
      for (const probe of probes) await probe.release();
      for (const holder of holders) holder.kill("SIGKILL");
      rmSync(lock, { force: true });
    }
    const result = await run;
    expect(result.code).toBe(4);
    expect(result.stdout).toContain("code: WRITE_DISABLED");
    expect(result.stdout).toContain("nothing was sent");
    expect(ha.requests).toEqual([]);
    expect(existsSync(writeLog(home))).toBe(false);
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
});

describe("AC-2 passthrough policy is unchanged", () => {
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
    const refused = await runCli(["api", "POST", EVENT], env(ha, { HA_AXI_READ_ONLY: "true" }));
    expect(refused.code).toBe(4);
    expect(refused.stdout).toContain("code: WRITE_DISABLED");
    expect(ha.requests).toEqual([]);
    expect(existsSync(writeLog(home))).toBe(false);
    writeProfile(home, ha.origin, { allowWrites: false, operations: [] });
    const run = await runCli(["api", "POST", EVENT], isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile }));
    expect(run.code, run.stdout).toBe(0);
    expect(ha.requests).toHaveLength(1);
    expect(journal().map((entry) => entry.kind)).toEqual(["intent", "outcome"]);
  });
});
