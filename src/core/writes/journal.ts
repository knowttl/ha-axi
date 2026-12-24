import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { AxiError, errnoCode } from "../credentials/errors.ts";
import { defaultWriteLog, type Host, writeLogPath } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import { type Redactor, redactPayload } from "../credentials/redact.ts";

const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 25;

export type LockTiming = { readonly now: () => number; readonly pause: (ms: number) => Promise<void> };
const realTiming: LockTiming = { now: () => Date.now(), pause: (ms) => delay(ms) };

export const OUTCOMES = ["executed_verified", "executed_unverified", "executed_mismatch", "unknown_outcome", "failed", "not_sent"] as const;

const intentSchema = z.object({
  kind: z.literal("intent"),
  entryId: z.string(),
  requestId: z.string().optional(),
  grantId: z.string().optional(),
  target: z.string(),
  origin: z.string(),
  requestHash: z.string(),
  digest: z.string().optional(),
  timestamp: z.string(),
});
const outcomeSchema = z.object({
  kind: z.literal("outcome"),
  entryId: z.string(),
  outcome: z.enum(OUTCOMES),
  code: z.string().optional(),
  message: z.string().optional(),
  timestamp: z.string(),
});
const entrySchema = z.discriminatedUnion("kind", [intentSchema, outcomeSchema]);

export type Intent = z.infer<typeof intentSchema>;
export type OutcomeRecord = z.infer<typeof outcomeSchema>;
export type Outcome = OutcomeRecord["outcome"];
export type Entry = { readonly intent: Intent; readonly outcome?: OutcomeRecord };

export class Journal {
  readonly path: string;
  readonly #defaultDirectory: boolean;
  readonly #files: PrivateFiles;
  readonly #redactor: Redactor;
  readonly #timing: LockTiming;

  constructor(host: Host, files: PrivateFiles, redactor: Redactor, timing: LockTiming = realTiming) {
    this.#timing = timing;
    this.path = writeLogPath(host);
    this.#defaultDirectory = defaultWriteLog(host);
    this.#files = files;
    this.#redactor = redactor;
  }

  entries(): Entry[] {
    const records = (this.#files.read(this.path, "secret", true) ?? "").split("\n").flatMap((line) => {
      try {
        const parsed = entrySchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    });
    const outcomes = new Map(records.flatMap((record) => (record.kind === "outcome" ? [[record.entryId, record] as const] : [])));
    return records.flatMap((record) => {
      if (record.kind !== "intent") return [];
      const outcome = outcomes.get(record.entryId);
      return [outcome === undefined ? { intent: record } : { intent: record, outcome }];
    });
  }

  append(record: Intent | OutcomeRecord): void {
    const safeRecord = record.kind === "outcome" && record.message !== undefined
      ? { ...record, message: this.#redactor.hiding(() => this.#redactor.untrustedText(record.message ?? "")) }
      : record;
    this.#files.append(this.path, this.#defaultDirectory, this.#redactor.settleText(this.#redactor.hiding(() => JSON.stringify(redactPayload(safeRecord, this.#redactor)))));
  }

  async locked<T>(action: () => Promise<T>): Promise<T> {
    const lock = `${this.path}.lock`;
    this.#files.ensureDirectory(dirname(this.path), this.#defaultDirectory);
    const deadline = this.#timing.now() + LOCK_WAIT_MS;
    for (;;) {
      const holder = acquire(lock);
      if (holder === undefined) {
        if (this.#timing.now() < deadline) break;
        rmSync(lock, { force: true });
        throw refusal(lock, holder);
      }
      if (holder !== "unknown" && !alive(holder)) {
        rmSync(lock, { force: true });
        continue;
      }
      if (this.#timing.now() >= deadline) throw refusal(lock, holder);
      await this.#timing.pause(LOCK_RETRY_MS);
    }
    try {
      return await action();
    } finally {
      rmSync(lock, { force: true });
    }
  }
}

function refusal(lock: string, holder: number | "unknown" | undefined): AxiError {
  const detail = holder === undefined ? "was not acquired before the deadline" : `is held by another ha-axi write${holder === "unknown" ? "" : ` (process ${String(holder)})`}`;
  return new AxiError("WRITE_DISABLED", `${lock} ${detail}; nothing was sent`, [
    "Wait for that write to finish, or remove the lock file once no ha-axi process is running",
  ]);
}

function acquire(lock: string): number | "unknown" | undefined {
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw new AxiError("CONFIG_INSECURE", `${lock} could not be created (${errnoCode(error) ?? "unknown error"}); nothing was sent`);
    }
    try {
      const pid = Number(readFileSync(lock, "utf8"));
      return Number.isSafeInteger(pid) && pid > 0 ? pid : "unknown";
    } catch {
      return "unknown";
    }
  }
  try {
    writeSync(fd, String(process.pid));
  } finally {
    closeSync(fd);
  }
  return undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}
