import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { CommissioningError, type CommissioningConfig, type LiveClient } from "./harness.ts";

export type StoredConfigDomain = "automation" | "scene" | "script";

export type BackupStoredConfigSnapshot = {
  readonly domain: StoredConfigDomain;
  readonly targetFile: string;
  readonly entryIds: readonly string[];
  readonly storedText: string;
};

const HA_YAML_SCRIPT = fileURLToPath(new URL("./ha_yaml.py", import.meta.url));
const DOWNLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY_MS = 25;

const ALLOWED_BACKUP_CONTENT_TYPES = new Set([
  "application/x-tar",
  "application/tar",
  "application/gzip",
  "application/x-gzip",
  "application/octet-stream",
]);

const backupMetadataSchema = z.object({
  slug: z.string().min(1).optional(),
  backup_id: z.string().min(1).optional(),
  date: z.string().min(1),
  protected: z.boolean().optional(),
});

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
  if (buffer.byteLength < 512) {
    throw new CommissioningError("UPSTREAM_ERROR", "Backup archive is too small to be a valid tar archive");
  }
  const entries = new Map<string, Buffer>();
  let offset = 0;
  let pendingLongName: string | undefined;
  let pendingPaxPath: string | undefined;

  while (offset + 512 <= buffer.byteLength) {
    if (isZeroBlock(buffer, offset)) break;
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
  if (entries.size === 0) {
    throw new CommissioningError("UPSTREAM_ERROR", "Backup tar archive contained no file entries");
  }
  return entries;
}

export type BackupValidationOptions = {
  readonly expectedBackupId?: string;
  readonly minCreatedAtMs?: number;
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
      `Refused ${label}: backup archive ID "${archiveBackupId}" does not match configured backupId "${options.expectedBackupId}"`,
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

function runHaYamlPython(payload: Readonly<Record<string, unknown>>, caseId: string): unknown {
  let stdout: string;
  try {
    stdout = execFileSync("python3", [HA_YAML_SCRIPT], {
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

export function dumpHaYaml(data: unknown, caseId = "YAML dump"): string {
  const raw = runHaYamlPython({ mode: "dump", data }, caseId);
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
): BackupStoredConfigSnapshot {
  const filesRecord: Record<string, string> = {};
  for (const [key, value] of files) {
    filesRecord[key] = value;
  }
  const raw = runHaYamlPython({ mode: "inspect", files: filesRecord, domain, caseId }, caseId);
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

async function downloadBackupArchive(client: LiveClient, backupId: string, agentId: string, caseId: string): Promise<Buffer> {
  const path = `/api/backup/download/${encodeURIComponent(backupId)}?agent_id=${encodeURIComponent(agentId)}`;
  let lastStatus = 0;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await client.rest({ method: "GET", path });
      lastStatus = response.status;
      if (response.status >= 200 && response.status <= 299) {
        assertBackupContentType(response.contentType, path, caseId);
        return response.body;
      }
      if ((response.status === 404 || response.status >= 500) && attempt < DOWNLOAD_MAX_ATTEMPTS) {
        await delay(DOWNLOAD_RETRY_DELAY_MS * attempt);
        continue;
      }
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${caseId}: authenticated backup download ${path} returned HTTP ${String(response.status)}`,
      );
    } catch (error) {
      if (error instanceof CommissioningError) throw error;
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < DOWNLOAD_MAX_ATTEMPTS) {
        await delay(DOWNLOAD_RETRY_DELAY_MS * attempt);
        continue;
      }
    }
  }
  const detail = lastError !== undefined ? lastError.message : `HTTP ${String(lastStatus)}`;
  throw new CommissioningError("UPSTREAM_ERROR", `Refused ${caseId}: authenticated backup download ${path} failed (${detail})`);
}

export async function verifyStoredConfigByteIdentical(
  client: LiveClient,
  snapshot: BackupStoredConfigSnapshot,
  caseId: string,
  phase: string,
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
    const dumped = dumpHaYaml(entries, caseId);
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
  const dumped = dumpHaYaml(entries, caseId);
  if (dumped !== snapshot.storedText) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${caseId} (${phase}): ${snapshot.targetFile} content reported by API does not match pre-write backup byte-for-byte`,
    );
  }
}

export async function verifyStoredConfigIdsFromBackup(
  client: LiveClient,
  config: CommissioningConfig,
  domain: StoredConfigDomain,
  caseId: string,
): Promise<BackupStoredConfigSnapshot> {
  if (config.runStartedAt === undefined) {
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Refused ${caseId}: runStartedAt is required to verify that the pre-write backup was created after this run started`,
    );
  }
  const minCreatedAtMs = Date.parse(config.runStartedAt);
  if (!Number.isFinite(minCreatedAtMs)) {
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Refused ${caseId}: runStartedAt "${config.runStartedAt}" is not a valid ISO-8601 timestamp`,
    );
  }

  let archive: Buffer;
  if (config.backupArchivePath !== undefined) {
    try {
      archive = readFileSync(config.backupArchivePath);
    } catch {
      throw new CommissioningError(
        "INVALID_CONFIG",
        `Refused ${caseId}: could not read configured backupArchivePath ${config.backupArchivePath}`,
      );
    }
  } else if (config.backupId !== undefined) {
    const agentId = config.backupAgentId ?? "backup.local";
    archive = await downloadBackupArchive(client, config.backupId, agentId, caseId);
  } else {
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Refused ${caseId}: stored ${domain} config cannot be inspected read-only without backupId or backupArchivePath`,
    );
  }

  const files = loadHomeAssistantBackupFiles(archive, {
    ...(config.backupId === undefined ? {} : { expectedBackupId: config.backupId }),
    minCreatedAtMs,
    caseId,
  });
  const snapshot = inspectStoredCollectionFromFiles(files, domain, caseId);
  await verifyStoredConfigByteIdentical(client, snapshot, caseId, "before write");
  return snapshot;
}
