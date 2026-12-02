import { z } from "zod";
import { CommissioningError } from "./errors.ts";
import type { CommissioningClient } from "./transport.ts";

export const EXCLUDED_MANAGED_FIELDS: ReadonlySet<string> = new Set(["modified_at"]);

const notificationSchema = z.looseObject({
  notification_id: z.string(),
});
const notificationListSchema = z.array(notificationSchema);
const recordListSchema = z.array(z.record(z.string(), z.unknown()));

export type NotificationRecord = z.infer<typeof notificationSchema>;

export type TargetSpec =
  | { readonly kind: "device"; readonly deviceId: string }
  | { readonly kind: "entity_registry"; readonly entityId: string }
  | { readonly kind: "state"; readonly entityId: string }
  | { readonly kind: "ws_list"; readonly command: string; readonly sortBy?: string }
  | { readonly kind: "ws_item"; readonly command: string; readonly idKey: string; readonly idValue: string };

export type TrackedTarget = {
  readonly key: string;
  readonly spec: TargetSpec;
  readonly value: unknown;
};

export type BaselineSnapshot = {
  readonly notifications: readonly NotificationRecord[];
  readonly targets: readonly TrackedTarget[];
};

export function normalizeForRestore(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForRestore(item));
  }
  if (typeof value === "object" && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (EXCLUDED_MANAGED_FIELDS.has(key)) continue;
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (entry !== undefined && entry.enumerable) {
        sorted[key] = normalizeForRestore(entry.value);
      }
    }
    return sorted;
  }
  if (typeof value === "number" && Object.is(value, -0)) return 0;
  return value;
}

export function canonicalForRestore(value: unknown): string {
  return JSON.stringify(normalizeForRestore(value));
}

export function equalForRestore(before: unknown, after: unknown): boolean {
  return canonicalForRestore(before) === canonicalForRestore(after);
}

export function targetKey(spec: TargetSpec): string {
  switch (spec.kind) {
    case "device":
      return `device:${spec.deviceId}`;
    case "entity_registry":
      return `entity_registry:${spec.entityId}`;
    case "state":
      return `state:${spec.entityId}`;
    case "ws_list":
      return `ws_list:${spec.command}`;
    case "ws_item":
      return `ws_item:${spec.command}:${spec.idKey}=${spec.idValue}`;
  }
}

export async function readNotifications(client: CommissioningClient): Promise<readonly NotificationRecord[]> {
  const raw = await client.ws("persistent_notification/get");
  const parsed = notificationListSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CommissioningError("TRANSPORT_ERROR", "persistent_notification/get returned an unexpected payload");
  }
  return [...parsed.data].sort((left, right) => left.notification_id.localeCompare(right.notification_id));
}

async function readWsRecords(client: CommissioningClient, command: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const raw = await client.ws(command);
  const parsed = recordListSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CommissioningError("TRANSPORT_ERROR", `WebSocket command ${command} did not return a list of objects`);
  }
  return parsed.data;
}

function sortRecords(records: readonly Readonly<Record<string, unknown>>[], sortBy: string | undefined): readonly Readonly<Record<string, unknown>>[] {
  if (sortBy === undefined) return records;
  return [...records].sort((left, right) => {
    const leftVal = typeof left[sortBy] === "string" ? left[sortBy] : canonicalForRestore(left[sortBy]);
    const rightVal = typeof right[sortBy] === "string" ? right[sortBy] : canonicalForRestore(right[sortBy]);
    return leftVal.localeCompare(rightVal);
  });
}

export async function readTarget(client: CommissioningClient, spec: TargetSpec): Promise<unknown> {
  switch (spec.kind) {
    case "device": {
      const devices = await readWsRecords(client, "config/device_registry/list");
      return devices.find((item) => item["id"] === spec.deviceId) ?? null;
    }
    case "entity_registry": {
      const entities = await readWsRecords(client, "config/entity_registry/list");
      return entities.find((item) => item["entity_id"] === spec.entityId) ?? null;
    }
    case "state": {
      const reply = await client.rest({ method: "GET", path: `/api/states/${encodeURIComponent(spec.entityId)}` });
      if (reply.status === 404) return null;
      if (reply.status !== 200) {
        throw new CommissioningError("TRANSPORT_ERROR", `Reading state ${spec.entityId} returned HTTP ${String(reply.status)}`);
      }
      return reply.json;
    }
    case "ws_list": {
      const items = await readWsRecords(client, spec.command);
      return sortRecords(items, spec.sortBy);
    }
    case "ws_item": {
      const items = await readWsRecords(client, spec.command);
      return items.find((item) => item[spec.idKey] === spec.idValue) ?? null;
    }
  }
}

export async function captureBaseline(client: CommissioningClient, specs: readonly TargetSpec[]): Promise<BaselineSnapshot> {
  const notifications = await readNotifications(client);
  const seen = new Set<string>();
  const unique: TargetSpec[] = [];
  for (const spec of specs) {
    const key = targetKey(spec);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(spec);
    }
  }
  const targets: TrackedTarget[] = [];
  for (const spec of unique) {
    targets.push({ key: targetKey(spec), spec, value: await readTarget(client, spec) });
  }
  return { notifications, targets };
}

function summarizeNotificationDiff(before: readonly NotificationRecord[], after: readonly NotificationRecord[]): string {
  const beforeMap = new Map(before.map((item) => [item.notification_id, canonicalForRestore(item)]));
  const afterMap = new Map(after.map((item) => [item.notification_id, canonicalForRestore(item)]));
  const added = after.filter((item) => !beforeMap.has(item.notification_id)).map((item) => item.notification_id);
  const removed = before.filter((item) => !afterMap.has(item.notification_id)).map((item) => item.notification_id);
  const changed = after
    .filter((item) => {
      const previous = beforeMap.get(item.notification_id);
      return previous !== undefined && previous !== canonicalForRestore(item);
    })
    .map((item) => item.notification_id);
  const parts: string[] = [];
  if (added.length > 0) parts.push(`added=[${added.join(", ")}]`);
  if (removed.length > 0) parts.push(`removed=[${removed.join(", ")}]`);
  if (changed.length > 0) parts.push(`changed=[${changed.join(", ")}]`);
  return parts.join(" ");
}

export async function verifyNoUnexpectedChanges(
  client: CommissioningClient,
  baseline: BaselineSnapshot,
  afterCaseId: string,
): Promise<void> {
  const currentNotifications = await readNotifications(client);
  if (!equalForRestore(baseline.notifications, currentNotifications)) {
    const summary = summarizeNotificationDiff(baseline.notifications, currentNotifications);
    throw new CommissioningError(
      "UNEXPECTED_CHANGE",
      `Stopping after case ${afterCaseId}: persistent notification list changed unexpectedly (${summary})`,
      { afterCaseId, before: baseline.notifications, after: currentNotifications },
    );
  }
  for (const tracked of baseline.targets) {
    const current = await readTarget(client, tracked.spec);
    if (!equalForRestore(tracked.value, current)) {
      throw new CommissioningError(
        "UNEXPECTED_CHANGE",
        `Stopping after case ${afterCaseId}: tracked object ${tracked.key} changed unexpectedly`,
        { afterCaseId, target: tracked.key, before: tracked.value, after: current },
      );
    }
  }
}
