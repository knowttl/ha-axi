import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { CommissioningError, type CommissioningConfig, type LiveClient } from "./harness.ts";

const backupMetadataSchema = z.object({
  protected: z.boolean().optional(),
});

function isGzip(buffer: Buffer): boolean {
  return buffer.byteLength >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

function readOctal(buffer: Buffer, start: number, length: number): number {
  const raw = buffer.subarray(start, start + length).toString("ascii").replace(/\0.*$/, "").trim();
  if (raw.length === 0) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new CommissioningError("UPSTREAM_ERROR", `Invalid tar header octal value: ${raw}`);
  }
  return parsed;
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

export function parseTar(buffer: Buffer): ReadonlyMap<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  let pendingLongName: string | undefined;
  let pendingPaxPath: string | undefined;

  while (offset + 512 <= buffer.byteLength) {
    if (isZeroBlock(buffer, offset)) break;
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
  return entries;
}

function normalizeTarPath(raw: string): string {
  return raw.replace(/^\.\//, "").replace(/^\/+/, "");
}

function normalizeConfigPath(raw: string): string {
  const normalized = normalizeTarPath(raw);
  return normalized.startsWith("data/") ? normalized.slice("data/".length) : normalized;
}

export function loadHomeAssistantBackupFiles(archive: Buffer): ReadonlyMap<string, string> {
  const topBuffer = isGzip(archive) ? gunzipSync(archive) : archive;
  const topEntries = parseTar(topBuffer);

  const backupJsonRaw = topEntries.get("backup.json");
  if (backupJsonRaw !== undefined) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(backupJsonRaw.toString("utf8"));
    } catch {
      throw new CommissioningError("UPSTREAM_ERROR", "Backup archive backup.json is not valid JSON");
    }
    const meta = backupMetadataSchema.safeParse(parsedJson);
    if (meta.success && meta.data.protected === true) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        "Refused: pre-write backup archive is encrypted and cannot be inspected read-only",
      );
    }
  }

  const innerRaw = topEntries.get("homeassistant.tar.gz") ?? topEntries.get("homeassistant.tar");
  const targetEntries =
    innerRaw !== undefined ? parseTar(isGzip(innerRaw) ? gunzipSync(innerRaw) : innerRaw) : topEntries;

  const files = new Map<string, string>();
  for (const [key, value] of targetEntries) {
    files.set(normalizeConfigPath(key), value.toString("utf8"));
  }
  return files;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count += 1;
  return count;
}

function isNonEmptyIdScalar(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "null" || trimmed === "~" || trimmed === '""' || trimmed === "''") {
    return false;
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim().length > 0;
  }
  return true;
}

function startsBlockScalar(value: string): boolean {
  const trimmed = value.trim();
  return /^[|>][+-]?\d*$/.test(trimmed);
}

function parseJsonItemIds(
  parsed: unknown,
  domain: "automation" | "scene",
  filePath: string,
  caseId: string,
  singleItem: boolean,
): void {
  let items: readonly unknown[];
  if (singleItem) {
    items = [parsed];
  } else {
    const parsedList = z.array(z.unknown()).safeParse(parsed);
    if (!parsedList.success) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} file ${filePath} is not a list`,
      );
    }
    items = parsedList.data;
  }
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} in ${filePath} (entry #${String(i + 1)}) is not a mapping`,
      );
    }
    const record = z.record(z.string(), z.unknown()).parse(entry);
    const id = record["id"];
    const valid = (typeof id === "string" && id.trim().length > 0) || (typeof id === "number" && Number.isFinite(id));
    if (!valid) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} in ${filePath} (entry #${String(i + 1)}) lacks an id; upsert would rewrite it with a generated UUID`,
      );
    }
  }
}

function checkYamlMappingHasId(lines: readonly string[], baseIndent: number): boolean {
  let blockScalarIndent: number | undefined;
  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, "");
    if (cleaned.trim().length === 0) continue;
    const indent = leadingSpaces(cleaned);
    if (blockScalarIndent !== undefined) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = undefined;
    }
    if (indent !== baseIndent) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(cleaned.slice(indent));
    if (match === null) continue;
    const key = match[1] ?? "";
    const rest = match[2] ?? "";
    if (startsBlockScalar(rest)) {
      blockScalarIndent = indent;
      continue;
    }
    if (key === "id" && isNonEmptyIdScalar(rest)) {
      return true;
    }
  }
  return false;
}

export function verifyYamlCollectionHasIds(
  content: string,
  domain: "automation" | "scene",
  filePath: string,
  caseId: string,
  singleItem = false,
): void {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const meaningful = lines
    .map((line) => stripYamlComment(line).replace(/\s+$/, ""))
    .filter((line) => line.trim().length > 0 && line.trim() !== "---" && line.trim() !== "...");

  if (meaningful.length === 0) return;

  const trimmedAll = meaningful.join("\n").trim();
  if (trimmedAll === "[]" || trimmedAll === "null" || trimmedAll === "~") return;
  if (trimmedAll.startsWith("[") || trimmedAll.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmedAll);
    } catch {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} file ${filePath} uses flow YAML that could not be verified`,
      );
    }
    parseJsonItemIds(parsed, domain, filePath, caseId, singleItem);
    return;
  }

  if (singleItem) {
    const firstIndent = leadingSpaces(meaningful[0] ?? "");
    if (!checkYamlMappingHasId(meaningful, firstIndent)) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} in ${filePath} lacks an id; upsert would rewrite it with a generated UUID`,
      );
    }
    return;
  }

  const listIndent = leadingSpaces(meaningful[0] ?? "");
  const items: string[][] = [];
  let current: string[] | undefined;
  let blockScalarIndent: number | undefined;

  for (const line of meaningful) {
    const indent = leadingSpaces(line);
    if (blockScalarIndent !== undefined) {
      if (indent > blockScalarIndent) {
        current?.push(line);
        continue;
      }
      blockScalarIndent = undefined;
    }
    const body = line.slice(indent);
    if (indent === listIndent && (body === "-" || body.startsWith("- "))) {
      current = [line];
      items.push(current);
      const afterDash = body.slice(1).trim();
      const keyMatch = /^[A-Za-z0-9_-]+\s*:(.*)$/.exec(afterDash);
      if (keyMatch !== null && startsBlockScalar(keyMatch[1] ?? "")) {
        blockScalarIndent = indent + 2;
      }
      continue;
    }
    if (current === undefined) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} file ${filePath} is not a verifiable YAML list`,
      );
    }
    current.push(line);
    const keyMatch = /^[A-Za-z0-9_-]+\s*:(.*)$/.exec(body);
    if (keyMatch !== null && startsBlockScalar(keyMatch[1] ?? "")) {
      blockScalarIndent = indent;
    }
  }

  for (let i = 0; i < items.length; i += 1) {
    const itemLines = items[i] ?? [];
    const first = itemLines[0] ?? "";
    const afterDash = first.slice(listIndent + 1);
    const normalizedLines: string[] = [];
    let itemIndent: number | undefined;
    if (afterDash.trim().length > 0) {
      const innerOffset = listIndent + 1 + leadingSpaces(afterDash);
      itemIndent = innerOffset;
      normalizedLines.push(`${" ".repeat(innerOffset)}${afterDash.trimStart()}`);
    }
    for (let j = 1; j < itemLines.length; j += 1) {
      const next = itemLines[j] ?? "";
      if (itemIndent === undefined) itemIndent = leadingSpaces(next);
      normalizedLines.push(next);
    }
    const effectiveIndent = itemIndent ?? listIndent + 2;
    if (!checkYamlMappingHasId(normalizedLines, effectiveIndent)) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: stored ${domain} in ${filePath} (entry #${String(i + 1)}) lacks an id; upsert would rewrite it with a generated UUID`,
      );
    }
  }
}

type IncludeTarget =
  | { readonly kind: "list_file"; readonly path: string }
  | { readonly kind: "dir_merge_list"; readonly dir: string }
  | { readonly kind: "dir_list"; readonly dir: string }
  | { readonly kind: "inline"; readonly content: string };

function parseDomainSourcesFromConfiguration(
  configurationYaml: string,
  domain: "automation" | "scene",
  caseId: string,
): readonly IncludeTarget[] {
  const lines = configurationYaml.replaceAll("\r\n", "\n").split("\n");
  const targets: IncludeTarget[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripYamlComment(lines[i] ?? "").replace(/\s+$/, "");
    if (cleaned.trim().length === 0 || leadingSpaces(cleaned) !== 0) continue;
    const keyMatch = /^([A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+)?)\s*:(.*)$/.exec(cleaned);
    if (keyMatch === null) continue;
    const rawKey = keyMatch[1] ?? "";
    const rest = (keyMatch[2] ?? "").trim();
    if (rawKey !== domain && !rawKey.startsWith(`${domain} `)) continue;

    if (rest.startsWith("!include ")) {
      targets.push({ kind: "list_file", path: normalizeConfigPath(rest.slice("!include ".length).trim()) });
      continue;
    }
    if (rest.startsWith("!include_dir_merge_list ")) {
      targets.push({ kind: "dir_merge_list", dir: normalizeConfigPath(rest.slice("!include_dir_merge_list ".length).trim()).replace(/\/+$/, "") });
      continue;
    }
    if (rest.startsWith("!include_dir_list ")) {
      targets.push({ kind: "dir_list", dir: normalizeConfigPath(rest.slice("!include_dir_list ".length).trim()).replace(/\/+$/, "") });
      continue;
    }
    if (rest.startsWith("!")) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Refused ${caseId}: configuration.yaml uses unsupported include directive "${rest}" for ${rawKey}`,
      );
    }
    if (rest.length > 0) {
      targets.push({ kind: "inline", content: rest });
      continue;
    }

    const blockLines: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const nextRaw = lines[j] ?? "";
      const nextClean = stripYamlComment(nextRaw).replace(/\s+$/, "");
      if (nextClean.trim().length > 0 && leadingSpaces(nextClean) === 0) break;
      blockLines.push(nextRaw);
      j += 1;
    }
    i = j - 1;
    targets.push({ kind: "inline", content: blockLines.join("\n") });
  }

  return targets;
}

export function inspectStoredCollectionIds(
  files: ReadonlyMap<string, string>,
  domain: "automation" | "scene",
  caseId: string,
): void {
  const defaultFile = `${domain}s.yaml`;
  const configYaml = files.get("configuration.yaml");
  const sources = configYaml !== undefined ? parseDomainSourcesFromConfiguration(configYaml, domain, caseId) : [];

  const inspectedFiles = new Set<string>();
  for (const source of sources) {
    if (source.kind === "inline") {
      verifyYamlCollectionHasIds(source.content, domain, `configuration.yaml (${domain})`, caseId);
      continue;
    }
    if (source.kind === "list_file") {
      inspectedFiles.add(source.path);
      const content = files.get(source.path);
      if (content === undefined) {
        throw new CommissioningError(
          "UNEXPECTED_STATE_CHANGE",
          `Refused ${caseId}: configuration.yaml references ${source.path} for ${domain}, but it was not found in the backup archive`,
        );
      }
      verifyYamlCollectionHasIds(content, domain, source.path, caseId);
      continue;
    }
    const prefix = `${source.dir}/`;
    const matched = [...files.keys()].filter((key) => key.startsWith(prefix) && (key.endsWith(".yaml") || key.endsWith(".yml"))).sort();
    for (const filePath of matched) {
      inspectedFiles.add(filePath);
      const content = files.get(filePath) ?? "";
      verifyYamlCollectionHasIds(content, domain, filePath, caseId, source.kind === "dir_list");
    }
  }

  if (!inspectedFiles.has(defaultFile)) {
    const defaultContent = files.get(defaultFile);
    if (defaultContent !== undefined) {
      verifyYamlCollectionHasIds(defaultContent, domain, defaultFile, caseId);
    }
  }
}

export async function verifyStoredConfigIdsFromBackup(
  client: LiveClient,
  config: CommissioningConfig,
  domain: "automation" | "scene",
  caseId: string,
): Promise<void> {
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
    const path = `/api/backup/download/${encodeURIComponent(config.backupId)}?agent_id=${encodeURIComponent(agentId)}`;
    const response = await client.rest({ method: "GET", path });
    if (response.status < 200 || response.status > 299) {
      throw new CommissioningError(
        "UPSTREAM_ERROR",
        `Refused ${caseId}: authenticated backup download ${path} returned HTTP ${String(response.status)}`,
      );
    }
    archive = response.body;
  } else {
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Refused ${caseId}: stored ${domain} config cannot be inspected read-only without backupId or backupArchivePath`,
    );
  }

  const files = loadHomeAssistantBackupFiles(archive);
  inspectStoredCollectionIds(files, domain, caseId);
}
