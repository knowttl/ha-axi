import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decode } from "@toon-format/toon";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type FakeHa, type Reply, startFakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, runNode } from "./support/run.ts";

const CANARY = 'canary"write/tok+5';
const PROBE = "test/support/write-probe.ts";
const TOKEN = /^(\d+)\.[0-9a-f]{64}$/;
const UNKNOWN_HINT = "The write outcome is unknown. Check Home Assistant state before sending it again.";
const ON = { entity_id: "sensor.probe", state: "on", attributes: {} };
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
const writeLog = (home: string): string => join(home, ".local", "state", "ha-axi", "writes.log");

function writeProfile(home: string, origin: string, writes: { allowWrites: boolean; operations: readonly string[] }): void {
  const dir = join(home, ".config", "ha-axi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "home", profiles: { home: { origin, writes } } }), { mode: 0o600 });
}

const probeEnv = (home: string, ha: FakeHa, readOnly = false) =>
  isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha.caFile, ...(readOnly ? { HA_AXI_READ_ONLY: "true" } : {}) });

const probe = (args: readonly string[], env: NodeJS.ProcessEnv) => runNode([PROBE, ...args], env);

function journal(home: string): z.infer<typeof journalLine>[] {
  const path = writeLog(home);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => journalLine.parse(JSON.parse(line)));
}

const posts = (ha: FakeHa, entity: string): number => ha.requests.filter((request) => request.method === "POST" && request.url === `/api/states/${entity}`).length;

async function previewToken(entity: string, env: NodeJS.ProcessEnv): Promise<string> {
  const run = await probe([entity], env);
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
      routes[`GET /api/states/sensor.probe_${String(index)}`] = { json: ON };
      routes[`POST /api/states/sensor.probe_${String(index)}`] = { json: ON };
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
      if (row.digest === "stale") routes[`GET /api/states/${entity}`] = { json: { ...ON, attributes: { brightness: 1 } } };
      if (row.digest === "expired") confirm = `${String(nowEpoch() - 301)}.${"0".repeat(64)}`;
      if (row.digest === "mismatched") confirm = `${String(nowEpoch())}.${"0".repeat(64)}`;
      const run = await probe([entity, ...(row.execute ? ["--execute"] : []), ...(confirm === undefined ? [] : ["--confirm", confirm])], env);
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
    const { fake, routes } = await serve({ json: ON, delayMs: 20_000 });
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const child = spawn(process.execPath, [PROBE, "sensor.probe", "--execute", "--confirm", confirm, "--request-id", "req-1"], { env, stdio: "ignore" });
    const exited = new Promise<string>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        resolve(String(code ?? signal));
      });
    });
    const polling = new AbortController();
    const observed = async (): Promise<void> => {
      const deadline = performance.now() + 5_000;
      while (posts(fake, "sensor.probe") === 0) {
        if (performance.now() >= deadline) throw new Error("Write probe did not send POST within 5 seconds");
        await delay(20, undefined, { signal: polling.signal });
      }
    };
    try {
      await Promise.race([observed(), exited.then((status) => { throw new Error(`Write probe exited before POST (${status})`); })]);
    } finally {
      polling.abort();
      child.kill("SIGKILL");
      await exited.catch(() => undefined);
    }
    expect(await exited).toBe("SIGKILL");
    const [intent] = journal(home);
    expect(journal(home).map((line) => line.kind)).toEqual(["intent"]);

    routes["GET /api/states/sensor.probe"] = { json: { ...ON, state: "off" } };
    const expired = `${String(nowEpoch() - 301)}.${confirm.split(".")[1] ?? ""}`;
    const retry = await probe(["sensor.probe", "--execute", "--confirm", expired, "--request-id", "req-1"], env);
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
    const entryId = unknownOutcome(await probe(args, env), cause);
    expect(journal(home).map((line) => line.outcome ?? line.kind)).toEqual(["intent", "unknown_outcome"]);
    expect(unknownOutcome(await probe(args, env))).toBe(entryId);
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
    routes["GET /api/states/sensor.probe"] = { json: ON, delayMs: 5_000 };
    const token = expectedToken(fake.origin, nowEpoch() - 296);
    const run = await probe(["sensor.probe", "--execute", "--confirm", token], probeEnv(home, fake));
    expect([run.code, errorOutput.parse(decode(run.stdout)).error.code]).toEqual([4, "CONFIRMATION_EXPIRED"]);
    expect(fake.requests.map((request) => request.method)).toEqual(["GET"]);
    expect(journal(home)).toEqual([]);
  });

  it("records an outcome past a torn tail while another process holds the confirmation lock", async () => {
    const { fake } = await serve({ json: ON, delayMs: 1_500 });
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const run = probe(["sensor.probe", "--execute", "--confirm", confirm], env);
    await expect.poll(() => posts(fake, "sensor.probe"), { timeout: 5_000 }).toBe(1);
    const [intent] = journal(home);
    writeFileSync(`${writeLog(home)}.lock`, String(process.pid));
    appendFileSync(writeLog(home), '\n{"kind":"outcome"');
    const result = await run;
    expect([result.code, output.parse(decode(result.stdout))["outcome"]]).toEqual([0, "executed_verified"]);
    const status = await runCli(["writes", "status", intent?.entryId ?? ""], env);
    expect(status.code).toBe(0);
    expect(decode(status.stdout)).toMatchObject({ entryId: intent?.entryId, state: "executed_verified" });
  });

  it("redacts a WebSocket write rejection in output, the journal, and replay", async () => {
    const secret = "wsWriteCredential42";
    ha = await startFakeHa({
      token: CANARY,
      routes: { "GET /api/states/sensor.probe": { json: ON } },
      ws: { "test/write_probe": { frames: (id) => [{
        id, type: "result", success: false, error: { code: "rejected", message: JSON.stringify({ access_token: secret }) },
      }] } },
    });
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["states.set"] });
    const env = probeEnv(home, ha);
    const args = ["sensor.probe", "--ws"];
    const confirm = preview.parse(decode((await probe(args, env)).stdout)).confirm;
    const execute = [...args, "--execute", "--confirm", confirm, "--request-id", "ws-rejected"];
    for (const run of [await probe(execute, env), await probe(execute, env)]) {
      expect(run.code).toBe(6);
      const { error } = errorOutput.parse(decode(run.stdout));
      expect(error.code).toBe("UPSTREAM_ERROR");
      expect(error.message).toContain('{"access_token":"[REDACTED]"}');
      expect(run.stdout).not.toContain(secret);
    }
    expect(journal(home).map((line) => line.outcome ?? line.kind)).toEqual(["intent", "failed"]);
    expect(readFileSync(writeLog(home), "utf8")).not.toContain(secret);
    expect(ha.messages.filter((message) => z.object({ type: z.literal("test/write_probe") }).safeParse(message).success)).toHaveLength(1);
  });

  it("replays a recorded outcome for a retried request ID and refuses the ID for another write", async () => {
    const { fake, routes } = await serve({ json: ON });
    routes["GET /api/states/sensor.other"] = { json: ON };
    const env = probeEnv(home, fake);
    const confirm = await previewToken("sensor.probe", env);
    const first = await probe(["sensor.probe", "--execute", "--confirm", confirm, "--request-id", "req-3"], env);
    expect(first.code).toBe(0);
    const executed = output.parse(decode(first.stdout));
    expect(executed).toMatchObject({ outcome: "executed_verified", grantId: "states.set", target: "sensor.probe", requestId: "req-3" });

    routes["GET /api/states/sensor.probe"] = { json: { ...ON, attributes: { brightness: 1 } } };
    const replay = await probe(["sensor.probe", "--execute", "--confirm", confirm, "--request-id", "req-3"], env);
    expect(replay.code).toBe(0);
    expect(decode(replay.stdout)).toMatchObject({ outcome: "executed_verified", entryId: executed["entryId"], replayed: true });
    expect(posts(fake, "sensor.probe")).toBe(1);

    const other = await probe(["sensor.other", "--execute", "--confirm", await previewToken("sensor.other", env), "--request-id", "req-3"], env);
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
    const run = await probe(["sensor.probe", "--execute", "--confirm", await previewToken("sensor.probe", env)], env);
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
    const run = await probe(["sensor.probe", "--execute", "--confirm", confirm], env);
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
  it("keeps every secret form out of writes.log and writes status", async () => {
    const home = mkdtempSync(join(tmpdir(), "ha-axi-journal-"));
    const ha = await startFakeHa({ token: CANARY, routes: { "GET /api/states/sensor.probe": { json: ON }, "POST /api/states/sensor.probe": { json: ON } } });
    try {
      writeProfile(home, ha.origin, { allowWrites: true, operations: ["states.set"] });
      const env = probeEnv(home, ha);
      const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ3cml0ZSJ9.c2lnbmF0dXJlLXdyaXRl";
      const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT\n-----END PRIVATE KEY-----";
      const nested = `https://login.example.org/cb?next=${encodeURIComponent("https://bucket.example.org/o?X-Amz-Signature=journalSignature42&v=1")}`;
      const label = [CANARY, JSON.stringify(CANARY).slice(1, -1), encodeURIComponent(CANARY), jwt, pem,
        "SharedAccessSignature=sasSignature42", "AccountKey=accountKey42", nested].join(" ");
      const leaks = [CANARY, JSON.stringify(CANARY).slice(1, -1), encodeURIComponent(CANARY), "write/tok+5", jwt, "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT",
        "sasSignature42", "accountKey42", "journalSignature42"];
      const confirm = preview.parse(decode((await probe(["sensor.probe", "--label", label], env)).stdout)).confirm;
      const run = await probe(["sensor.probe", "--label", label, "--execute", "--confirm", confirm], env);
      expect(run.code).toBe(0);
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
