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
const labelCreateSchema = z.object({ label_id: z.string().min(1) });
const areaCreateSchema = z.object({ area_id: z.string().min(1) });
const floorCreateSchema = z.object({ floor_id: z.string().min(1) });
const helperCreateSchema = z.object({ id: z.string().min(1) });
const dashboardCreateSchema = z.object({ id: z.string().min(1), url_path: z.string().min(1) });
const deviceRecordSchema = z.object({ id: z.string(), labels: stringArraySchema.optional() });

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

async function expectOkRest(client: LiveClient, method: string, path: string, caseId: string, body?: unknown): Promise<void> {
  const response = await client.rest({
    method,
    path,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status < 200 || response.status > 299) {
    throw new CommissioningError("UPSTREAM_ERROR", `${caseId} ${method} ${path} returned HTTP ${String(response.status)}`);
  }
}

async function expectAbsentRest(client: LiveClient, path: string, caseId: string, phase: string): Promise<void> {
  const response = await client.rest({ method: "GET", path });
  if (response.status !== 404) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `${caseId} expected ${path} absent (${phase}), got HTTP ${String(response.status)}`);
  }
}

function labelTarget(probeName: string): TouchedTarget {
  return {
    kind: "custom",
    id: `label:${probeName}`,
    read: async (client) => {
      const labels = await client.readRegistry("label");
      return labels.find((row) => row["name"] === probeName) ?? null;
    },
  };
}

function stateTarget(entityId: string): TouchedTarget {
  return {
    kind: "custom",
    id: `state:${entityId}`,
    read: async (client) => {
      const response = await client.rest({ method: "GET", path: `/api/states/${entityId}` });
      return response.status === 404 ? null : response.text;
    },
  };
}

async function runDeviceLabelProbe(client: LiveClient, deviceId: string | undefined, probeName: string): Promise<void> {
  const existingLabels = await client.readRegistry("label");
  if (existingLabels.some((row) => row["name"] === probeName)) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `P-017D probe label ${probeName} already exists before creation`);
  }

  const devices = await client.readRegistry("device");
  const rawDevice = devices.find((row) => row["id"] === deviceId);
  const device = deviceRecordSchema.safeParse(rawDevice);
  if (!device.success) {
    throw new CommissioningError("UPSTREAM_ERROR", `P-017D disposable device ${deviceId ?? "(unset)"} was not found`);
  }
  const originalLabels = device.data.labels ?? [];
  const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeName }));
  try {
    const nextLabels = originalLabels.includes(created.label_id) ? originalLabels : [...originalLabels, created.label_id];
    await client.updateDeviceRegistry(deviceId, { labels: nextLabels }, "P-017D");

    const devicesAfterAssign = await client.readRegistry("device");
    const assigned = deviceRecordSchema.safeParse(devicesAfterAssign.find((row) => row["id"] === deviceId));
    if (!assigned.success || !(assigned.data.labels ?? []).includes(created.label_id)) {
      throw new CommissioningError("UPSTREAM_ERROR", `P-017D label assignment to ${deviceId ?? "(unset)"} did not take effect on readback`);
    }

    await client.updateDeviceRegistry(deviceId, { labels: [...originalLabels] }, "P-017D");
  } finally {
    await client.ws("config/label_registry/delete", { label_id: created.label_id });
  }

  const labelsAfterDelete = await client.readRegistry("label");
  if (labelsAfterDelete.some((row) => row["label_id"] === created.label_id || row["name"] === probeName)) {
    throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `P-017D probe label ${probeName} remained present after delete`);
  }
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
        await expectOkRest(client, "GET", "/api/states", "AC-007");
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
        await expectOkRest(client, "GET", "/api/states", "AC-012");
      },
    },
    {
      id: "AC-014",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/states", "AC-014");
      },
    },
    {
      id: "AC-015",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/states", "AC-015");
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
        await expectOkRest(client, "GET", "/api/states", "AC-027");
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
  const probeLabelP017d = `ha_axi_probe_p017d_${runId}`;
  const probeLabelRaw = `ha_axi_probe_raw_${runId}`;

  const writeCases: readonly CommissioningCase[] = [
    {
      id: "AC-011",
      writes: true,
      targets: [stateTarget(probeSensor)],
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
      targets: [labelTarget(probeLabelAc017)],
      run: async (client) => {
        const before = await client.readRegistry("label");
        if (before.some((row) => row["name"] === probeLabelAc017)) {
          throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `AC-017 probe label ${probeLabelAc017} already exists`);
        }
        const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeLabelAc017 }));
        try {
          await client.ws("config/label_registry/update", { label_id: created.label_id, description: "probe" });
        } finally {
          await client.ws("config/label_registry/delete", { label_id: created.label_id });
        }
      },
    },
    {
      id: "AC-018",
      writes: true,
      deviceRegistryUpdate: deviceUpdateConfig,
      targets: [labelTarget(probeLabelP017d)],
      run: async (client, context) => {
        const floor = floorCreateSchema.parse(await client.ws("config/floor_registry/create", { name: `ha_axi_probe_floor_${runId}` }));
        try {
          await client.ws("config/floor_registry/update", { floor_id: floor.floor_id, level: 9 });
          const area = areaCreateSchema.parse(await client.ws("config/area_registry/create", { name: `ha_axi_probe_area_${runId}`, floor_id: floor.floor_id }));
          try {
            await client.ws("config/area_registry/update", { area_id: area.area_id, icon: "mdi:flask" });
          } finally {
            await client.ws("config/area_registry/delete", { area_id: area.area_id });
          }
        } finally {
          await client.ws("config/floor_registry/delete", { floor_id: floor.floor_id });
        }
        await runDeviceLabelProbe(client, context.disposableDeviceId, probeLabelP017d);
      },
    },
    {
      id: "P-017D",
      writes: true,
      deviceRegistryUpdate: deviceUpdateConfig,
      targets: [labelTarget(probeLabelP017d)],
      run: async (client, context) => {
        await runDeviceLabelProbe(client, context.disposableDeviceId, probeLabelP017d);
      },
    },
    {
      id: "AC-010",
      writes: true,
      run: async (client) => {
        const helperName = `ha_axi_probe_flag_${runId}`;
        const helper = helperCreateSchema.parse(await client.ws("input_boolean/create", { name: helperName }));
        const entityId = `input_boolean.${helper.id}`;
        try {
          await expectOkRest(client, "POST", "/api/services/input_boolean/toggle", "AC-010", { entity_id: entityId });
          await expectOkRest(client, "POST", "/api/services/persistent_notification/create", "AC-010", {
            notification_id: `ha_axi_probe_${runId}`,
            title: "Probe",
            message: runId,
          });
          await expectOkRest(client, "POST", "/api/services/persistent_notification/dismiss", "AC-010", {
            notification_id: `ha_axi_probe_${runId}`,
          });
        } finally {
          await client.ws("input_boolean/delete", { input_boolean_id: helper.id });
        }
      },
    },
    {
      id: "AC-020",
      writes: true,
      run: async (client) => {
        for (const helper of HELPER_TYPES) {
          const name = `ha_axi_probe_${helper.type}_${runId}`;
          const created = helperCreateSchema.parse(await client.ws(`${helper.type}/create`, helper.create(name)));
          try {
            await client.ws(`${helper.type}/update`, { [`${helper.type}_id`]: created.id, ...helper.update(name) });
          } finally {
            await client.ws(`${helper.type}/delete`, { [`${helper.type}_id`]: created.id });
          }
        }
      },
    },
    {
      id: "AC-022",
      writes: true,
      run: async (client) => {
        const urlPath = `ha-axi-probe-${runId.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
        const created = dashboardCreateSchema.parse(await client.ws("lovelace/dashboards/create", {
          url_path: urlPath,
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
      },
    },
    {
      id: "AC-030",
      writes: true,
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
      targets: [labelTarget(probeLabelRaw)],
      run: async (client) => {
        const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeLabelRaw }));
        await client.ws("config/label_registry/delete", { label_id: created.label_id });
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
