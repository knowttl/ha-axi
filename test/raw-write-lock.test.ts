import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { AxiError } from "../src/core/credentials/errors.ts";
import { PrivateFiles } from "../src/core/credentials/private-file.ts";
import { Redactor } from "../src/core/credentials/redact.ts";
import { Journal } from "../src/core/writes/journal.ts";
import { passthroughRest } from "../src/core/writes/passthrough.ts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { gate, startFakeHa } from "./support/fake-ha.ts";

const line = z.looseObject({ kind: z.string(), outcome: z.string().optional() });
const NOTHING_SENT: unknown = expect.stringContaining("nothing was sent");
const TOKEN = "synthetic-node-token";

function layout() {
  const home = mkdtempSync(join(tmpdir(), "ha-axi-lock-"));
  const log = join(home, "state", "writes.log");
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  return { home, log, lock: `${log}.lock`, host: { platform: process.platform, env: { HA_AXI_WRITE_LOG: log }, home } };
}

function holdLock(lock: string, pid: number): void {
  writeFileSync(`${lock}.holder`, String(pid), { mode: 0o600 });
  renameSync(`${lock}.holder`, lock);
}

describe("journal lock under injected timing", () => {
  it("refuses at exactly the fixed ten second deadline under successive live holders", async () => {
    const { home, lock, host } = layout();
    try {
      const holders = [process.pid, process.ppid, process.pid, process.ppid, process.pid];
      holdLock(lock, process.ppid);
      let now = 0;
      const pauses: number[] = [];
      const timing = {
        now: () => now,
        pause: async (): Promise<void> => {
          pauses.push(now);
          if (pauses.length >= holders.length) throw new Error("the deadline never arrived");
          now = pauses.length === 1 ? 9_999 : 10_000;
          holdLock(lock, holders[pauses.length] ?? process.pid);
          await yieldTurn();
        },
      };
      const journal = new Journal(host, new PrivateFiles(), new Redactor(), timing);
      let ran = false;
      const refusal = await journal
        .locked(() => {
          ran = true;
          return Promise.resolve();
        })
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(AxiError);
      expect(refusal).toMatchObject({ code: "WRITE_DISABLED", message: NOTHING_SENT });
      expect(pauses).toEqual([0, 9_999]);
      expect(ran).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("raw outcome appends", () => {
  it("record every outcome whole while a live process holds the journal lock", async () => {
    const { home, log, lock, host } = layout();
    const held = gate();
    const ha = await startFakeHa({ token: TOKEN, routes: { "POST /api/events/*": { json: { message: "fired" }, until: held.closed } }, tls: false });
    try {
      holdLock(lock, process.ppid);
      let outcomePhase = false;
      let released = 0;
      let outcomeWaits = 0;
      const timing = {
        now: () => 0,
        pause: async (): Promise<void> => {
          if (outcomePhase) outcomeWaits += 1;
          else released += 1;
          rmSync(lock, { force: true });
          await yieldTurn();
        },
      };
      const context = {
        host,
        files: new PrivateFiles(),
        redactor: new Redactor(),
        session: { origin: ha.origin, token: TOKEN, userAgent: "ha-axi/test" },
        readOnly: false,
        lockTiming: timing,
      };
      const urls = [0, 1, 2].map((index) => `/api/events/probe_${String(index)}`);
      const writes = urls.map((path) => passthroughRest(context, { method: "POST", path }));
      await Promise.all(urls.map((path) => ha.requested((request) => request.url === path)));
      outcomePhase = true;
      holdLock(lock, process.ppid);
      held.open();
      const results = await Promise.all(writes);
      expect(outcomeWaits).toBe(0);
      expect(released).toBeGreaterThanOrEqual(1);
      expect(results.every((result) => "entryId" in result)).toBe(true);
      const entries = readFileSync(log, "utf8").split("\n").map((entry) => line.parse(JSON.parse(entry)));
      expect(entries.map((entry) => entry.kind).sort()).toEqual(["intent", "intent", "intent", "outcome", "outcome", "outcome"]);
      expect(entries.flatMap((entry) => (entry.kind === "outcome" ? [entry.outcome] : []))).toEqual(["executed_unverified", "executed_unverified", "executed_unverified"]);
      expect(readFileSync(lock, "utf8")).toBe(String(process.ppid));
    } finally {
      held.open();
      await ha.close();
      rmSync(home, { recursive: true, force: true });
      expect(existsSync(home)).toBe(false);
    }
  });
});
