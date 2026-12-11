import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { z } from "zod";
import { runAllProbeCases, type CliRunResult, type ProbeCaseResult } from "./probe/cases.ts";

export const HA_IMAGE = "ghcr.io/home-assistant/home-assistant:2026.11.3";
export const OPT_IN_FLAG = "--run-disposable-probe";
const ONBOARDING_TIMEOUT_MS = 120_000;
const LOOPBACK_BINDING = /^127\.0\.0\.1:(\d{1,5})$/;
const EXTERNAL_STATE_CANARY = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJoYV9heGlfcHJvYmVfc3RhdGUifQ.c2lnbmF0dXJl";

export class ProbeOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeOriginError";
  }
}

export type ProbeCliOptions = {
  readonly runDisposableProbe: true;
  readonly summaryJsonPath?: string | undefined;
};

export type DisposableProbeOptions = {
  readonly dockerBin?: string | undefined;
  readonly cliEntry?: string | undefined;
  readonly onboardingTimeoutMs?: number | undefined;
  readonly skipLiveChecks?: boolean | undefined;
  readonly onContainerStarted?: ((containerId: string, origin: string) => void | Promise<void>) | undefined;
};

export type ProbeSummary = {
  readonly image: string;
  readonly bindHost: "127.0.0.1";
  readonly discoveryDisabled: true;
  readonly onboardingDurationMs: number;
  readonly cases: readonly ProbeCaseResult[];
  readonly secretCanaryClean: boolean;
  readonly containerRemoved: boolean;
};

const onboardingUserSchema = z.object({ auth_code: z.string().min(1) });
const tokenResponseSchema = z.object({ access_token: z.string().min(1) });
const wsFrameSchema = z.object({
  type: z.string(),
  id: z.number().optional(),
  success: z.boolean().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

export function parseProbeArgs(argv: readonly string[]): ProbeCliOptions {
  let optedIn = false;
  let summaryJsonPath: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === OPT_IN_FLAG) {
      optedIn = true;
    } else if (arg === "--summary-json") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new ProbeOriginError("--summary-json requires a file path");
      }
      summaryJsonPath = next;
      index += 1;
    } else if (
      arg === "--origin" ||
      arg.startsWith("--origin=") ||
      arg === "--url" ||
      arg.startsWith("--url=") ||
      arg === "--host" ||
      arg.startsWith("--host=") ||
      arg === "--profile" ||
      arg.startsWith("--profile=") ||
      arg === "--config" ||
      arg.startsWith("--config=")
    ) {
      throw new ProbeOriginError(
        `Refusing argument ${arg}: the probe only targets the disposable 127.0.0.1 container it starts itself`,
      );
    } else {
      throw new ProbeOriginError(`Unknown or disallowed probe argument: ${arg}`);
    }
  }
  if (!optedIn) {
    throw new ProbeOriginError(
      `Refusing to start disposable container without explicit opt-in flag ${OPT_IN_FLAG}`,
    );
  }
  return { runDisposableProbe: true, summaryJsonPath };
}

function parseStrictLoopbackOrigin(origin: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new ProbeOriginError(`Invalid ${label} URL: ${origin}`);
  }
  const portNum = Number(parsed.port);
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !Number.isInteger(portNum) ||
    portNum < 1 ||
    portNum > 65535 ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new ProbeOriginError(
      `Refusing non-disposable ${label} origin ${parsed.origin}: only http://127.0.0.1:<ephemeral-port> is allowed`,
    );
  }
  return parsed;
}

export function assertDisposableOrigin(candidateUrl: string, expectedOrigin: string): URL {
  const expected = parseStrictLoopbackOrigin(expectedOrigin, "expected disposable");
  const candidate = parseStrictLoopbackOrigin(candidateUrl, "target");
  if (candidate.origin !== expected.origin) {
    throw new ProbeOriginError(
      `Refusing origin ${candidate.origin}: does not match disposable container origin ${expected.origin}`,
    );
  }
  return candidate;
}

export function parseDockerLoopbackPort(portOutput: string): string {
  const lines = portOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new ProbeOriginError("docker port returned no host binding for 8123/tcp");
  }
  let matchedPort: string | undefined;
  for (const line of lines) {
    const match = LOOPBACK_BINDING.exec(line);
    if (match === null) {
      throw new ProbeOriginError(`Refusing non-loopback container binding: ${line}`);
    }
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ProbeOriginError(`Refusing invalid container port: ${line}`);
    }
    matchedPort = `http://127.0.0.1:${String(port)}`;
  }
  if (matchedPort === undefined) {
    throw new ProbeOriginError("Could not determine 127.0.0.1 container port");
  }
  return matchedPort;
}

function buildMinimalConfigurationYaml(): string {
  return [
    "homeassistant:",
    "  name: Probe",
    "  unit_system: metric",
    "  time_zone: UTC",
    "config:",
    "local_todo:",
    "group:",
    "workday:",
    "ha_axi_probe:",
    "",
  ].join("\n");
}

function mintLongLivedToken(wsUrl: string, accessToken: string): Promise<string> {
  return new Promise((resolveToken, rejectToken) => {
    const ws = new WebSocket(wsUrl);
    const timeout = setTimeout(() => {
      ws.terminate();
      rejectToken(new Error("Timed out minting throwaway long-lived access token"));
    }, 15_000);
    const finish = (err?: Error, token?: string): void => {
      clearTimeout(timeout);
      ws.close();
      if (err !== undefined) rejectToken(err);
      else if (token !== undefined) resolveToken(token);
      else rejectToken(new Error("Missing token result"));
    };
    ws.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
    ws.on("message", (raw) => {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8");
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        finish(new Error("Non-JSON WebSocket frame during onboarding"));
        return;
      }
      const frame = wsFrameSchema.safeParse(parsedJson);
      if (!frame.success) return;
      if (frame.data.type === "auth_required") {
        ws.send(JSON.stringify({ type: "auth", access_token: accessToken }));
      } else if (frame.data.type === "auth_ok") {
        ws.send(
          JSON.stringify({
            id: 1,
            type: "auth/long_lived_access_token",
            client_name: "ha-axi-disposable-probe",
            lifespan: 1,
          }),
        );
      } else if (frame.data.type === "auth_invalid") {
        finish(new Error("WebSocket auth failed during onboarding"));
      } else if (frame.data.type === "result" && frame.data.id === 1) {
        if (frame.data.success === true && typeof frame.data.result === "string" && frame.data.result.length > 0) {
          finish(undefined, frame.data.result);
        } else {
          finish(new Error(`auth/long_lived_access_token failed: ${frame.data.error?.message ?? "unknown"}`));
        }
      }
    });
  });
}

async function waitForOnboarding(origin: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/onboarding`, { method: "GET" });
      if (response.ok) return;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
      continue;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Disposable Home Assistant did not become ready within ${String(timeoutMs)}ms`);
}

async function completeOnboarding(origin: string): Promise<string> {
  const clientId = `${origin}/`;
  const password = randomBytes(16).toString("hex");
  const userResp = await fetch(`${origin}/api/onboarding/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      name: "Probe Admin",
      username: "probe_admin",
      password,
      language: "en",
    }),
  });
  if (!userResp.ok) {
    throw new Error(`Onboarding users step failed with HTTP ${String(userResp.status)}`);
  }
  const userData = onboardingUserSchema.parse(await userResp.json());

  const tokenResp = await fetch(`${origin}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: userData.auth_code,
      client_id: clientId,
    }),
  });
  if (!tokenResp.ok) {
    throw new Error(`Onboarding token exchange failed with HTTP ${String(tokenResp.status)}`);
  }
  const tokenData = tokenResponseSchema.parse(await tokenResp.json());
  const authHeaders = {
    authorization: `Bearer ${tokenData.access_token}`,
    "content-type": "application/json",
  };

  const wsUrl = `${origin.replace(/^http:/, "ws:")}/api/websocket`;
  const longLivedToken = await mintLongLivedToken(wsUrl, tokenData.access_token);

  for (const [path, body] of [
    ["/api/onboarding/core_config", {}],
    ["/api/onboarding/analytics", {}],
    ["/api/onboarding/integration", { client_id: clientId, redirect_uri: clientId }],
  ] as const) {
    const stepResp = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(body),
    });
    if (!stepResp.ok) {
      throw new Error(`Onboarding ${path} failed with HTTP ${String(stepResp.status)}`);
    }
  }

  const apiResp = await fetch(`${origin}/api/`, {
    method: "GET",
    headers: { authorization: `Bearer ${longLivedToken}` },
  });
  if (!apiResp.ok) {
    throw new Error(`GET /api/ with throwaway token failed with HTTP ${String(apiResp.status)}`);
  }
  return longLivedToken;
}

function buildIsolatedEnv(
  tempRoot: string,
  configPath: string,
  writeLogPath: string,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: tempRoot,
    TMPDIR: tempRoot,
    XDG_CONFIG_HOME: join(tempRoot, "xdg-config"),
    XDG_STATE_HOME: join(tempRoot, "xdg-state"),
    HA_AXI_CONFIG: configPath,
    HA_AXI_WRITE_LOG: writeLogPath,
  };
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  return env;
}

function spawnCli(
  cliEntry: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<CliRunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      rejectRun(err);
    });
    child.on("close", (code) => {
      resolveRun({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function assertNoCanaryLeak(haystacks: readonly string[], canaries: readonly string[]): boolean {
  for (const canary of canaries) {
    if (canary.length === 0) continue;
    for (const text of haystacks) {
      if (text.includes(canary)) {
        throw new Error("Canary secret leaked into probe output or write log");
      }
    }
  }
  return true;
}

export async function runDisposableProbe(options: DisposableProbeOptions = {}): Promise<ProbeSummary> {
  const dockerBin = options.dockerBin ?? "docker";
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const cliEntry = options.cliEntry ?? join(repoRoot, "src", "cli.ts");
  const componentSrc = join(scriptDir, "probe", "ha_axi_probe");

  const tempRoot = mkdtempSync(join(tmpdir(), "ha-axi-probe-"));
  const haConfigDir = join(tempRoot, "ha-config");
  const customComponentsDir = join(haConfigDir, "custom_components", "ha_axi_probe");
  const xdgConfigDir = join(tempRoot, "xdg-config");
  const xdgStateDir = join(tempRoot, "xdg-state");
  const secretsDir = join(tempRoot, "secrets");
  const payloadsDir = join(tempRoot, "payloads");
  mkdirSync(customComponentsDir, { recursive: true, mode: 0o755 });
  mkdirSync(xdgConfigDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  mkdirSync(payloadsDir, { recursive: true, mode: 0o700 });

  writeFileSync(join(haConfigDir, "configuration.yaml"), buildMinimalConfigurationYaml(), { mode: 0o644 });
  cpSync(componentSrc, customComponentsDir, { recursive: true });

  const tokenFilePath = join(secretsDir, "ha-token.txt");
  const secretFilePath = join(secretsDir, "probe-secret.txt");
  const secretFileValue = `probe-file-secret-${randomBytes(12).toString("hex")}`;
  const secretEnvValue = `probe-env-secret-${randomBytes(12).toString("hex")}`;
  writeFileSync(secretFilePath, `${secretFileValue}\n`, { mode: 0o600 });

  const configPath = join(tempRoot, "config.json");
  const writeLogPath = join(tempRoot, "writes.log");

  let containerId: string | undefined;
  let cleanedUp = false;
  let containerRemoved = false;

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (containerId !== undefined) {
      try {
        execFileSync(dockerBin, ["rm", "-f", containerId], { stdio: "ignore" });
        containerRemoved = true;
      } catch {
        containerRemoved = false;
      }
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      return;
    }
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const startedAt = Date.now();
  try {
    containerId = execFileSync(
      dockerBin,
      [
        "run",
        "-d",
        "-p",
        "127.0.0.1:0:8123",
        "-v",
        `${haConfigDir}:/config`,
        HA_IMAGE,
      ],
      { encoding: "utf8" },
    ).trim();
    if (containerId.length === 0) {
      throw new Error("docker run returned an empty container ID");
    }

    const portOutput = execFileSync(dockerBin, ["port", containerId, "8123/tcp"], { encoding: "utf8" });
    const origin = parseDockerLoopbackPort(portOutput);
    assertDisposableOrigin(origin, origin);

    if (options.onContainerStarted !== undefined) {
      await options.onContainerStarted(containerId, origin);
    }

    if (options.skipLiveChecks === true) {
      cleanup();
      return {
        image: HA_IMAGE,
        bindHost: "127.0.0.1",
        discoveryDisabled: true,
        onboardingDurationMs: Date.now() - startedAt,
        cases: [],
        secretCanaryClean: true,
        containerRemoved,
      };
    }

    await waitForOnboarding(origin, options.onboardingTimeoutMs ?? ONBOARDING_TIMEOUT_MS);
    const longLivedToken = await completeOnboarding(origin);
    const onboardingDurationMs = Date.now() - startedAt;
    writeFileSync(tokenFilePath, `${longLivedToken}\n`, { mode: 0o600 });

    const axiConfig = {
      version: 1,
      defaultProfile: "disposable",
      profiles: {
        disposable: {
          origin,
          token: { file: tokenFilePath },
          allowInsecureHttp: true,
          writes: {
            allowWrites: true,
            operations: ["integrations.flow", "integrations.manage", "integrations.delete"],
          },
        },
      },
    };
    writeFileSync(configPath, `${JSON.stringify(axiConfig, null, 2)}\n`, { mode: 0o600 });

    const capturedOutputs: string[] = [];
    const runCli = async (
      args: readonly string[],
      extraEnv?: Readonly<Record<string, string>>,
    ): Promise<CliRunResult> => {
      assertDisposableOrigin(origin, origin);
      const env = buildIsolatedEnv(tempRoot, configPath, writeLogPath, extraEnv);
      const res = await spawnCli(cliEntry, [...args, "--profile", "disposable"], env);
      capturedOutputs.push(res.stdout, res.stderr);
      return res;
    };

    const cases = await runAllProbeCases({
      origin,
      payloadsDir,
      secretFilePath,
      secretEnvName: "PROBE_SECRET_ENV",
      secretEnvValue,
      runCli,
      assertOrigin: (urlText) => assertDisposableOrigin(urlText, origin),
    });

    const writeLogText = readFileSync(writeLogPath, "utf8");
    const secretCanaryClean = assertNoCanaryLeak(
      [...capturedOutputs, writeLogText],
      [longLivedToken, secretEnvValue, secretFileValue, EXTERNAL_STATE_CANARY],
    );

    cleanup();
    const summary: ProbeSummary = {
      image: HA_IMAGE,
      bindHost: "127.0.0.1",
      discoveryDisabled: true,
      onboardingDurationMs,
      cases,
      secretCanaryClean,
      containerRemoved,
    };
    assertNoCanaryLeak([JSON.stringify(summary)], [longLivedToken, secretEnvValue, secretFileValue, EXTERNAL_STATE_CANARY]);
    return summary;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

async function main(): Promise<void> {
  const cliOptions = parseProbeArgs(process.argv.slice(2));
  const summary = await runDisposableProbe();
  const rendered = `${JSON.stringify(summary, null, 2)}\n`;
  if (cliOptions.summaryJsonPath !== undefined) {
    writeFileSync(cliOptions.summaryJsonPath, rendered, { mode: 0o644 });
  }
  process.stdout.write(rendered);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = err instanceof ProbeOriginError ? 2 : 1;
  });
}
