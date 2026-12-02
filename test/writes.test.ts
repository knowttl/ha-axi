import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, gate, type Reply, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog, writeProfile } from "./support/run.ts";
import { virtualClock } from "./support/virtual-clock.ts";

const CANARY = 'canary"write/tok+5';
const TOKEN = /^(\d+)\.[0-9a-f]{64}$/;
const UNKNOWN_HINT = "The write outcome is unknown. Check Home Assistant state before sending it again.";
const ON = { entity_id: "sensor.probe", state: "on", attributes: {}, last_changed: "2026-11-30T20:00:00+00:00" };
const output = z.record(z.string(), z.unknown());
const errorOutput = z.object({ error: z.object({ code: z.string(), message: z.string() }), help: z.array(z.string()).optional() });
const preview = z.object({ outcome: z.literal("preview"), confirm: z.string().regex(TOKEN), expiresAt: z.string() });
const journalLine = z.looseObject({ kind: z.enum(["intent", "outcome"]), entryId: z.string(), outcome: z.string().optional() });

type Digest = "missing" | "valid" | "expired" | "mismatched" | "stale";
type Row = {
  readonly readOnly: boolean;
  readonly allowWrites: boolean;
  readonly granted: boolean;
  readonly execute: boolean;
  readonly digest: Digest;
  readonly journal: "ok" | "fail";
};
type Expected = { readonly exit: number; readonly result: string; readonly mutations: number };

const nowEpoch = (): number => Math.floor(Date.now() / 1000);

const probeEnv = (home: string, ha: FakeHa, readOnly = false, extra: Readonly<Record<string, string>> = {}) =>
  isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...(readOnly ? { HA_AXI_READ_ONLY: "true" } : {}), ...extra });
const postRequest = (entity: string) => (request: { readonly method: string; readonly url: string }): boolean => request.method === "POST" && request.url === `/api/states/${entity}`;

const setOn = ([entity = "", ...flags]: readonly string[], env: NodeJS.ProcessEnv) => runCli(["states", "set", entity, "on", ...flags], env);

function journal(home: string): z.infer<typeof journalLine>[] {
  const path = writeLog(home);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => journalLine.parse(JSON.parse(line)));
}

const rejectCall = (message: string): WsReply => ({
  frames: (id) => [{ id, type: "result", success: false, error: { code: "rejected", message } }],
});

const posts = (ha: FakeHa, entity: string): number => ha.requests.filter((request) => request.method === "POST" && request.url === `/api/states/${entity}`).length;

async function previewToken(entity: string, env: NodeJS.ProcessEnv): Promise<string> {
  const run = await setOn([entity], env);
  expect(run.code).toBe(0);
  return preview.parse(decode(run.stdout)).confirm;
}

function expected(row: Row): Expected {
  if (!row.execute) return row.digest === "missing" ? { exit: 0, result: "preview", mutations: 0 } : { exit: 2, result: "INVALID_ARGUMENT", mutations: 0 };
  if (row.readOnly || !row.allowWrites || !row.granted) return { exit: 4, result: "WRITE_DISABLED", mutations: 0 };
  switch (row.digest) {
    case "missing":
      return { exit: 4, result: "CONFIRMATION_REQUIRED", mutations: 0 };
    case "expired":
      return { exit: 4, result: "CONFIRMATION_EXPIRED", mutations: 0 };
    case "mismatched":
    case "stale":
      return { exit: 4, result: "CONFIRMATION_MISMATCH", mutations: 0 };
    case "valid":
      return row.journal === "ok" ? { exit: 0, result: "executed_verified", mutations: 1 } : { exit: 2, result: "CONFIG_INSECURE", mutations: 0 };
  }
}

const flags = [true, false];
const rows: Row[] = flags.flatMap((readOnly) => flags.flatMap((allowWrites) => flags.flatMap((granted) => flags.flatMap((execute) =>
  (["missing", "valid", "expired", "mismatched", "stale"] as const).flatMap((digest) =>
    (["ok", "fail"] as const).map((journal) => ({ readOnly, allowWrites, granted, execute, digest, journal })))))));

describe.concurrent("AC-026 dedicated write gate matrix", () => {
  const routes: Record<string, Reply> = {};
  let ha: FakeHa;
  const homes: string[] = [];

  beforeAll(async () => {
    rows.forEach((_row, index) => {
      const entity_id = `sensor.probe_${String(index)}`;
      const reply = { json: { ...ON, entity_id } };
      routes[`GET /api/states/${entity_id}`] = reply;
      routes[`POST /api/states/${entity_id}`] = reply;
    });
    ha = await startFakeHa({ token: CANARY, routes });
  });

  afterAll(async () => {
    await ha.close();
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  it.each(rows.map((row, index) => ({ ...row, index })))(
    "read-only $readOnly, allowWrites $allowWrites, granted $granted, execute $execute, digest $digest, journal $journal",
    async (row) => {
      const entity = `sensor.probe_${String(row.index)}`;
      const home = mkdtempSync(join(tmpdir(), "ha-axi-gate-"));
      homes.push(home);
      writeProfile(home, ha.origin, { allowWrites: row.allowWrites, operations: row.granted ? ["states.set"] : ["events.fire"] });
      if (row.journal === "fail") mkdirSync(writeLog(home), { recursive: true });
      const env = probeEnv(home, ha, row.readOnly);
      let confirm: string | undefined;
      if (row.digest === "valid" || row.digest === "stale") confirm = await previewToken(entity, env);
      if (row.digest === "stale") routes[`GET /api/states/${entity}`] = { json: { ...ON, entity_id: entity, attributes: { brightness: 1 } } };
      if (row.digest === "expired") confirm = `${String(nowEpoch() - 301)}.${"0".repeat(64)}`;
      if (row.digest === "mismatched") confirm = `${String(nowEpoch())}.${"0".repeat(64)}`;
      const run = await setOn([entity, ...(row.execute ? ["--execute"] : []), ...(confirm === undefined ? [] : ["--confirm", confirm])], env);
      const want = expected(row);
      const result = output.parse(decode(run.stdout));
      expect([run.code, typeof result["outcome"] === "string" ? result["outcome"] : errorOutput.parse(result).error.code]).toEqual([want.exit, want.result]);
      expect(posts(ha, entity)).toBe(want.mutations);
      if (want.result === "preview") {
        const issued = Number(TOKEN.exec(preview.parse(result).confirm)?.[1]);
        expect(preview.parse(result).expiresAt).toBe(new Date((issued + 300) * 1000).toISOString());
      }
      const kinds = row.journal === "ok" ? journal(home).map((line) => line.outcome ?? line.kind) : [];
      expect(kinds).toEqual(want.mutations === 1 ? ["intent", "executed_verified"] : []);
    },
  );
});

describe("AC-026 crash recovery and outcomes", () => {
  let home = "";
  let ha: FakeHa | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ha-axi-writes-"));
  });

  afterEach(async () => {
    await ha?.close();
    ha = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  async function serve(post: Reply, state: Record<string, unknown> = ON): Promise<{ fake: FakeHa; routes: Record<string, Reply> }> {
    const routes: Record<string, Reply> = { "GET /api/states/sensor.probe": { json: state }, "POST /api/states/sensor.probe": post };
    ha = await startFakeHa({ token: CANARY, routes });
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["states.set"] });
    return { fake: ha, routes };
  }

  function unknownOutcome(run: { code: number | null; stdout: string }, cause?: string): string {
    expect(run.code).toBe(7);
    const result = errorOutput.parse(decode(run.stdout));
    expect(result.error.code).toBe("UNKNOWN_OUTCOME");
    if (cause !== undefined) expect(result.error.message).toContain(cause);
    const entryId = /Write (\S+) /.exec(result.error.message)?.[1] ?? "";
    expect(result.help).toEqual([`Run \`ha-axi writes status ${entryId}\` to see the journal entry`, UNKNOWN_HINT]);
    return entryId;
  }

  it("refuses to resend after the process is killed with only the intent journaled, even after expiry and drift", async () => {
    const held = gate();
    const { fake, routes } = await serve({ json: ON, until: held.closed });
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const child = spawn(process.execPath, ["src/cli.ts", "states", "set", "sensor.probe", "on", "--execute", "--confirm", confirm, "--request-id", "req-1"], { env, stdio: "ignore" });
    const exited = new Promise<string>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        resolve(String(code ?? signal));
      });
    });
    try {
      await Promise.race([fake.requested(postRequest("sensor.probe")), exited.then((status) => { throw new Error(`states set exited before POST (${status})`); })]);
    } finally {
      child.kill("SIGKILL");
      await exited.catch(() => undefined);
      held.open();
    }
    expect(await exited).toBe("SIGKILL");
    const [intent] = journal(home);
    expect(journal(home).map((line) => line.kind)).toEqual(["intent"]);

    routes["GET /api/states/sensor.probe"] = { json: { ...ON, state: "off" } };
    const expired = `${String(nowEpoch() - 301)}.${confirm.split(".")[1] ?? ""}`;
    const retry = await setOn(["sensor.probe", "--execute", "--confirm", expired, "--request-id", "req-1"], env);
    expect(unknownOutcome(retry)).toBe(intent?.entryId);
    expect(posts(fake, "sensor.probe")).toBe(1);

    const status = await runCli(["writes", "status", intent?.entryId ?? ""], env);
    expect(status.code).toBe(0);
    expect(decode(status.stdout)).toMatchObject({ entryId: intent?.entryId, state: "pending", grantId: "states.set", target: "sensor.probe", requestId: "req-1" });
    expect(status.stdout).toContain("check sensor.probe in Home Assistant before sending it again");
    const pending = await runCli(["writes", "pending"], env);
    expect(decode(pending.stdout)).toMatchObject({ count: 1, pending: [{ entryId: intent?.entryId, state: "pending" }] });
  });

  it.each([
    ["the connection drops after dispatch", (): Reply => ({ reset: true }), undefined],
    ["an HTTP 200 reply exceeds 64 MiB", (): Reply => ({ text: "x".repeat(64 * 1024 * 1024 + 1) }), "67108864-byte response limit"],
  ])("journals unknown_outcome when %s and refuses the retry", async (_case, reply, cause) => {
    const { fake } = await serve(reply());
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const args = ["sensor.probe", "--execute", "--confirm", confirm, "--request-id", "req-2"];
    const entryId = unknownOutcome(await setOn(args, env), cause);
    expect(journal(home).map((line) => line.outcome ?? line.kind)).toEqual(["intent", "unknown_outcome"]);
    expect(unknownOutcome(await setOn(args, env))).toBe(entryId);
    expect(posts(fake, "sensor.probe")).toBe(1);
    const status = await runCli(["writes", "status", entryId], env);
    expect(decode(status.stdout)).toMatchObject({ entryId, state: "unknown_outcome" });
  });

  function expectedToken(origin: string, issuedAtEpoch: number): string {
    const baseStateHash = createHash("sha256").update('{"attributes":{},"entity_id":"sensor.probe","state":"on"}').digest("hex");
    const canonicalRequest = JSON.stringify({
      baseStateHash,
      grantId: "states.set",
      issuedAtEpoch,
      normalizedRequest: {
        body: Buffer.from('{"state":"on"}').toString("base64"),
        headers: [],
        method: "POST",
        path: "/api/states/sensor.probe",
        query: [],
        transport: "rest",
      },
      origin,
    });
    return `${String(issuedAtEpoch)}.${createHash("sha256").update(canonicalRequest).digest("hex")}`;
  }

  it("binds the preview token to the RFC 8785 digest of the state, request, and origin", async () => {
    const { fake } = await serve({ json: ON });
    const token = await previewToken("sensor.probe", probeEnv(home, fake));
    const issuedAtEpoch = Number(TOKEN.exec(token)?.[1]);
    expect(token).toBe(expectedToken(fake.origin, issuedAtEpoch));
    expect(posts(fake, "sensor.probe")).toBe(0);
  });

  it("refuses a confirmation that expires during the before-state read", async () => {
    const { fake, routes } = await serve({ json: ON });
    const clock = virtualClock(home);
    const read = gate();
    routes["GET /api/states/sensor.probe"] = { json: ON, until: read.closed };
    const token = expectedToken(fake.origin, clock.epochSeconds() - 296);
    const running = setOn(["sensor.probe", "--execute", "--confirm", token], probeEnv(home, fake, false, clock.env));
    await fake.requested((request) => request.method === "GET");
    await clock.advance(5_000, running);
    read.open();
    const run = await running;
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([4, "CONFIRMATION_EXPIRED"]);
    expect(fake.requests.map((request) => request.method)).toEqual(["GET"]);
    expect(journal(home)).toEqual([]);
  });

  it("records an outcome past a torn tail while another process holds the confirmation lock", async () => {
    const post = gate();
    const { fake } = await serve({ json: ON, until: post.closed });
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const run = setOn(["sensor.probe", "--execute", "--confirm", confirm], env);
    await fake.requested(postRequest("sensor.probe"));
    const [intent] = journal(home);
    writeFileSync(`${writeLog(home)}.lock`, String(process.pid));
    appendFileSync(writeLog(home), '\n{"kind":"outcome"');
    post.open();
    const result = await run;
    expect([result.code, output.parse(decode(result.stdout))["outcome"]]).toEqual([0, "executed_verified"]);
    const status = await runCli(["writes", "status", intent?.entryId ?? ""], env);
    expect(status.code).toBe(0);
    expect(decode(status.stdout)).toMatchObject({ entryId: intent?.entryId, state: "executed_verified" });
  });

  it("redacts a WebSocket write rejection in output, the journal, and replay", async () => {
    const secret = "wsWriteCredential42";
    ha = await startFakeHa({ token: CANARY, routes: {}, ws: { call_service: rejectCall(JSON.stringify({ access_token: secret })) } });
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["actions.call"] });
    const env = probeEnv(home, ha);
    const args = ["actions", "call", "script.probe"];
    const confirm = preview.parse(decode((await runCli(args, env)).stdout)).confirm;
    const execute = [...args, "--execute", "--confirm", confirm, "--request-id", "ws-rejected"];
    for (const run of [await runCli(execute, env), await runCli(execute, env)]) {
      expect(run.code).toBe(6);
      const { error } = errorOutput.parse(decode(run.stdout));
      expect(error.code).toBe("UPSTREAM_ERROR");
      expect(error.message).toContain('{"access_token":"[REDACTED]"}');
      expect(run.stdout).not.toContain(secret);
    }
    expect(journal(home).map((line) => line.outcome ?? line.kind)).toEqual(["intent", "failed"]);
    expect(readFileSync(writeLog(home), "utf8")).not.toContain(secret);
    expect(ha.messages.filter((message) => z.object({ type: z.literal("call_service") }).safeParse(message).success)).toHaveLength(1);
  });

  it("replays a recorded outcome for a retried request ID and refuses the ID for another write", async () => {
    const { fake, routes } = await serve({ json: ON });
    routes["GET /api/states/sensor.other"] = { json: { ...ON, entity_id: "sensor.other" } };
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const first = await setOn(["sensor.probe", "--execute", "--confirm", confirm, "--request-id", "req-3"], env);
    expect(first.code).toBe(0);
    const executed = output.parse(decode(first.stdout));
    expect(executed).toMatchObject({ outcome: "executed_verified", grantId: "states.set", target: "sensor.probe", requestId: "req-3" });

    routes["GET /api/states/sensor.probe"] = { json: { ...ON, attributes: { brightness: 1 } } };
    const replay = await setOn(["sensor.probe", "--execute", "--confirm", confirm, "--request-id", "req-3"], env);
    expect(replay.code).toBe(0);
    expect(decode(replay.stdout)).toMatchObject({ outcome: "executed_verified", entryId: executed["entryId"], replayed: true });
    expect(posts(fake, "sensor.probe")).toBe(1);

    const other = await setOn(["sensor.other", "--execute", "--confirm", await previewToken("sensor.other", env), "--request-id", "req-3"], env);
    expect(other.code).toBe(2);
    expect(errorOutput.parse(decode(other.stdout)).error.message).toContain("--request-id req-3 was already used for a different write");
    expect(posts(fake, "sensor.other")).toBe(0);
  });

  it.each([
    ["a readback mismatch", { json: ON }, { ...ON, state: "off" }, 6, "READBACK_MISMATCH", "executed_mismatch"],
    ["an upstream rejection", { status: 400, json: { message: "Invalid state" } }, ON, 6, "UPSTREAM_ERROR", "failed"],
  ])("journals %s as the outcome", async (_case, post: Reply, state, exit, code, outcome) => {
    const { fake } = await serve(post, state);
    const env = probeEnv(home, fake);
    const run = await setOn(["sensor.probe", "--execute", "--confirm", await previewToken("sensor.probe", env)], env);
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([exit, code]);
    expect(journal(home).map((line) => line.outcome ?? line.kind)).toEqual(["intent", outcome]);
    expect(posts(fake, "sensor.probe")).toBe(1);
  });

  it("clears a lock left by a process that no longer exists", async () => {
    const { fake } = await serve({ json: ON });
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => dead.once("exit", resolve));
    mkdirSync(join(home, ".local", "state", "ha-axi"), { recursive: true, mode: 0o700 });
    writeFileSync(`${writeLog(home)}.lock`, String(dead.pid));
    const run = await setOn(["sensor.probe", "--execute", "--confirm", confirm], env);
    expect([run.code, output.parse(decode(run.stdout))["outcome"]]).toEqual([0, "executed_verified"]);
    expect(existsSync(`${writeLog(home)}.lock`)).toBe(false);
  });

  it("reports NOT_FOUND for an unknown entry and 0 pending writes on an empty journal", async () => {
    const env = isolatedEnv(home);
    const status = await runCli(["writes", "status", "missing-entry"], env);
    expect([status.code, errorOutput.parse(decode(status.stdout)).error.code]).toEqual([5, "NOT_FOUND"]);
    const pending = await runCli(["writes", "pending"], env);
    expect(decode(pending.stdout)).toEqual({ writeLog: writeLog(home), count: 0, pending: [] });
  });
});

describe("CRED-007 writes.log redaction", () => {
  it("preserves the outbound event name and masks the journaled target", async () => {
    const home = mkdtempSync(join(tmpdir(), "ha-axi-journal-"));
    const event = `journal.${CANARY}`;
    const target = "journal.[REDACTED]";
    const path = "/api/events/journal.canary%22write%2Ftok%2B5";
    const ha = await startFakeHa({ token: CANARY, routes: { [`POST ${path}`]: { json: { message: `Event ${event} fired.` } } } });
    try {
      writeProfile(home, ha.origin, { allowWrites: true, operations: ["events.fire"] });
      const env = probeEnv(home, ha);
      const args = ["events", "fire", event];
      const first = await runCli(args, env);
      expect(first.code, first.stdout).toBe(0);
      const proposed = output.parse(decode(first.stdout));
      expect(proposed["target"]).toBe(target);
      const { confirm } = preview.parse(proposed);
      const run = await runCli([...args, "--execute", "--confirm", confirm], env);
      expect(run.code, run.stdout).toBe(0);
      const executed = output.parse(decode(run.stdout));
      expect(executed).toMatchObject({ outcome: "executed_unverified", target });
      expect(ha.requests.map(({ method, url }) => [method, url])).toEqual([["POST", path]]);
      const [intent] = journal(home);
      expect(intent).toMatchObject({ kind: "intent", entryId: executed["entryId"], grantId: "events.fire", target });
      const status = await runCli(["writes", "status", intent?.entryId ?? ""], isolatedEnv(home));
      expect(status.code, status.stdout).toBe(0);
      expect(decode(status.stdout)).toMatchObject({ state: "executed_unverified", target });
    } finally {
      await ha.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps every secret form in a rejected write out of writes.log, the output and writes status", async () => {
    const home = mkdtempSync(join(tmpdir(), "ha-axi-journal-"));
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ3cml0ZSJ9.c2lnbmF0dXJlLXdyaXRl";
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT\n-----END PRIVATE KEY-----";
    const nested = `https://login.example.org/cb?next=${encodeURIComponent("https://bucket.example.org/o?X-Amz-Signature=journalSignature42&v=1")}`;
    const message = [CANARY, JSON.stringify(CANARY).slice(1, -1), encodeURIComponent(CANARY), jwt, pem,
      "SharedAccessSignature=sasSignature42", "AccountKey=accountKey42", nested].join(" ");
    const leaks = [CANARY, JSON.stringify(CANARY).slice(1, -1), encodeURIComponent(CANARY), "write/tok+5", jwt, "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT",
      "sasSignature42", "accountKey42", "journalSignature42"];
    const ha = await startFakeHa({ token: CANARY, routes: {}, ws: { call_service: rejectCall(message) } });
    try {
      writeProfile(home, ha.origin, { allowWrites: true, operations: ["actions.call"] });
      const env = probeEnv(home, ha);
      const args = ["actions", "call", "script.probe"];
      const confirm = preview.parse(decode((await runCli(args, env)).stdout)).confirm;
      const run = await runCli([...args, "--execute", "--confirm", confirm], env);
      expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([6, "UPSTREAM_ERROR"]);
      const log = readFileSync(writeLog(home), "utf8");
      const [intent] = journal(home);
      const status = await runCli(["writes", "status", intent?.entryId ?? ""], env);
      expect(status.code).toBe(0);
      for (const text of [log, run.stdout, status.stdout]) {
        expect(text).toContain("X-Amz-Signature%3D[REDACTED]%26v%3D1");
        for (const leak of leaks) expect(text).not.toContain(leak);
      }
    } finally {
      await ha.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
