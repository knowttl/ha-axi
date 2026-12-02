import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  CommissioningError,
  commissioningConfigSchema,
  resolveConfiguredToken,
  runCommissioning,
  type CommissioningCase,
  type CommissioningConfig,
  type LiveClient,
  type TouchedTarget,
} from "./commissioning/harness.ts";

const stringArraySchema = z.array(z.string());
const recordArraySchema = z.array(z.record(z.string(), z.unknown()));
const labelCreateSchema = z.object({ label_id: z.string().min(1) });
const areaCreateSchema = z.object({ area_id: z.string().min(1) });
const floorCreateSchema = z.object({ floor_id: z.string().min(1) });
const helperCreateSchema = z.object({ id: z.string().min(1) });
const dashboardCreateSchema = z.object({ id: z.string().min(1), url_path: z.string().min(1) });
const deviceRecordSchema = z.object({ id: z.string(), labels: stringArraySchema.optional() });
const entityRecordSchema = z.object({ entity_id: z.string(), labels: stringArraySchema.optional() });
const stateRecordSchema = z.object({
  entity_id: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
const traceRecordSchema = z.object({ run_id: z.string().min(1) });

const HELPER_TYPES = [
  { type: "input_boolean", create: (name: string) => ({ name, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, icon: null }) },
  { type: "input_number", create: (name: string) => ({ name, min: 0, max: 10, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, min: 0, max: 10, icon: null }) },
  { type: "input_text", create: (name: string) => ({ name, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, icon: null }) },
  { type: "input_select", create: (name: string) => ({ name, options: ["a", "b"], icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, options: ["a", "b"], icon: null }) },
  { type: "input_datetime", create: (name: string) => ({ name, has_date: true, has_time: false, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, has_date: true, has_time: false, icon: null }) },
  { type: "input_button", create: (name: string) => ({ name, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, icon: null }) },
  { type: "counter", create: (name: string) => ({ name, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, icon: null }) },
  { type: "timer", create: (name: string) => ({ name, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, icon: null }) },
  { type: "schedule", create: (name: string) => ({ name, icon: "mdi:flask" }), update: (name: string) => ({ name: `${name} updated`, icon: null }) },
] as const;

type HelperType = (typeof HELPER_TYPES)[number]["type"];

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : JSON.stringify(value));
}

async function expectOkRest(client: LiveClient, method: string, path: string, caseId: string, body?: unknown): Promise<string> {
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

async function expectAbsentRest(client: LiveClient, path: string, caseId: string, phase: string): Promise<void> {
  const response = await client.rest({ method: "GET", path });
  if (response.status !== 404) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} expected ${path} absent (${phase}), got HTTP ${String(response.status)}`);
  }
}

async function readStates(client: LiveClient, caseId: string): Promise<readonly z.infer<typeof stateRecordSchema>[]> {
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

function registryNameTarget(kind: "label" | "area" | "floor", name: string): TouchedTarget {
  return {
    kind: "custom",
    id: `${kind}:${name}`,
    read: async (client) => {
      const rows = await client.readRegistry(kind);
      return rows.find((row) => row["name"] === name) ?? null;
    },
  };
}

function helperTarget(type: HelperType, name: string): TouchedTarget {
  return {
    kind: "custom",
    id: `helper:${type}:${name}`,
    read: async (client) => {
      const raw = await client.ws(`${type}/list`);
      const rows = recordArraySchema.parse(raw);
      return rows.find((row) => row["name"] === name) ?? null;
    },
  };
}

function dashboardTarget(urlPath: string): TouchedTarget {
  return {
    kind: "custom",
    id: `dashboard:${urlPath}`,
    read: async (client) => {
      const raw = await client.ws("lovelace/dashboards/list");
      const rows = recordArraySchema.parse(raw);
      return rows.find((row) => row["url_path"] === urlPath) ?? null;
    },
  };
}

function restResourceTarget(id: string, path: string): TouchedTarget {
  return {
    kind: "custom",
    id,
    read: async (client) => {
      const response = await client.rest({ method: "GET", path });
      return response.status === 404 ? null : response.text;
    },
  };
}

async function expectRegistryNameAbsent(client: LiveClient, kind: "label" | "area" | "floor", name: string, caseId: string, phase: string): Promise<void> {
  const rows = await client.readRegistry(kind);
  if (rows.some((row) => row["name"] === name)) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} ${kind} ${name} is present (${phase})`);
  }
}

async function expectHelperAbsent(client: LiveClient, type: HelperType, name: string, caseId: string, phase: string): Promise<void> {
  const rows = recordArraySchema.parse(await client.ws(`${type}/list`));
  if (rows.some((row) => row["name"] === name)) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} helper ${type} ${name} is present (${phase})`);
  }
}

async function expectDashboardAbsent(client: LiveClient, urlPath: string, caseId: string, phase: string): Promise<void> {
  const rows = recordArraySchema.parse(await client.ws("lovelace/dashboards/list"));
  if (rows.some((row) => row["url_path"] === urlPath)) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} dashboard ${urlPath} is present (${phase})`);
  }
}

async function runDeviceLabelProbe(client: LiveClient, deviceId: string | undefined, probeName: string): Promise<void> {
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

async function runEntityRegistryProbe(client: LiveClient, helperName: string, labelName: string): Promise<void> {
  await expectHelperAbsent(client, "input_boolean", helperName, "AC-018", "before create");
  await expectRegistryNameAbsent(client, "label", labelName, "AC-018", "before create");

  const helper = helperCreateSchema.parse(await client.ws("input_boolean/create", { name: helperName }));
  const label = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: labelName }));
  const entityId = `input_boolean.${helper.id}`;
  const renamedEntityId = `${entityId}_renamed`;
  let primaryError: Error | undefined;
  let cleanupError: Error | undefined;
  try {
    await client.ws("config/entity_registry/update", { entity_id: entityId, labels: [label.label_id] });
    const afterLabel = await client.readRegistry("entity");
    const labeled = entityRecordSchema.safeParse(afterLabel.find((row) => row["entity_id"] === entityId));
    if (!labeled.success || !(labeled.data.labels ?? []).includes(label.label_id)) {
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
    try {
      await client.ws("config/label_registry/delete", { label_id: label.label_id });
    } catch (error) {
      if (cleanupError === undefined) cleanupError = toError(error);
    }
  }
  if (primaryError !== undefined) throw primaryError;
  if (cleanupError !== undefined) throw cleanupError;

  await expectHelperAbsent(client, "input_boolean", helperName, "AC-018", "after delete");
  await expectRegistryNameAbsent(client, "label", labelName, "AC-018", "after delete");
}

export function buildS8Cases(config: CommissioningConfig): readonly CommissioningCase[] {
  const runId = config.runId;
  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const deviceUpdateConfig = {
    probeId: "P-017D",
    ...(config.disposableDeviceId === undefined ? {} : { deviceId: config.disposableDeviceId }),
  };

  const readCases: readonly CommissioningCase[] = [
    {
      id: "AC-001",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/", "AC-001");
        await expectOkRest(client, "GET", "/api/config", "AC-001");
      },
    },
    {
      id: "AC-002",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "POST", "/api/config/core/check_config", "AC-002");
      },
    },
    {
      id: "AC-003",
      writes: false,
      run: async (client) => {
        await client.ws("system_log/list");
      },
    },
    {
      id: "AC-004",
      writes: false,
      run: async (client) => {
        await client.ws("repairs/list_issues");
        await client.ws("config_entries/get");
      },
    },
    {
      id: "AC-005",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "POST", "/api/template", "AC-005", { template: "{{ 1 + 1 }}" });
      },
    },
    {
      id: "AC-006",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", `/api/history/period/${encodeURIComponent(oneHourAgo)}?filter_entity_id=sun.sun`, "AC-006");
      },
    },
    {
      id: "AC-031",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", `/api/logbook/${encodeURIComponent(oneHourAgo)}?entity=sun.sun`, "AC-031");
      },
    },
    {
      id: "AC-007",
      writes: false,
      run: async (client) => {
        await readStates(client, "AC-007");
      },
    },
    {
      id: "AC-009",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/services", "AC-009");
      },
    },
    {
      id: "AC-012",
      writes: false,
      run: async (client) => {
        const states = await readStates(client, "AC-012");
        const firstAutomation = states.find((row) => row.entity_id.startsWith("automation.") && typeof row.attributes?.["id"] === "string");
        const automationId = typeof firstAutomation?.attributes?.["id"] === "string" ? firstAutomation.attributes["id"] : undefined;
        if (automationId !== undefined) {
          await expectOkRest(client, "GET", `/api/config/automation/config/${encodeURIComponent(automationId)}`, "AC-012");
          const traces = z.array(traceRecordSchema).safeParse(await client.ws("trace/list", { domain: "automation", item_id: automationId }));
          const firstTrace = traces.success ? traces.data[0] : undefined;
          if (firstTrace !== undefined) {
            await client.ws("trace/get", { domain: "automation", item_id: automationId, run_id: firstTrace.run_id });
          }
        }
        await expectAbsentRest(client, `/api/config/automation/config/ha_axi_missing_${runId}`, "AC-012", "unknown automation check");
      },
    },
    {
      id: "AC-014",
      writes: false,
      run: async (client) => {
        const states = await readStates(client, "AC-014");
        const firstScript = states.find((row) => row.entity_id.startsWith("script."));
        if (firstScript !== undefined) {
          const objectId = firstScript.entity_id.slice("script.".length);
          await expectOkRest(client, "GET", `/api/config/script/config/${encodeURIComponent(objectId)}`, "AC-014");
        }
      },
    },
    {
      id: "AC-015",
      writes: false,
      run: async (client) => {
        await readStates(client, "AC-015");
      },
    },
    {
      id: "AC-016",
      writes: false,
      run: async (client) => {
        await client.readRegistry("entity");
        await client.readRegistry("device");
        await client.readRegistry("area");
        await client.readRegistry("floor");
        await client.readRegistry("label");
      },
    },
    {
      id: "AC-019",
      writes: false,
      run: async (client) => {
        for (const helper of HELPER_TYPES) await client.ws(`${helper.type}/list`);
      },
    },
    {
      id: "AC-021",
      writes: false,
      run: async (client) => {
        await client.ws("lovelace/dashboards/list");
        await client.ws("lovelace/resources");
      },
    },
    {
      id: "AC-023",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/", "AC-023");
      },
    },
    {
      id: "AC-025",
      writes: false,
      run: async (client) => {
        await client.ws("get_config");
      },
    },
    {
      id: "AC-027",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/config", "AC-027");
        await readStates(client, "AC-027");
        await client.ws("repairs/list_issues");
        await client.ws("system_log/list");
      },
    },
  ];

  const probeSensor = `sensor.ha_axi_probe_${runId}`;
  const probeScript = `ha_axi_probe_${runId}`;
  const probeAutomation = `ha_axi_probe_${runId}`;
  const probeScene = `ha_axi_probe_${runId}`;
  const probeLabelAc017 = `ha_axi_probe_label_${runId}`;
  const probeFloor = `ha_axi_probe_floor_${runId}`;
  const probeArea = `ha_axi_probe_area_${runId}`;
  const probeHelperP017e = `ha_axi_probe_p017e_${runId}`;
  const probeLabelP017e = `ha_axi_probe_p017e_label_${runId}`;
  const probeLabelP017d = `ha_axi_probe_p017d_${runId}`;
  const probeHelperAc010 = `ha_axi_probe_flag_${runId}`;
  const probeNotificationAc010 = `ha_axi_probe_${runId}`;
  const probeDashboardUrlPath = `ha-axi-probe-${runId.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
  const probeLabelRaw = `ha_axi_probe_raw_${runId}`;

  const writeCases: readonly CommissioningCase[] = [
    {
      id: "AC-011",
      writes: true,
      targets: [restResourceTarget(`state:${probeSensor}`, `/api/states/${probeSensor}`)],
      run: async (client) => {
        const path = `/api/states/${probeSensor}`;
        await expectAbsentRest(client, path, "AC-011", "before create");
        await expectOkRest(client, "POST", path, "AC-011", { state: "ok", attributes: { probe: runId } });
        try {
          await expectOkRest(client, "GET", path, "AC-011");
        } finally {
          await expectOkRest(client, "DELETE", path, "AC-011");
        }
        await expectAbsentRest(client, path, "AC-011", "after delete");
      },
    },
    {
      id: "AC-028",
      writes: true,
      run: async (client) => {
        await expectOkRest(client, "POST", `/api/events/ha_axi_probe_${runId}`, "AC-028", { probe: runId });
      },
    },
    {
      id: "AC-029",
      writes: true,
      targets: [restResourceTarget(`script:${probeScript}`, `/api/config/script/config/${probeScript}`)],
      run: async (client) => {
        const path = `/api/config/script/config/${probeScript}`;
        await expectAbsentRest(client, path, "AC-029", "before create");
        await expectOkRest(client, "POST", path, "AC-029", { alias: probeScript, sequence: [] });
        try {
          await expectOkRest(client, "GET", path, "AC-029");
          await expectOkRest(client, "POST", path, "AC-029", { alias: `${probeScript} updated`, sequence: [] });
        } finally {
          await expectOkRest(client, "DELETE", path, "AC-029");
        }
        await expectAbsentRest(client, path, "AC-029", "after delete");
      },
    },
    {
      id: "AC-013",
      writes: true,
      targets: [restResourceTarget(`automation:${probeAutomation}`, `/api/config/automation/config/${probeAutomation}`)],
      run: async (client) => {
        const path = `/api/config/automation/config/${probeAutomation}`;
        await expectAbsentRest(client, path, "AC-013", "before create");
        await expectOkRest(client, "POST", path, "AC-013", { alias: probeAutomation, triggers: [], conditions: [], actions: [] });
        try {
          await expectOkRest(client, "GET", path, "AC-013");
          await expectOkRest(client, "POST", path, "AC-013", { alias: `${probeAutomation} updated`, triggers: [], conditions: [], actions: [] });
        } finally {
          await expectOkRest(client, "DELETE", path, "AC-013");
        }
        await expectAbsentRest(client, path, "AC-013", "after delete");
      },
    },
    {
      id: "AC-017",
      writes: true,
      targets: [registryNameTarget("label", probeLabelAc017)],
      run: async (client) => {
        await expectRegistryNameAbsent(client, "label", probeLabelAc017, "AC-017", "before create");
        const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeLabelAc017 }));
        try {
          await client.ws("config/label_registry/update", { label_id: created.label_id, description: "probe" });
        } finally {
          await client.ws("config/label_registry/delete", { label_id: created.label_id });
        }
        await expectRegistryNameAbsent(client, "label", probeLabelAc017, "AC-017", "after delete");
      },
    },
    {
      id: "AC-018",
      writes: true,
      deviceRegistryUpdate: deviceUpdateConfig,
      targets: [
        registryNameTarget("floor", probeFloor),
        registryNameTarget("area", probeArea),
        helperTarget("input_boolean", probeHelperP017e),
        registryNameTarget("label", probeLabelP017e),
        registryNameTarget("label", probeLabelP017d),
      ],
      run: async (client, context) => {
        await expectRegistryNameAbsent(client, "floor", probeFloor, "AC-018", "before create");
        await expectRegistryNameAbsent(client, "area", probeArea, "AC-018", "before create");
        const floor = floorCreateSchema.parse(await client.ws("config/floor_registry/create", { name: probeFloor }));
        try {
          await client.ws("config/floor_registry/update", { floor_id: floor.floor_id, level: 9 });
          const area = areaCreateSchema.parse(await client.ws("config/area_registry/create", { name: probeArea, floor_id: floor.floor_id }));
          try {
            await client.ws("config/area_registry/update", { area_id: area.area_id, icon: "mdi:flask" });
          } finally {
            await client.ws("config/area_registry/delete", { area_id: area.area_id });
          }
        } finally {
          await client.ws("config/floor_registry/delete", { floor_id: floor.floor_id });
        }
        await expectRegistryNameAbsent(client, "area", probeArea, "AC-018", "after delete");
        await expectRegistryNameAbsent(client, "floor", probeFloor, "AC-018", "after delete");

        await runEntityRegistryProbe(client, probeHelperP017e, probeLabelP017e);
        await runDeviceLabelProbe(client, context.disposableDeviceId, probeLabelP017d);
      },
    },
    {
      id: "P-017D",
      writes: true,
      deviceRegistryUpdate: deviceUpdateConfig,
      targets: [registryNameTarget("label", probeLabelP017d)],
      run: async (client, context) => {
        await runDeviceLabelProbe(client, context.disposableDeviceId, probeLabelP017d);
      },
    },
    {
      id: "AC-010",
      writes: true,
      targets: [helperTarget("input_boolean", probeHelperAc010)],
      run: async (client) => {
        await expectHelperAbsent(client, "input_boolean", probeHelperAc010, "AC-010", "before create");
        const existingNotifications = await client.readNotifications();
        if (existingNotifications.some((entry) => entry["notification_id"] === probeNotificationAc010)) {
          throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `AC-010 probe notification ${probeNotificationAc010} already exists before creation`);
        }

        const helper = helperCreateSchema.parse(await client.ws("input_boolean/create", { name: probeHelperAc010 }));
        const entityId = `input_boolean.${helper.id}`;
        try {
          await expectOkRest(client, "POST", "/api/services/input_boolean/toggle", "AC-010", { entity_id: entityId });
          await expectOkRest(client, "POST", "/api/services/persistent_notification/create", "AC-010", {
            notification_id: probeNotificationAc010,
            title: "Probe",
            message: runId,
          });
          await expectOkRest(client, "POST", "/api/services/persistent_notification/dismiss", "AC-010", {
            notification_id: probeNotificationAc010,
          });
        } finally {
          await client.ws("input_boolean/delete", { input_boolean_id: helper.id });
        }
        await expectHelperAbsent(client, "input_boolean", probeHelperAc010, "AC-010", "after delete");
      },
    },
    {
      id: "AC-020",
      writes: true,
      targets: HELPER_TYPES.map((helper) => helperTarget(helper.type, `ha_axi_probe_${helper.type}_${runId}`)),
      run: async (client) => {
        for (const helper of HELPER_TYPES) {
          const name = `ha_axi_probe_${helper.type}_${runId}`;
          await expectHelperAbsent(client, helper.type, name, "AC-020", "before create");
          const created = helperCreateSchema.parse(await client.ws(`${helper.type}/create`, helper.create(name)));
          try {
            await client.ws(`${helper.type}/update`, { [`${helper.type}_id`]: created.id, ...helper.update(name) });
          } finally {
            await client.ws(`${helper.type}/delete`, { [`${helper.type}_id`]: created.id });
          }
          await expectHelperAbsent(client, helper.type, name, "AC-020", "after delete");
        }
      },
    },
    {
      id: "AC-022",
      writes: true,
      targets: [dashboardTarget(probeDashboardUrlPath)],
      run: async (client) => {
        await expectDashboardAbsent(client, probeDashboardUrlPath, "AC-022", "before create");
        const created = dashboardCreateSchema.parse(await client.ws("lovelace/dashboards/create", {
          url_path: probeDashboardUrlPath,
          title: `Probe ${runId}`,
          require_admin: true,
          show_in_sidebar: false,
        }));
        try {
          await client.ws("lovelace/dashboards/update", { dashboard_id: created.id, title: `Probe ${runId} updated` });
          await client.ws("lovelace/config/save", { url_path: created.url_path, config: { views: [{ title: "Probe", cards: [] }] } });
        } finally {
          await client.ws("lovelace/dashboards/delete", { dashboard_id: created.id });
        }
        await expectDashboardAbsent(client, probeDashboardUrlPath, "AC-022", "after delete");
      },
    },
    {
      id: "AC-030",
      writes: true,
      targets: [restResourceTarget(`scene:${probeScene}`, `/api/config/scene/config/${probeScene}`)],
      run: async (client) => {
        const path = `/api/config/scene/config/${probeScene}`;
        await expectAbsentRest(client, path, "AC-030", "before create");
        await expectOkRest(client, "POST", path, "AC-030", { name: probeScene, entities: {} });
        try {
          await expectOkRest(client, "GET", path, "AC-030");
          await expectOkRest(client, "POST", path, "AC-030", { name: `${probeScene} updated`, entities: {} });
        } finally {
          await expectOkRest(client, "DELETE", path, "AC-030");
        }
        await expectAbsentRest(client, path, "AC-030", "after delete");
      },
    },
    {
      id: "AC-024",
      writes: true,
      run: async (client) => {
        await expectOkRest(client, "POST", `/api/events/ha_axi_probe_raw_${runId}`, "AC-024", { probe: runId });
      },
    },
    {
      id: "AC-025W",
      writes: true,
      targets: [registryNameTarget("label", probeLabelRaw)],
      run: async (client) => {
        await expectRegistryNameAbsent(client, "label", probeLabelRaw, "AC-025W", "before create");
        const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeLabelRaw }));
        await client.ws("config/label_registry/delete", { label_id: created.label_id });
        await expectRegistryNameAbsent(client, "label", probeLabelRaw, "AC-025W", "after delete");
      },
    },
  ];

  const wantAll = config.cases === undefined;
  if (wantAll) {
    return config.allowWrites ? [...readCases, ...writeCases.filter((item) => item.id !== "P-017D")] : readCases;
  }
  return [...readCases, ...writeCases];
}

function parseCliArgs(argv: readonly string[]): { readonly configPath: string; readonly cases?: readonly string[] } {
  let configPath: string | undefined;
  let cases: readonly string[] | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") {
      configPath = argv[i + 1];
      i += 1;
    } else if (arg === "--cases") {
      const raw = argv[i + 1] ?? "";
      cases = raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
      i += 1;
    } else {
      throw new CommissioningError("INVALID_CONFIG", `Unknown argument: ${arg ?? ""}`);
    }
  }
  if (configPath === undefined || configPath.trim().length === 0) {
    throw new CommissioningError("INVALID_CONFIG", "Pass --config <path> with a live commissioning configuration JSON file");
  }
  return cases === undefined ? { configPath } : { configPath, cases };
}

export async function runLiveCommissioningCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const args = parseCliArgs(argv);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(args.configPath, "utf8"));
    } catch {
      throw new CommissioningError("INVALID_CONFIG", `Could not read JSON config from ${args.configPath}`);
    }
    const parsed = commissioningConfigSchema.safeParse(rawJson);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new CommissioningError("INVALID_CONFIG", `Invalid commissioning config: ${issue?.message ?? "schema mismatch"}`);
    }
    const config: CommissioningConfig = args.cases === undefined ? parsed.data : { ...parsed.data, cases: [...args.cases] };
    const token = resolveConfiguredToken(config, env);
    const cases = buildS8Cases(config);
    const summary = await runCommissioning({ config, token, cases });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CommissioningError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`UPSTREAM_ERROR: ${message}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  process.exitCode = await runLiveCommissioningCli(process.argv.slice(2));
}
