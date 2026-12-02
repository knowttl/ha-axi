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
} from "./commissioning/harness.ts";

const stringArraySchema = z.array(z.string());
const labelCreateSchema = z.object({ label_id: z.string().min(1) });
const deviceRecordSchema = z.object({ id: z.string(), labels: stringArraySchema.optional() });

export function buildS8Cases(config: CommissioningConfig): readonly CommissioningCase[] {
  const readCases: readonly CommissioningCase[] = [
    {
      id: "AC-001",
      writes: false,
      run: async (client) => {
        const api = await client.rest({ method: "GET", path: "/api/" });
        if (api.status !== 200) {
          throw new CommissioningError("UPSTREAM_ERROR", `AC-001 GET /api/ returned HTTP ${String(api.status)}`);
        }
        const cfg = await client.rest({ method: "GET", path: "/api/config" });
        if (cfg.status !== 200) {
          throw new CommissioningError("UPSTREAM_ERROR", `AC-001 GET /api/config returned HTTP ${String(cfg.status)}`);
        }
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
      id: "AC-025",
      writes: false,
      run: async (client) => {
        await client.ws("get_config");
      },
    },
  ];

  const writeCases: readonly CommissioningCase[] = [
    {
      id: "P-017D",
      writes: true,
      deviceRegistryUpdate: {
        probeId: "P-017D",
        ...(config.disposableDeviceId === undefined ? {} : { deviceId: config.disposableDeviceId }),
      },
      run: async (client, context) => {
        const deviceId = context.disposableDeviceId;
        const devices = await client.readRegistry("device");
        const rawDevice = devices.find((row) => row["id"] === deviceId);
        const device = deviceRecordSchema.safeParse(rawDevice);
        if (!device.success) {
          throw new CommissioningError("UPSTREAM_ERROR", `P-017D disposable device ${deviceId ?? "(unset)"} was not found`);
        }
        const originalLabels = device.data.labels ?? [];
        const probeName = `ha_axi_probe_${context.runId}`;
        const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: probeName }));
        try {
          const nextLabels = originalLabels.includes(created.label_id) ? originalLabels : [...originalLabels, created.label_id];
          await client.updateDeviceRegistry(deviceId, { labels: nextLabels }, "P-017D");
          await client.updateDeviceRegistry(deviceId, { labels: [...originalLabels] }, "P-017D");
        } finally {
          await client.ws("config/label_registry/delete", { label_id: created.label_id });
        }
      },
    },
  ];

  const wantAll = config.cases === undefined;
  const includeWrites = config.allowWrites || !wantAll;
  return includeWrites ? [...readCases, ...writeCases] : readCases;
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
