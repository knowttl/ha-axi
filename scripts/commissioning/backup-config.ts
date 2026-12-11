import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { CommissioningError, type LiveClient } from "./harness.ts";

export type StoredConfigDomain = "automation" | "scene" | "script";

export type BackupStoredConfigSnapshot = {
  readonly domain: StoredConfigDomain;
  readonly targetFile: string;
  readonly entryIds: readonly string[];
  readonly storedText: string;
};

export const REQUIRED_PYYAML_VERSION = "6.0.3";

const HA_YAML_SCRIPT = fileURLToPath(new URL("./ha_yaml.py", import.meta.url));
const DOWNLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY_MS = 25;
const DEFAULT_BACKUP_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_BACKUP_POLL_MS = 500;

const ALLOWED_BACKUP_CONTENT_TYPES = new Set([
  "application/x-tar",
  "application/tar",
  "application/gzip",
  "application/x-gzip",
  "application/octet-stream",
]);

const backupGenerateSchema = z.object({
  backup_job_id: z.string().min(1).optional(),
  backup_id: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
});

const supervisorJobSchema = z.object({
  uuid: z.string().min(1),
  done: z.boolean(),
  reference: z.string().min(1).nullable().optional(),
  errors: z.array(z.unknown()),
});

const backupActionEventSchema = z.object({
  manager_state: z.string().optional(),
  state: z.string().optional(),
  reason: z.string().nullable().optional(),
});

const backupInfoEntrySchema = z.object({
  backup_id: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  date: z.string().min(1).optional(),
  agents: z.record(z.string(), z.unknown()).optional(),
  failed_agent_ids: z.array(z.string()).optional(),
  completed: z.boolean().optional(),
});

const backupInfoSchema = z.object({
  backups: z.array(backupInfoEntrySchema),
  state: z.string().optional(),
  last_action_event: backupActionEventSchema.nullable().optional(),
});

const backupMetadataSchema = z.object({
  slug: z.string().min(1).optional(),
  backup_id: z.string().min(1).optional(),
  date: z.string().min(1),
  protected: z.boolean().optional(),
});

export function resolveCommissioningPython(pythonBin?: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = pythonBin ?? env["HA_AXI_COMMISSIONING_PYTHON"];
  const trimmed = configured?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : "python3";
}

export function assertHaYamlEnvironment(pythonBin?: string, caseId = "YAML-backed commissioning"): void {
  const bin = resolveCommissioningPython(pythonBin);
  let stdout: string;
  try {
    stdout = execFileSync(bin, ["-c", "import yaml; print(getattr(yaml, '__version__', ''))"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT") {
      throw new CommissioningError(
        "INVALID_CONFIG",
        `Refused ${caseId}: python3 executable "${bin}" is not available; install Python 3 and PyYAML ${REQUIRED_PYYAML_VERSION} (see scripts/commissioning/requirements.txt)`,
      );
    }
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Refused ${caseId}: PyYAML ${REQUIRED_PYYAML_VERSION} is not available in "${bin}" (install scripts/commissioning/requirements.txt)`,
    );
  }
  const actual = stdout.trim();
  if (actual !== REQUIRED_PYYAML_VERSION) {
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Refused ${caseId}: PyYAML ${REQUIRED_PYYAML_VERSION} is required to match Home Assistant Core 2026.11, found ${actual.length > 0 ? actual : "(unknown)"} in "${bin}" (install scripts/commissioning/requirements.txt)`,
    );
  }
}

const inspectResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    targetFile: z.string().min(1),
    entryIds: z.array(z.string()),
    storedText: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
  }),
]);

const dumpResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    dumped: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
  }),
]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isGzip(buffer: Buffer): boolean {
  return buffer.byteLength >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

function gunzipSafe(buffer: Buffer, label: string): Buffer {
  try {
    return gunzipSync(buffer);
  } catch {
    throw new CommissioningError("UPSTREAM_ERROR", `Invalid gzip stream in ${label}`);
  }
}

function readOctal(buffer: Buffer, start: number, length: number): number {
  const raw = buffer.subarray(start, start + length).toString("ascii").replace(/\0.*$/, "").trim();
  if (raw.length === 0) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new CommissioningError("UPSTREAM_ERROR", `Invalid tar header octal value: ${raw}`);
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new CommissioningError("UPSTREAM_ERROR", `Invalid tar header octal value: ${raw}`);
  }
  return parsed;
}

function verifyTarChecksum(buffer: Buffer, offset: number): void {
  const rawChecksum = buffer.subarray(offset + 148, offset + 156).toString("ascii").replace(/\0.*$/, "").trim();
  if (rawChecksum.length === 0 || !/^[0-7]+$/.test(rawChecksum)) {
    throw new CommissioningError("UPSTREAM_ERROR", "Invalid tar header checksum field");
  }
  const stored = Number.parseInt(rawChecksum, 8);
  let computed = 0;
  for (let i = 0; i < 512; i += 1) {
    computed += i >= 148 && i < 156 ? 0x20 : (buffer[offset + i] ?? 0);
  }
  if (stored !== computed) {
    throw new CommissioningError("UPSTREAM_ERROR", "Tar header checksum mismatch");
  }
}

function readTarString(buffer: Buffer, start: number, length: number): string {
  return buffer.subarray(start, start + length).toString("utf8").replace(/\0.*$/, "");
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let i = offset; i < offset + 512 && i < buffer.byteLength; i += 1) {
    if (buffer[i] !== 0) return false;
  }
  return true;
}

function parsePaxPath(payload: Buffer): string | undefined {
  const text = payload.toString("utf8");
  let index = 0;
  while (index < text.length) {
    const space = text.indexOf(" ", index);
    if (space === -1) break;
    const len = Number.parseInt(text.slice(index, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, index + len).replace(/\n$/, "");
    if (record.startsWith("path=")) return record.slice("path=".length);
    index += len;
  }
  return undefined;
}

function normalizeTarPath(raw: string): string {
  return raw.replace(/^\.\//, "").replace(/^\/+/, "");
}

function normalizeConfigPath(raw: string): string {
  const normalized = normalizeTarPath(raw);
  return normalized.startsWith("data/") ? normalized.slice("data/".length) : normalized;
}

export function parseTar(buffer: Buffer): ReadonlyMap<string, Buffer> {
  if (buffer.byteLength < 1024 || buffer.byteLength % 512 !== 0) {
    throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive is truncated or not aligned to 512-byte blocks");
  }
  const entries = new Map<string, Buffer>();
  let offset = 0;
  let pendingLongName: string | undefined;
  let pendingPaxPath: string | undefined;
  let foundEndBlocks = false;

  while (offset + 512 <= buffer.byteLength) {
    if (isZeroBlock(buffer, offset)) {
      if (offset + 1024 > buffer.byteLength || !isZeroBlock(buffer, offset + 512)) {
        throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive is incomplete: truncated end-of-archive zero blocks");
      }
      for (let tail = offset + 1024; tail < buffer.byteLength; tail += 512) {
        if (!isZeroBlock(buffer, tail)) {
          throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive contains non-zero data after end-of-archive blocks");
        }
      }
      foundEndBlocks = true;
      break;
    }
    verifyTarChecksum(buffer, offset);
    const namePart = readTarString(buffer, offset, 100);
    const size = readOctal(buffer, offset + 124, 12);
    const typeFlag = readTarString(buffer, offset + 156, 1);
    const prefixPart = readTarString(buffer, offset + 345, 155);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.byteLength) {
      throw new CommissioningError("UPSTREAM_ERROR", "Truncated tar archive entry");
    }
    const content = Buffer.from(buffer.subarray(dataStart, dataEnd));
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === "L") {
      pendingLongName = content.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "x") {
      pendingPaxPath = parsePaxPath(content);
      continue;
    }
    const rawName = pendingPaxPath ?? pendingLongName ?? (prefixPart.length > 0 ? `${prefixPart}/${namePart}` : namePart);
    pendingLongName = undefined;
    pendingPaxPath = undefined;
    if (typeFlag === "" || typeFlag === "0") {
      entries.set(normalizeTarPath(rawName), content);
    }
  }
  if (!foundEndBlocks) {
    throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive is incomplete: missing end-of-archive zero blocks");
  }
  if (pendingLongName !== undefined || pendingPaxPath !== undefined) {
    throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive has dangling extended header");
  }
  if (entries.size === 0) {
    throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive contained no file entries");
  }
  return entries;
}

export type BackupValidationOptions = {
  readonly expectedBackupId?: string;
  readonly minCreatedAtMs?: number;
  readonly maxCreatedAtMs?: number;
  readonly caseId?: string;
};

export function loadHomeAssistantBackupFiles(
  archive: Buffer,
  options: BackupValidationOptions = {},
): ReadonlyMap<string, string> {
  const label = options.caseId ?? "backup";
  const topBuffer = isGzip(archive) ? gunzipSafe(archive, `${label} outer archive`) : archive;
  const topEntries = parseTar(topBuffer);

  const backupJsonRaw = topEntries.get("backup.json");
  if (backupJsonRaw === undefined) {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${label}: backup archive is missing backup.json`);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(backupJsonRaw.toString("utf8"));
  } catch {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${label}: backup archive backup.json is not valid JSON`);
  }
  const meta = backupMetadataSchema.safeParse(parsedJson);
  if (!meta.success) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `Refused ${label}: backup archive backup.json is missing required metadata (date / slug)`,
    );
  }
  if (meta.data.protected === true) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${label}: pre-write backup archive is encrypted and cannot be inspected read-only`,
    );
  }
  const archiveBackupId = meta.data.slug ?? meta.data.backup_id;
  if (archiveBackupId === undefined) {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${label}: backup archive backup.json has no backup ID`);
  }
  if (options.expectedBackupId !== undefined && archiveBackupId !== options.expectedBackupId) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${label}: backup archive ID "${archiveBackupId}" does not match requested backup ID "${options.expectedBackupId}"`,
    );
  }
  const createdMs = Date.parse(meta.data.date);
  if (!Number.isFinite(createdMs)) {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${label}: backup archive date "${meta.data.date}" is not a valid timestamp`);
  }
  if (options.minCreatedAtMs !== undefined && createdMs < options.minCreatedAtMs) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${label}: backup "${archiveBackupId}" was created at ${meta.data.date}, before this run started`,
    );
  }
  const maxCreatedAtMs = options.maxCreatedAtMs ?? Date.now();
  if (createdMs > maxCreatedAtMs) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${label}: backup "${archiveBackupId}" is dated ${meta.data.date}, which is in the future`,
    );
  }

  const innerRaw = topEntries.get("homeassistant.tar.gz") ?? topEntries.get("homeassistant.tar");
  if (innerRaw === undefined) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `Refused ${label}: backup archive is missing homeassistant.tar.gz or homeassistant.tar`,
    );
  }
  const innerBuffer = isGzip(innerRaw) ? gunzipSafe(innerRaw, `${label} inner homeassistant archive`) : innerRaw;
  const targetEntries = parseTar(innerBuffer);

  const files = new Map<string, string>();
  for (const [key, value] of targetEntries) {
    files.set(normalizeConfigPath(key), value.toString("utf8"));
  }
  if (!files.has("configuration.yaml")) {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${label}: backup archive is missing configuration.yaml`);
  }
  return files;
}

function runHaYamlPython(payload: Readonly<Record<string, unknown>>, caseId: string, pythonBin?: string): unknown {
  const bin = resolveCommissioningPython(pythonBin);
  let stdout: string;
  try {
    stdout = execFileSync(bin, [HA_YAML_SCRIPT], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${caseId}: failed to invoke YAML inspector: ${detail}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${caseId}: YAML inspector returned non-JSON output`);
  }
}

export function dumpHaYaml(data: unknown, caseId = "YAML dump", pythonBin?: string): string {
  const raw = runHaYamlPython({ mode: "dump", data }, caseId, pythonBin);
  const parsed = dumpResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${caseId}: unexpected response from YAML dumper`);
  }
  if (!parsed.data.ok) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", parsed.data.error);
  }
  return parsed.data.dumped;
}

export function inspectStoredCollectionFromFiles(
  files: ReadonlyMap<string, string>,
  domain: StoredConfigDomain,
  caseId: string,
  pythonBin?: string,
): BackupStoredConfigSnapshot {
  const filesRecord: Record<string, string> = {};
  for (const [key, value] of files) {
    filesRecord[key] = value;
  }
  const raw = runHaYamlPython({ mode: "inspect", files: filesRecord, domain, caseId }, caseId, pythonBin);
  const parsed = inspectResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `Refused ${caseId}: unexpected response from YAML inspector`);
  }
  if (!parsed.data.ok) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", parsed.data.error);
  }
  return {
    domain,
    targetFile: parsed.data.targetFile,
    entryIds: parsed.data.entryIds,
    storedText: parsed.data.storedText,
  };
}

function assertBackupContentType(rawContentType: string, path: string, caseId: string): void {
  const mime = (rawContentType.split(";")[0] ?? "").trim().toLowerCase();
  if (!ALLOWED_BACKUP_CONTENT_TYPES.has(mime)) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `Refused ${caseId}: backup download ${path} returned unexpected content-type "${rawContentType || "(missing)"}"`,
    );
  }
}

async function downloadBackupArchive(
  client: LiveClient,
  options: {
    readonly backupId: string;
    readonly agentId: string;
    readonly deadline: number;
    readonly timeoutMs: number;
    readonly caseId: string;
  },
): Promise<Buffer> {
  const path = `/api/backup/download/${encodeURIComponent(options.backupId)}?agent_id=${encodeURIComponent(options.agentId)}`;
  let lastStatus = 0;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
    const remainingBefore = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
    try {
      const response = await client.rest({ method: "GET", path, timeoutMs: remainingBefore });
      lastStatus = response.status;
      remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
      if (response.status >= 200 && response.status <= 299) {
        assertBackupContentType(response.contentType, path, options.caseId);
        return response.body;
      }
      if ((response.status === 404 || response.status >= 500) && attempt < DOWNLOAD_MAX_ATTEMPTS) {
        const remainingBeforeRetry = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
        const backoffMs = DOWNLOAD_RETRY_DELAY_MS * attempt;
        if (backoffMs >= remainingBeforeRetry) {
          throw new CommissioningError(
            "UPSTREAM_ERROR",
            `Refused ${options.caseId}: backup ${options.backupId} did not complete within ${String(options.timeoutMs)}ms`,
          );
        }
        await delay(backoffMs);
        continue;
      }
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${options.caseId}: authenticated backup download ${path} returned HTTP ${String(response.status)}`,
      );
    } catch (error) {
      if (error instanceof CommissioningError) throw error;
      if (Date.now() >= options.deadline) {
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Refused ${options.caseId}: backup ${options.backupId} did not complete within ${String(options.timeoutMs)}ms`,
        );
      }
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < DOWNLOAD_MAX_ATTEMPTS) {
        const remainingBeforeRetry = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
        const backoffMs = DOWNLOAD_RETRY_DELAY_MS * attempt;
        if (backoffMs >= remainingBeforeRetry) {
          throw new CommissioningError(
            "UPSTREAM_ERROR",
            `Refused ${options.caseId}: backup ${options.backupId} did not complete within ${String(options.timeoutMs)}ms`,
          );
        }
        await delay(backoffMs);
        continue;
      }
    }
  }
  const detail = lastError !== undefined ? lastError.message : `HTTP ${String(lastStatus)}`;
  throw new CommissioningError("UPSTREAM_ERROR", `Refused ${options.caseId}: authenticated backup download ${path} failed (${detail})`);
}

export async function verifyStoredConfigByteIdentical(
  client: LiveClient,
  snapshot: BackupStoredConfigSnapshot,
  caseId: string,
  phase: string,
  pythonBin?: string,
): Promise<void> {
  if (snapshot.domain === "script") {
    const entries: Record<string, unknown> = {};
    for (const key of snapshot.entryIds) {
      const path = `/api/config/script/config/${encodeURIComponent(key)}`;
      const response = await client.rest({ method: "GET", path });
      if (response.status !== 200) {
        throw new CommissioningError(
          "UNEXPECTED_STATE_CHANGE",
          `Refused ${caseId} (${phase}): could not read existing script "${key}" from ${path} (HTTP ${String(response.status)}) for byte-identical verification`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.text);
      } catch {
        throw new CommissioningError(
          "UNEXPECTED_STATE_CHANGE",
          `Refused ${caseId} (${phase}): ${path} did not return valid JSON for byte-identical verification`,
        );
      }
      entries[key] = parsed;
    }
    const dumped = dumpHaYaml(entries, caseId, pythonBin);
    if (dumped !== snapshot.storedText) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId} (${phase}): ${snapshot.targetFile} content reported by API does not match pre-write backup byte-for-byte`,
      );
    }
    return;
  }

  const entries: unknown[] = [];
  for (const id of snapshot.entryIds) {
    const path = `/api/config/${snapshot.domain}/config/${encodeURIComponent(id)}`;
    const response = await client.rest({ method: "GET", path });
    if (response.status !== 200) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId} (${phase}): could not read existing ${snapshot.domain} "${id}" from ${path} (HTTP ${String(response.status)}) for byte-identical verification`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId} (${phase}): ${path} did not return valid JSON for byte-identical verification`,
      );
    }
    entries.push(parsed);
  }
  const dumped = dumpHaYaml(entries, caseId, pythonBin);
  if (dumped !== snapshot.storedText) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${caseId} (${phase}): ${snapshot.targetFile} content reported by API does not match pre-write backup byte-for-byte`,
    );
  }
}

function remainingBeforeDeadline(deadline: number, timeoutMs: number, caseId: string, idLabel: string): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `Refused ${caseId}: backup ${idLabel} did not complete within ${String(timeoutMs)}ms`,
    );
  }
  return remaining;
}

async function resolveBackupIdFromJob(
  client: LiveClient,
  options: {
    readonly backupJobId: string;
    readonly deadline: number;
    readonly timeoutMs: number;
    readonly pollMs: number;
    readonly caseId: string;
  },
): Promise<string> {
  for (;;) {
    const remainingBefore = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupJobId);
    let raw: unknown;
    try {
      raw = await client.ws(
        "supervisor/api",
        { endpoint: `/jobs/${encodeURIComponent(options.backupJobId)}`, method: "get" },
        remainingBefore,
      );
    } catch (error) {
      if (error instanceof CommissioningError && error.wsErrorCode === "unknown_command") {
        remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupJobId);
        return options.backupJobId;
      }
      if (Date.now() >= options.deadline) {
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Refused ${options.caseId}: backup ${options.backupJobId} did not complete within ${String(options.timeoutMs)}ms`,
        );
      }
      throw error;
    }
    remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupJobId);
    const parsed = supervisorJobSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${options.caseId}: supervisor/api /jobs/${options.backupJobId} returned unexpected shape (requires uuid, done and errors)`,
      );
    }
    if (parsed.data.uuid !== options.backupJobId) {
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${options.caseId}: supervisor job uuid "${parsed.data.uuid}" does not match requested backup_job_id "${options.backupJobId}"`,
      );
    }
    if (parsed.data.errors.length > 0) {
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${options.caseId}: backup job ${options.backupJobId} failed in Supervisor`,
      );
    }
    if (parsed.data.done) {
      const reference = parsed.data.reference ?? undefined;
      if (reference === undefined) {
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Refused ${options.caseId}: backup job ${options.backupJobId} completed without a backup_id reference`,
        );
      }
      return reference;
    }
    const remaining = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupJobId);
    await delay(Math.min(options.pollMs, remaining));
  }
}

export async function waitForBackupCompletion(
  client: LiveClient,
  options: {
    readonly backupId: string;
    readonly agentId: string;
    readonly runStartedAtMs: number;
    readonly requireRowDate?: boolean;
    readonly deadline: number;
    readonly timeoutMs: number;
    readonly pollMs: number;
    readonly caseId: string;
  },
): Promise<void> {
  for (;;) {
    const remainingBefore = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
    let raw: unknown;
    try {
      raw = await client.ws("backup/info", {}, remainingBefore);
    } catch (error) {
      if (Date.now() >= options.deadline) {
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Refused ${options.caseId}: backup ${options.backupId} did not complete within ${String(options.timeoutMs)}ms`,
        );
      }
      throw error;
    }
    remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
    const parsed = backupInfoSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CommissioningError("UPSTREAM_ERROR", `Refused ${options.caseId}: backup/info returned unexpected shape`);
    }
    if (
      parsed.data.state !== "create_backup" &&
      parsed.data.last_action_event?.manager_state === "create_backup" &&
      parsed.data.last_action_event.state === "failed"
    ) {
      const reason = parsed.data.last_action_event.reason;
      const detail = reason !== null && reason !== undefined && reason.length > 0 ? ` (${reason})` : "";
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${options.caseId}: backup ${options.backupId} failed${detail}`,
      );
    }
    const actionCompleted =
      parsed.data.last_action_event?.manager_state !== "create_backup" ||
      parsed.data.last_action_event.state === "completed";
    const entry = parsed.data.backups.find((row) => (row.backup_id ?? row.slug) === options.backupId);
    if (entry !== undefined) {
      if (entry.failed_agent_ids?.includes(options.agentId) === true) {
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Refused ${options.caseId}: backup ${options.backupId} failed on agent "${options.agentId}"`,
        );
      }
      const agentRecord =
        entry.agents !== undefined && Object.prototype.hasOwnProperty.call(entry.agents, options.agentId)
          ? entry.agents[options.agentId]
          : undefined;
      const agentReady = typeof agentRecord === "object" && agentRecord !== null && !Array.isArray(agentRecord);
      const stateReady = parsed.data.state !== "create_backup" && actionCompleted;
      if (agentReady && stateReady && entry.completed !== false) {
        if (entry.date === undefined) {
          if (options.requireRowDate === true) {
            throw new CommissioningError(
              "UPSTREAM_ERROR",
              `Refused ${options.caseId}: backup ${options.backupId} in backup/info is missing date metadata`,
            );
          }
        } else {
          const rowDateMs = Date.parse(entry.date);
          if (!Number.isFinite(rowDateMs)) {
            throw new CommissioningError(
              "UPSTREAM_ERROR",
              `Refused ${options.caseId}: backup ${options.backupId} date "${entry.date}" is not a valid timestamp`,
            );
          }
          if (rowDateMs < options.runStartedAtMs) {
            throw new CommissioningError(
              "UNEXPECTED_STATE_CHANGE",
              `Refused ${options.caseId}: backup ${options.backupId} in backup/info was created at ${entry.date}, before this run started`,
            );
          }
          if (rowDateMs > Date.now()) {
            throw new CommissioningError(
              "UNEXPECTED_STATE_CHANGE",
              `Refused ${options.caseId}: backup ${options.backupId} in backup/info is dated ${entry.date}, which is in the future`,
            );
          }
        }
        return;
      }
    }
    const remaining = remainingBeforeDeadline(options.deadline, options.timeoutMs, options.caseId, options.backupId);
    await delay(Math.min(options.pollMs, remaining));
  }
}

export type RunBackupOptions = {
  readonly runId: string;
  readonly agentId: string;
  readonly runStartedAtMs: number;
  readonly waitTimeoutMs?: number;
  readonly pollMs?: number;
};

export type RunBackup = { readonly backupId: string; readonly deadline: number; readonly timeoutMs: number };

export async function createRunBackup(client: LiveClient, options: RunBackupOptions): Promise<RunBackup> {
  const generated = await client.ws("backup/generate", {
    name: `ha-axi S8 pre-commissioning ${options.runId}`,
    agent_ids: [options.agentId],
    include_homeassistant: true,
  });
  const parsed = backupGenerateSchema.safeParse(generated);
  const backupJobId = parsed.success ? parsed.data.backup_job_id : undefined;
  const legacyBackupId = parsed.success ? (parsed.data.backup_id ?? parsed.data.slug) : undefined;
  if (backupJobId === undefined && legacyBackupId === undefined) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      "Refused pre-write backup: backup/generate did not return a backup_job_id, backup_id or slug",
    );
  }
  const timeoutMs = options.waitTimeoutMs ?? DEFAULT_BACKUP_WAIT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_BACKUP_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  const backupId =
    backupJobId !== undefined
      ? await resolveBackupIdFromJob(client, {
          backupJobId,
          deadline,
          timeoutMs,
          pollMs,
          caseId: "pre-write backup",
        })
      : legacyBackupId;
  if (backupId === undefined) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      "Refused pre-write backup: backup/generate did not yield a backup_id",
    );
  }
  await waitForBackupCompletion(client, {
    backupId,
    agentId: options.agentId,
    runStartedAtMs: options.runStartedAtMs,
    requireRowDate: backupJobId !== undefined,
    deadline,
    timeoutMs,
    pollMs,
    caseId: "pre-write backup",
  });
  return { backupId, deadline, timeoutMs };
}

export async function loadRunBackupFiles(
  client: LiveClient,
  backup: RunBackup,
  options: Pick<RunBackupOptions, "agentId" | "runStartedAtMs">,
): Promise<ReadonlyMap<string, string>> {
  const { backupId, deadline, timeoutMs } = backup;
  const archive = await downloadBackupArchive(client, {
    backupId,
    agentId: options.agentId,
    deadline,
    timeoutMs,
    caseId: "pre-write backup",
  });
  return loadHomeAssistantBackupFiles(archive, {
    expectedBackupId: backupId,
    minCreatedAtMs: options.runStartedAtMs,
    maxCreatedAtMs: Date.now(),
    caseId: "pre-write backup",
  });
}

export async function createAndLoadRunBackup(
  client: LiveClient,
  options: RunBackupOptions,
): Promise<{ readonly backupId: string; readonly files: ReadonlyMap<string, string> }> {
  const backup = await createRunBackup(client, options);
  return { backupId: backup.backupId, files: await loadRunBackupFiles(client, backup, options) };
}

export async function verifyStoredConfigIdsFromBackup(
  client: LiveClient,
  files: ReadonlyMap<string, string>,
  domain: StoredConfigDomain,
  caseId: string,
  pythonBin?: string,
): Promise<BackupStoredConfigSnapshot> {
  const snapshot = inspectStoredCollectionFromFiles(files, domain, caseId, pythonBin);
  await verifyStoredConfigByteIdentical(client, snapshot, caseId, "before write", pythonBin);
  return snapshot;
}
