import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { openArtiumDispatcher, type ArtiumDispatcher } from "./commissioning/artium.ts";
import { buildArtiumCases } from "./commissioning/artium-cases.ts";
import {
  CommissioningError,
  assertValidRunId,
  commissioningConfigSchema,
  resolveConfiguredToken,
  runCommissioning,
  type CommissioningCase,
  type CommissioningConfig,
} from "./commissioning/harness.ts";
import {
  HELPER_TYPES,
  axiExpectError,
  expectAbsentRest,
  expectOkRest,
  readStates,
  traceRecordSchema,
} from "./commissioning/probes.ts";
import { buildS8WriteCases } from "./commissioning/write-cases.ts";

export function buildS8Cases(config: CommissioningConfig, artium?: ArtiumDispatcher): readonly CommissioningCase[] {
  const runId = assertValidRunId(config.runId);
  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();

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
        await axiExpectError(client, ["states", "get", `sensor.ha_axi_missing_${runId}`], "NOT_FOUND", "AC-007", undefined, { readOnly: true });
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

  const writeCases = buildS8WriteCases(config, runId);
  const artiumCases = artium === undefined ? [] : buildArtiumCases(config, runId, artium);
  const wantAll = config.cases === undefined;
  if (wantAll) {
    const reads = [...readCases, ...artiumCases.filter((item) => !item.writes)];
    const localOnly = new Set(artium === undefined ? ["P-017D"] : ["P-017D", "AC-024", "AC-025W"]);
    return config.allowWrites ? [...reads, ...writeCases.filter((item) => !localOnly.has(item.id)), ...artiumCases.filter((item) => item.writes)] : reads;
  }
  return [...readCases, ...writeCases, ...artiumCases];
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

function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((current, secret) => current.split(secret).join("[redacted]"), text);
}

export async function runLiveCommissioningCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const secrets: string[] = [];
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
    secrets.push(token);
    const artium = config.artium === undefined ? undefined : await openArtiumDispatcher(config.artium, env);
    let output: string;
    try {
      secrets.push(...(artium?.secrets ?? []));
      const summary = await runCommissioning({ config, token, cases: buildS8Cases(config, artium), ...(artium === undefined ? {} : { hosted: artium.runAxi }) });
      output = JSON.stringify(summary);
    } finally {
      await artium?.close();
    }
    if (redact(output, secrets) !== output) {
      throw new CommissioningError("UPSTREAM_ERROR", "Refused to print the run summary: it contained a configured credential");
    }
    process.stdout.write(`${output}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CommissioningError) {
      process.stderr.write(`${error.code}: ${redact(error.message, secrets)}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`UPSTREAM_ERROR: ${redact(message, secrets)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  process.exitCode = await runLiveCommissioningCli(process.argv.slice(2));
}
