import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decode } from "@toon-format/toon";
import { z } from "zod";
import { CommissioningError, type AxiCliRunOptions, type LiveClient, type TouchedTarget } from "./harness.ts";

export const stringArraySchema = z.array(z.string());
export const recordArraySchema = z.array(z.record(z.string(), z.unknown()));
export const labelCreateSchema = z.object({ label_id: z.string().min(1) });
export const areaCreateSchema = z.object({ area_id: z.string().min(1) });
export const floorCreateSchema = z.object({ floor_id: z.string().min(1) });
export const helperCreateSchema = z.object({ id: z.string().min(1) });
export const deviceRecordSchema = z.object({ id: z.string(), labels: stringArraySchema.optional() });
export const entityRecordSchema = z.object({
  entity_id: z.string(),
  platform: z.string().optional(),
  unique_id: z.string().optional(),
  labels: stringArraySchema.optional(),
});
export const stateRecordSchema = z.object({
  entity_id: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
export const traceRecordSchema = z.object({ run_id: z.string().min(1) });
export const axiPreviewSchema = z.object({ outcome: z.literal("preview"), confirm: z.string().min(1) });
export const axiVerifiedSchema = z.object({
  outcome: z.literal("executed_verified"),
  details: z.record(z.string(), z.unknown()).optional(),
});
export const axiErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export const axiDashboardGetSchema = z.object({ kind: z.string() });

export const PRE_DISPATCH_REFUSAL_CODES = new Set<string>([
  "ALREADY_EXISTS",
  "WRITE_DISABLED",
  "CONFIRMATION_REQUIRED",
  "CONFIRMATION_MISMATCH",
  "CONFIRMATION_EXPIRED",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "NOT_EDITABLE",
  "STRATEGY_OVERWRITE_REFUSED",
]);

export const HELPER_TYPES = [
  { type: "input_boolean", create: (name: string) => ({ name, icon: "mdi:flask" }), preserved: {} },
  { type: "input_number", create: (name: string) => ({ name, min: 0, max: 10, icon: "mdi:flask" }), preserved: { min: 0, max: 10 } },
  { type: "input_text", create: (name: string) => ({ name, icon: "mdi:flask" }), preserved: {} },
  { type: "input_select", create: (name: string) => ({ name, options: ["a", "b"], icon: "mdi:flask" }), preserved: { options: ["a", "b"] } },
  { type: "input_datetime", create: (name: string) => ({ name, has_date: true, has_time: false, icon: "mdi:flask" }), preserved: { has_date: true, has_time: false } },
  { type: "input_button", create: (name: string) => ({ name, icon: "mdi:flask" }), preserved: {} },
  { type: "counter", create: (name: string) => ({ name, icon: "mdi:flask" }), preserved: {} },
  { type: "timer", create: (name: string) => ({ name, icon: "mdi:flask" }), preserved: {} },
  { type: "schedule", create: (name: string) => ({ name, icon: "mdi:flask" }), preserved: {} },
] as const;

export type HelperType = (typeof HELPER_TYPES)[number]["type"];

export function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : JSON.stringify(value));
}

export function isPreDispatchRefusal(error: unknown): boolean {
  return (
    error instanceof CommissioningError &&
    error.axiErrorCode !== undefined &&
    PRE_DISPATCH_REFUSAL_CODES.has(error.axiErrorCode)
  );
}

export function makeProbeDashboardUrlPath(runId: string): string {
  const slug = runId.replaceAll("_", "-");
  const nonce = randomBytes(4).toString("hex");
  return `ha-axi-probe-${slug}-${nonce}`;
}

export async function expectOkRest(client: LiveClient, method: string, path: string, caseId: string, body?: unknown): Promise<string> {
  const response = await client.rest({
    method,
    path,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status < 200 || response.status > 299) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} ${method} ${path} returned HTTP ${String(response.status)}`);
  }
  return response.text;
}

export async function expectAbsentRest(client: LiveClient, path: string, caseId: string, phase: string): Promise<void> {
  const response = await client.rest({ method: "GET", path });
  if (response.status !== 404) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} expected ${path} absent (${phase}), got HTTP ${String(response.status)}`);
  }
}

export async function readStates(client: LiveClient, caseId: string): Promise<readonly z.infer<typeof stateRecordSchema>[]> {
  const text = await expectOkRest(client, "GET", "/api/states", caseId);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} GET /api/states did not return JSON`);
  }
  const parsed = z.array(stateRecordSchema).safeParse(json);
  if (!parsed.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} GET /api/states returned unexpected shape`);
  }
  return parsed.data;
}

export async function assertAllStoredConfigsHaveIds(
  client: LiveClient,
  domain: "automation" | "scene",
  caseId: string,
): Promise<void> {
  const states = await readStates(client, caseId);
  const missingIds = states
    .filter((row) => row.entity_id.startsWith(`${domain}.`))
    .filter((row) => {
      const id = row.attributes?.["id"];
      return typeof id !== "string" || id.trim().length === 0;
    })
    .map((row) => row.entity_id);
  if (missingIds.length > 0) {
    throw new CommissioningError(
      "UNEXPECTED_STATE_CHANGE",
      `Refused ${caseId}: ${domain} entities without an id (${missingIds.join(", ")}) would be rewritten with generated UUIDs on ${domain} upsert`,
    );
  }
}

export function decodeAxiOutput(stdout: string, caseId: string, step: string): unknown {
  try {
    return decode(stdout);
  } catch {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} ${step} returned non-TOON output: ${stdout.trim()}`);
  }
}

export function parseAxiErrorCode(stdout: string): string | undefined {
  try {
    const parsed = axiErrorSchema.safeParse(decode(stdout));
    return parsed.success ? parsed.data.error.code : undefined;
  } catch {
    return undefined;
  }
}

export async function axiPreview(client: LiveClient, args: readonly string[], caseId: string, input?: string): Promise<string> {
  const result = await client.runAxi(args, { readOnly: true, ...(input === undefined ? {} : { input }) });
  if (result.code !== 0) {
    const axiCode = parseAxiErrorCode(result.stdout);
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `${caseId} preview (${args.join(" ")}) exited ${String(result.code)}: ${result.stdout.trim()} ${result.stderr.trim()}`,
      undefined,
      axiCode,
    );
  }
  const parsed = axiPreviewSchema.safeParse(decodeAxiOutput(result.stdout, caseId, `preview (${args.join(" ")})`));
  if (!parsed.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} preview (${args.join(" ")}) did not return a confirmation digest`);
  }
  return parsed.data.confirm;
}

export async function axiExecuteVerified(
  client: LiveClient,
  args: readonly string[],
  confirm: string,
  caseId: string,
  input?: string,
): Promise<z.infer<typeof axiVerifiedSchema>> {
  const fullArgs = [...args, "--execute", "--confirm", confirm];
  const result = await client.runAxi(fullArgs, input === undefined ? undefined : { input });
  if (result.code !== 0) {
    const axiCode = parseAxiErrorCode(result.stdout);
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `${caseId} execute (${args.join(" ")}) exited ${String(result.code)}: ${result.stdout.trim()} ${result.stderr.trim()}`,
      undefined,
      axiCode,
    );
  }
  const parsed = axiVerifiedSchema.safeParse(decodeAxiOutput(result.stdout, caseId, `execute (${args.join(" ")})`));
  if (!parsed.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} execute (${args.join(" ")}) did not report executed_verified`);
  }
  return parsed.data;
}

export async function axiExpectError(
  client: LiveClient,
  args: readonly string[],
  expectedCode: string,
  caseId: string,
  input?: string,
  options?: { readonly readOnly?: boolean },
): Promise<void> {
  const runOptions: AxiCliRunOptions | undefined =
    input === undefined && options?.readOnly !== true
      ? undefined
      : {
          ...(input === undefined ? {} : { input }),
          ...(options?.readOnly === true ? { readOnly: true } : {}),
        };
  const result = await client.runAxi(args, runOptions);
  if (result.code === 0) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} expected ${expectedCode} from ${args.join(" ")}, but command succeeded`);
  }
  const parsed = axiErrorSchema.safeParse(decodeAxiOutput(result.stdout, caseId, `error (${args.join(" ")})`));
  if (!parsed.success || parsed.data.error.code !== expectedCode) {
    const actual = parsed.success ? parsed.data.error.code : result.stdout.trim() || result.stderr.trim();
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} expected ${expectedCode} from ${args.join(" ")}, got ${actual}`);
  }
}

export function registryNameTarget(kind: "label" | "area" | "floor", name: string): TouchedTarget {
  return {
    kind: "custom",
    id: `${kind}:${name}`,
    read: async (client) => {
      const rows = await client.readRegistry(kind);
      return rows.find((row) => row["name"] === name) ?? null;
    },
  };
}

export function helperMatches(row: Readonly<Record<string, unknown>>, names: readonly string[], id?: string): boolean {
  const rowId = typeof row["id"] === "string" ? row["id"] : undefined;
  const rowName = typeof row["name"] === "string" ? row["name"] : undefined;
  if (id !== undefined && rowId === id) return true;
  if (rowName !== undefined && names.includes(rowName)) return true;
  if (rowId !== undefined && names.includes(rowId)) return true;
  return false;
}

export function recordKey(row: Readonly<Record<string, unknown>>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string") return value;
  }
  return "";
}

export function helperTarget(type: HelperType, names: readonly string[]): TouchedTarget {
  const candidateEntityIds = new Set(names.map((name) => `${type}.${name}`));
  return {
    kind: "custom",
    id: `helper:${type}:${names[0] ?? ""}`,
    read: async (client) => {
      const raw = await client.ws(`${type}/list`);
      const rows = recordArraySchema
        .parse(raw)
        .filter((row) => helperMatches(row, names))
        .sort((left, right) => recordKey(left, ["id", "name"]).localeCompare(recordKey(right, ["id", "name"])));
      const entities = (await client.readRegistry("entity"))
        .filter((row) => {
          const entityId = typeof row["entity_id"] === "string" ? row["entity_id"] : "";
          const platform = typeof row["platform"] === "string" ? row["platform"] : "";
          const uniqueId = typeof row["unique_id"] === "string" ? row["unique_id"] : "";
          return candidateEntityIds.has(entityId) || (platform === type && names.includes(uniqueId));
        })
        .sort((left, right) => recordKey(left, ["entity_id", "unique_id"]).localeCompare(recordKey(right, ["entity_id", "unique_id"])));
      return { rows, entities };
    },
  };
}

export function canonicalDashboardId(urlPath: string): string {
  return urlPath.replaceAll("-", "_");
}

export function dashboardPathVariants(urlPath: string, extraPath?: string): readonly string[] {
  const paths = new Set<string>([urlPath, canonicalDashboardId(urlPath)]);
  if (extraPath !== undefined && extraPath.length > 0) paths.add(extraPath);
  return [...paths].sort();
}

export function matchesDashboardRow(row: Readonly<Record<string, unknown>>, urlPath: string, createdId?: string, createdUrlPath?: string): boolean {
  const canonical = canonicalDashboardId(urlPath);
  const rowId = typeof row["id"] === "string" ? row["id"] : undefined;
  const rowPath = typeof row["url_path"] === "string" ? row["url_path"] : undefined;
  if (rowId === canonical || (createdId !== undefined && rowId === createdId)) return true;
  if (rowPath === urlPath || rowPath === canonical || (createdUrlPath !== undefined && rowPath === createdUrlPath)) return true;
  return false;
}

export async function readDashboardConfig(client: LiveClient, urlPath: string): Promise<unknown> {
  try {
    return await client.ws("lovelace/config", { url_path: urlPath });
  } catch (error) {
    if (error instanceof CommissioningError && (error.wsErrorCode === "config_not_found" || error.wsErrorCode === "not_found")) {
      return null;
    }
    throw error;
  }
}

export function dashboardTarget(urlPath: string): TouchedTarget {
  return {
    kind: "custom",
    id: `dashboard:${urlPath}`,
    read: async (client) => {
      const raw = await client.ws("lovelace/dashboards/list");
      const rows = recordArraySchema
        .parse(raw)
        .filter((row) => matchesDashboardRow(row, urlPath))
        .sort((left, right) => recordKey(left, ["id", "url_path"]).localeCompare(recordKey(right, ["id", "url_path"])));
      const registeredConfigs: Record<string, unknown> = {};
      for (const path of dashboardPathVariants(urlPath)) {
        registeredConfigs[path] = await readDashboardConfig(client, path);
      }
      return { rows, registeredConfigs };
    },
  };
}

export function restResourceTarget(id: string, path: string): TouchedTarget {
  return {
    kind: "custom",
    id,
    read: async (client) => {
      const response = await client.rest({ method: "GET", path });
      return response.status === 404 ? null : response.text;
    },
  };
}

export async function expectRegistryNameAbsent(
  client: LiveClient,
  kind: "label" | "area" | "floor",
  name: string,
  caseId: string,
  phase: string,
  id?: string,
): Promise<void> {
  const rows = await client.readRegistry(kind);
  const idKey = `${kind}_id`;
  if (rows.some((row) => row["name"] === name || (id !== undefined && row[idKey] === id))) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} ${kind} ${name} is present (${phase})`);
  }
}

export async function expectEntityAbsent(
  client: LiveClient,
  entityIds: readonly string[],
  caseId: string,
  phase: string,
  identity?: { readonly platform: string; readonly uniqueIds: readonly string[] },
): Promise<void> {
  const targetSet = new Set(entityIds.filter((id) => id.length > 0));
  const uniqueSet = new Set((identity?.uniqueIds ?? []).filter((id) => id.length > 0));
  const rows = await client.readRegistry("entity");
  for (const row of rows) {
    const entityId = typeof row["entity_id"] === "string" ? row["entity_id"] : "";
    if (targetSet.has(entityId)) {
      throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} entity registry entry ${entityId} is present (${phase})`);
    }
    if (
      identity !== undefined &&
      row["platform"] === identity.platform &&
      typeof row["unique_id"] === "string" &&
      uniqueSet.has(row["unique_id"])
    ) {
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `${caseId} entity registry entry for ${identity.platform} unique_id ${row["unique_id"]} (${entityId}) is present (${phase})`,
      );
    }
  }
  const states = await readStates(client, caseId);
  for (const state of states) {
    if (targetSet.has(state.entity_id)) {
      throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} runtime state ${state.entity_id} is present (${phase})`);
    }
  }
}

export async function expectHelperIdentitiesAbsent(
  client: LiveClient,
  type: HelperType,
  names: readonly string[],
  caseId: string,
  phase: string,
  options?: { readonly id?: string; readonly extraEntityIds?: readonly string[] },
): Promise<void> {
  const rows = recordArraySchema.parse(await client.ws(`${type}/list`));
  if (rows.some((row) => helperMatches(row, names, options?.id))) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} helper ${type} ${names[0] ?? options?.id ?? ""} is present (${phase})`);
  }
  const candidateEntityIds = new Set<string>(options?.extraEntityIds ?? []);
  const uniqueIds = new Set<string>(names);
  for (const name of names) candidateEntityIds.add(`${type}.${name}`);
  if (options?.id !== undefined) {
    candidateEntityIds.add(`${type}.${options.id}`);
    uniqueIds.add(options.id);
  }
  await expectEntityAbsent(client, [...candidateEntityIds], caseId, phase, {
    platform: type,
    uniqueIds: [...uniqueIds],
  });
}

export async function resolveHelperEntityId(
  client: LiveClient,
  type: HelperType,
  helperId: string,
  caseId: string,
): Promise<string> {
  const rows = await client.readRegistry("entity");
  const found = rows.find((row) => row["platform"] === type && row["unique_id"] === helperId);
  const parsed = entityRecordSchema.safeParse(found);
  if (!parsed.success) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `${caseId} could not resolve entity registry entry for ${type} unique_id ${helperId}`,
    );
  }
  return parsed.data.entity_id;
}

export async function assertHelperUpdateReadback(
  client: LiveClient,
  type: HelperType,
  helperId: string,
  expectedName: string,
  preservedFields: Readonly<Record<string, unknown>>,
  caseId: string,
): Promise<void> {
  const rows = recordArraySchema.parse(await client.ws(`${type}/list`));
  const found = rows.find((row) => row["id"] === helperId);
  if (found === undefined) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} updated ${type} ${helperId} was not found on readback`);
  }
  if (found["name"] !== expectedName) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} updated ${type} ${helperId} name did not match readback`);
  }
  if (found["icon"] !== undefined && found["icon"] !== null) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} updated ${type} ${helperId} icon was not cleared on readback`);
  }
  for (const [field, expected] of Object.entries(preservedFields)) {
    if (!isDeepStrictEqual(found[field], expected)) {
      throw new CommissioningError("UPSTREAM_ERROR", `${caseId} updated ${type} ${helperId} field ${field} was not preserved on readback`);
    }
  }
}

export async function expectDashboardAbsent(
  client: LiveClient,
  urlPath: string,
  caseId: string,
  phase: string,
  createdId?: string,
  createdUrlPath?: string,
): Promise<void> {
  const rows = recordArraySchema.parse(await client.ws("lovelace/dashboards/list"));
  if (rows.some((row) => matchesDashboardRow(row, urlPath, createdId, createdUrlPath))) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} dashboard ${urlPath} is registered (${phase})`);
  }
  for (const path of dashboardPathVariants(urlPath, createdUrlPath)) {
    const config = await readDashboardConfig(client, path);
    if (config !== null) {
      throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} registered dashboard config for ${path} is still served (${phase})`);
    }
  }
}

export async function runDeviceLabelProbe(client: LiveClient, deviceId: string | undefined, probeName: string): Promise<void> {
  await expectRegistryNameAbsent(client, "label", probeName, "P-017D", "before create");

  const devices = await client.readRegistry("device");
  const rawDevice = devices.find((row) => row["id"] === deviceId);
  const device = deviceRecordSchema.safeParse(rawDevice);
  if (!device.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `P-017D disposable device ${deviceId ?? "(unset)"} was not found`);
  }
  const originalLabels = device.data.labels ?? [];
  const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeName }));
  let primaryError: Error | undefined;
  let cleanupError: Error | undefined;
  try {
    const nextLabels = originalLabels.includes(created.label_id) ? originalLabels : [...originalLabels, created.label_id];
    await client.updateDeviceRegistry(deviceId, { labels: nextLabels }, "P-017D");

    const devicesAfterAssign = await client.readRegistry("device");
    const assigned = deviceRecordSchema.safeParse(devicesAfterAssign.find((row) => row["id"] === deviceId));
    if (!assigned.success || !(assigned.data.labels ?? []).includes(created.label_id)) {
      throw new CommissioningError("UPSTREAM_ERROR", `P-017D label assignment to ${deviceId ?? "(unset)"} did not take effect on readback`);
    }
  } catch (error) {
    primaryError = toError(error);
  } finally {
    try {
      await client.updateDeviceRegistry(deviceId, { labels: [...originalLabels] }, "P-017D");
    } catch (error) {
      cleanupError = toError(error);
    }
    try {
      await client.ws("config/label_registry/delete", { label_id: created.label_id });
    } catch (error) {
      if (cleanupError === undefined) cleanupError = toError(error);
    }
  }
  if (primaryError !== undefined) throw primaryError;
  if (cleanupError !== undefined) throw cleanupError;

  const labelsAfterDelete = await client.readRegistry("label");
  if (labelsAfterDelete.some((row) => row["label_id"] === created.label_id || row["name"] === probeName)) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `P-017D probe label ${probeName} remained present after delete`);
  }
}

export async function runEntityRegistryProbe(client: LiveClient, helperName: string, labelName: string): Promise<void> {
  const expectedEntityId = `input_boolean.${helperName}`;
  const expectedRenamedEntityId = `${expectedEntityId}_renamed`;
  await expectHelperIdentitiesAbsent(client, "input_boolean", [helperName], "AC-018", "before create", {
    extraEntityIds: [expectedEntityId, expectedRenamedEntityId],
  });
  await expectRegistryNameAbsent(client, "label", labelName, "AC-018", "before create");

  const helper = helperCreateSchema.parse(await client.ws("input_boolean/create", { name: helperName }));
  let entityId = `input_boolean.${helper.id}`;
  let renamedEntityId = `${entityId}_renamed`;
  let labelId: string | undefined;
  let primaryError: Error | undefined;
  let cleanupError: Error | undefined;
  try {
    entityId = await resolveHelperEntityId(client, "input_boolean", helper.id, "AC-018");
    renamedEntityId = `${entityId}_renamed`;
    await expectEntityAbsent(client, [renamedEntityId], "AC-018", "before rename");
    const label = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: labelName }));
    labelId = label.label_id;

    await client.ws("config/entity_registry/update", { entity_id: entityId, labels: [labelId] });
    const afterLabel = await client.readRegistry("entity");
    const labeled = entityRecordSchema.safeParse(afterLabel.find((row) => row["entity_id"] === entityId));
    if (!labeled.success || !(labeled.data.labels ?? []).includes(labelId)) {
      throw new CommissioningError("UPSTREAM_ERROR", `P-017E entity label assignment on ${entityId} did not take effect on readback`);
    }

    await client.ws("config/entity_registry/update", { entity_id: entityId, labels: [], new_entity_id: renamedEntityId });
    const afterRename = await client.readRegistry("entity");
    const renamed = entityRecordSchema.safeParse(afterRename.find((row) => row["entity_id"] === renamedEntityId));
    if (!renamed.success) {
      throw new CommissioningError("UPSTREAM_ERROR", `P-017E entity rename to ${renamedEntityId} did not take effect on readback`);
    }
  } catch (error) {
    primaryError = toError(error);
  } finally {
    try {
      await client.ws("input_boolean/delete", { input_boolean_id: helper.id });
    } catch (error) {
      cleanupError = toError(error);
    }
    if (labelId !== undefined) {
      try {
        await client.ws("config/label_registry/delete", { label_id: labelId });
      } catch (error) {
        if (cleanupError === undefined) cleanupError = toError(error);
      }
    }
  }
  if (primaryError !== undefined) throw primaryError;
  if (cleanupError !== undefined) throw cleanupError;

  await expectHelperIdentitiesAbsent(client, "input_boolean", [helperName], "AC-018", "after delete", {
    id: helper.id,
    extraEntityIds: [expectedEntityId, expectedRenamedEntityId, entityId, renamedEntityId],
  });
  await expectRegistryNameAbsent(client, "label", labelName, "AC-018", "after delete", labelId);
}
