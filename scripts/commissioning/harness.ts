import { spawn } from "node:child_process";
import { CommissioningError } from "./errors.ts";
import { captureBaseline, type TargetSpec, verifyNoUnexpectedChanges } from "./snapshot.ts";
import { createCommissioningClient, requireConfiguredToken, type CommissioningClient, validateOrigin } from "./transport.ts";

export type CliRunResult = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type CommissioningConfig = {
  readonly origin: string;
  readonly token: string | undefined;
  readonly runId: string;
  readonly disposableDeviceIds?: readonly string[];
  readonly profile?: string;
  readonly cliCommand?: readonly string[];
  readonly cliEnv?: Readonly<Record<string, string>>;
  readonly caFile?: string;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
};

export type ResolvedCommissioningConfig = {
  readonly origin: string;
  readonly runId: string;
  readonly disposableDeviceIds: readonly string[];
  readonly profile: string | undefined;
  readonly cliCommand: readonly string[];
  readonly caFile: string | undefined;
};

export type CaseContext = {
  readonly client: CommissioningClient;
  readonly config: ResolvedCommissioningConfig;
  runCli(args: readonly string[], input?: string): Promise<CliRunResult>;
  assertDisposableDevice(deviceId: string | undefined, caseId: string): string;
};

export type CommissioningCase = {
  readonly id: string;
  readonly kind: "read" | "write" | "device_registry_update";
  readonly deviceId?: string;
  readonly touchedObjects?: readonly TargetSpec[];
  readonly run: (context: CaseContext) => Promise<void>;
};

export type CommissioningReport = {
  readonly runId: string;
  readonly completedCases: readonly string[];
  readonly baselineNotificationCount: number;
  readonly trackedObjects: readonly string[];
};

export function assertDisposableDevice(
  disposableDeviceIds: readonly string[],
  deviceId: string | undefined,
  caseId: string,
): string {
  if (deviceId === undefined || deviceId.trim() === "") {
    throw new CommissioningError(
      "DISPOSABLE_DEVICE_REQUIRED",
      `Refusing device-registry update probe ${caseId}: no disposable device ID is configured`,
      { caseId },
    );
  }
  if (!disposableDeviceIds.includes(deviceId)) {
    throw new CommissioningError(
      "DISPOSABLE_DEVICE_REQUIRED",
      `Refusing device-registry update probe ${caseId}: device "${deviceId}" is not listed in disposableDeviceIds`,
      { caseId, deviceId },
    );
  }
  return deviceId;
}

function spawnCli(command: readonly string[], args: readonly string[], env: NodeJS.ProcessEnv, input?: string): Promise<CliRunResult> {
  const [executable, ...prefixArgs] = command;
  if (executable === undefined) {
    return Promise.reject(new CommissioningError("INVALID_CONFIG", "cliCommand must contain an executable"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...prefixArgs, ...args], { stdio: "pipe", env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
      reject(new CommissioningError("CASE_FAILED", `Failed to start CLI: ${error.message}`));
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function collectTargets(cases: readonly CommissioningCase[]): readonly TargetSpec[] {
  const specs: TargetSpec[] = [];
  for (const current of cases) {
    if (current.touchedObjects !== undefined) specs.push(...current.touchedObjects);
    if (current.kind === "device_registry_update" && current.deviceId !== undefined && current.deviceId.trim() !== "") {
      specs.push({ kind: "device", deviceId: current.deviceId });
    }
  }
  return specs;
}

export async function runCommissioning(
  config: CommissioningConfig,
  cases: readonly CommissioningCase[],
): Promise<CommissioningReport> {
  if (config.runId.trim() === "") {
    throw new CommissioningError("INVALID_CONFIG", "runId must be a non-empty string");
  }
  const token = requireConfiguredToken(config.token);
  const origin = validateOrigin(config.origin).origin;
  const disposableDeviceIds = config.disposableDeviceIds ?? [];
  for (const current of cases) {
    if (current.kind === "device_registry_update") {
      assertDisposableDevice(disposableDeviceIds, current.deviceId, current.id);
    }
  }
  const client = createCommissioningClient({
    origin,
    token,
    ...(config.userAgent === undefined ? {} : { userAgent: config.userAgent }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    ...(config.caFile === undefined ? {} : { caFile: config.caFile }),
  });
  const baseline = await captureBaseline(client, collectTargets(cases));
  const cliCommand = config.cliCommand ?? [process.execPath, "dist/cli.js"];
  const resolvedConfig: ResolvedCommissioningConfig = {
    origin,
    runId: config.runId,
    disposableDeviceIds,
    profile: config.profile,
    cliCommand,
    caFile: config.caFile,
  };
  const context: CaseContext = {
    client,
    config: resolvedConfig,
    runCli: (args, input) => {
      requireConfiguredToken(token);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(config.caFile === undefined ? {} : { NODE_EXTRA_CA_CERTS: config.caFile }),
        ...(config.cliEnv ?? {}),
      };
      return spawnCli(cliCommand, args, env, input);
    },
    assertDisposableDevice: (deviceId, caseId) => assertDisposableDevice(disposableDeviceIds, deviceId, caseId),
  };
  const completedCases: string[] = [];
  for (const current of cases) {
    if (current.kind === "device_registry_update") {
      assertDisposableDevice(disposableDeviceIds, current.deviceId, current.id);
    }
    await current.run(context);
    await verifyNoUnexpectedChanges(client, baseline, current.id);
    completedCases.push(current.id);
  }
  return {
    runId: config.runId,
    completedCases,
    baselineNotificationCount: baseline.notifications.length,
    trackedObjects: baseline.targets.map((target) => target.key),
  };
}
