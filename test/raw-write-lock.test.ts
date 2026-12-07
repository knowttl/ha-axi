import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { holdLock, type LockHolder } from "./support/lock-holder.ts";

const line = z.looseObject({ kind: z.string(), outcome: z.string().optional() });
const NOTHING_SENT: unknown = expect.stringContaining("nothing was sent");
const TOKEN = "synthetic-node-token";

function layout() {
  const home = mkdtempSync(join(tmpdir(), "ha-axi-lock-"));
  const log = join(home, "state", "writes.log");
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  return { home, log, lock: `${log}.lock`, host: { platform: process.platform, env: { HA_AXI_WRITE_LOG: log }, home } };
}

const refusal = (error: unknown): unknown => error;

describe("journal lock under injected timing", () => {
  it("refuses at exactly the fixed ten second deadline under successive live holder processes", async () => {
    const { home, lock, host } = layout();
    let holder: LockHolder | undefined;
    try {
      holder = await holdLock(lock);
      let now = 0;
      const pauses: number[] = [];
      const pids: number[] = [holder.pid];
      const timing = {
        now: () => now,
        pause: async (): Promise<void> => {
          pauses.push(now);
          if (pauses.length >= 5) throw new Error("the deadline never arrived");
          now = pauses.length === 1 ? 9_999 : 10_000;
          await holder?.release();
          holder = await holdLock(lock);
          pids.push(holder.pid);
        },
      };
      const journal = new Journal(host, new PrivateFiles(), new Redactor(), timing);
      let ran = false;
      const failure = await journal
        .locked(() => {
          ran = true;
          return Promise.resolve();
        })
        .catch(refusal);
      const holderMessage: unknown = expect.stringContaining(`process ${String(pids[2])}`);
      expect(failure).toBeInstanceOf(AxiError);
      expect(failure).toMatchObject({ code: "WRITE_DISABLED", message: holderMessage });
      expect(new Set(pids).size).toBe(3);
      expect(pauses).toEqual([0, 9_999]);
      expect(ran).toBe(false);
    } finally {
      await holder?.release();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses without dispatching when the lock frees during the last pause past the deadline", async () => {
    const { home, lock, host } = layout();
    const holder = await holdLock(lock);
    try {
      let now = 0;
      let pauses = 0;
      const timing = {
        now: () => now,
        pause: async (): Promise<void> => {
          pauses += 1;
          if (pauses > 1) throw new Error("the lock was awaited again after the deadline");
          now = 10_000;
          await holder.release();
        },
      };
      const journal = new Journal(host, new PrivateFiles(), new Redactor(), timing);
      let ran = false;
      const failure = await journal
        .locked(() => {
          ran = true;
          return Promise.resolve();
        })
        .catch(refusal);
      expect(failure).toBeInstanceOf(AxiError);
      expect(failure).toMatchObject({ code: "WRITE_DISABLED", message: NOTHING_SENT });
      expect(ran).toBe(false);
      expect(existsSync(lock)).toBe(false);
    } finally {
      await holder.release();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("raw outcome appends", () => {
  it("records every outcome whole while another process holds the journal lock and the one waiting intent never spins", async () => {
    const { home, log, lock, host } = layout();
    const held = gate();
    const ha = await startFakeHa({ token: TOKEN, routes: { "POST /api/events/*": { json: { message: "fired" }, until: held.closed } }, tls: false });
    let initial: LockHolder | undefined;
    let later: LockHolder | undefined;
    try {
      initial = await holdLock(lock);
      let outcomePhase = false;
      let released = 0;
      let intentPauses = 0;
      let outcomeWaits = 0;
      const timing = {
        now: () => 0,
        pause: async (): Promise<void> => {
          if (outcomePhase) {
            outcomeWaits += 1;
            await later?.release();
            return;
          }
          intentPauses += 1;
          const current = initial;
          initial = undefined;
          if (current === undefined) {
            await yieldTurn();
            return;
          }
          released += 1;
          await current.release();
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
      later = await holdLock(lock);
      held.open();
      const results = await Promise.all(writes);
      expect(outcomeWaits).toBe(0);
      expect(released).toBe(1);
      expect(intentPauses).toBe(1);
      expect(results.every((result) => "entryId" in result)).toBe(true);
      const entries = readFileSync(log, "utf8").split("\n").map((entry) => line.parse(JSON.parse(entry)));
      expect(entries.map((entry) => entry.kind).sort()).toEqual(["intent", "intent", "intent", "outcome", "outcome", "outcome"]);
      expect(entries.flatMap((entry) => (entry.kind === "outcome" ? [entry.outcome] : []))).toEqual(["executed_unverified", "executed_unverified", "executed_unverified"]);
      expect(readFileSync(lock, "utf8")).toBe(String(later.pid));
    } finally {
      held.open();
      await initial?.release();
      await later?.release();
      await ha.close();
      rmSync(home, { recursive: true, force: true });
      expect(existsSync(home)).toBe(false);
    }
  });
});
