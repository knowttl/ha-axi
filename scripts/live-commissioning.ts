import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { CommissioningError } from "./commissioning/errors.ts";
import { runCommissioning } from "./commissioning/harness.ts";
import { buildS8Cases } from "./commissioning/s8-cases.ts";

const configFileSchema = z.strictObject({
  origin: z.string(),
  runId: z.string(),
  tokenEnv: z.string().optional(),
  tokenFile: z.string().optional(),
  disposableDeviceIds: z.array(z.string()).optional(),
  profile: z.string().optional(),
  includeCliReads: z.boolean().optional(),
  includeP017d: z.boolean().optional(),
  p017dDeviceId: z.string().optional(),
  caFile: z.string().optional(),
  cliCommand: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

function parseConfigPath(argv: readonly string[]): string {
  const index = argv.indexOf("--config");
  const value = index === -1 ? undefined : argv[index + 1];
  if (value === undefined || value.trim() === "") {
    throw new CommissioningError("INVALID_CONFIG", "Usage: node scripts/live-commissioning.ts --config <path>");
  }
  return value;
}

function resolveConfiguredToken(tokenEnv: string | undefined, tokenFile: string | undefined): string | undefined {
  if (tokenFile !== undefined) {
    return readFileSync(tokenFile, "utf8").trim();
  }
  if (tokenEnv !== undefined) {
    return process.env[tokenEnv]?.trim();
  }
  return undefined;
}

export async function runLiveCommissioningCli(argv: readonly string[]): Promise<number> {
  try {
    const configPath = parseConfigPath(argv);
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const parsed = configFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CommissioningError("INVALID_CONFIG", `Invalid commissioning config: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const cfg = parsed.data;
    const token = resolveConfiguredToken(cfg.tokenEnv, cfg.tokenFile);
    const cases = buildS8Cases({
      runId: cfg.runId,
      ...(cfg.includeCliReads === undefined ? {} : { includeCliReads: cfg.includeCliReads }),
      ...(cfg.includeP017d === undefined ? {} : { includeP017d: cfg.includeP017d }),
      ...(cfg.p017dDeviceId === undefined ? {} : { p017dDeviceId: cfg.p017dDeviceId }),
    });
    const report = await runCommissioning(
      {
        origin: cfg.origin,
        token,
        runId: cfg.runId,
        ...(cfg.disposableDeviceIds === undefined ? {} : { disposableDeviceIds: cfg.disposableDeviceIds }),
        ...(cfg.profile === undefined ? {} : { profile: cfg.profile }),
        ...(cfg.caFile === undefined ? {} : { caFile: cfg.caFile }),
        ...(cfg.cliCommand === undefined ? {} : { cliCommand: cfg.cliCommand }),
        ...(cfg.timeoutMs === undefined ? {} : { timeoutMs: cfg.timeoutMs }),
      },
      cases,
    );
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  process.exitCode = await runLiveCommissioningCli(process.argv.slice(2));
}
