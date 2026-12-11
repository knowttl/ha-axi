import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as requestHttp, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { z } from "zod";
import { grantIdSchema } from "../../src/core/registry/types.ts";
import { assertHaYamlEnvironment, createRunBackup, loadRunBackupFiles } from "./backup-config.ts";
import { hostedRest, hostedWs, routeHostedRest, routeHostedWs } from "./hosted.ts";

export const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9_]{0,31}$/;

export type CommissioningErrorCode =
  | "UNAUTHENTICATED_REQUEST_REFUSED"
  | "UNEXPECTED_STATE_CHANGE"
  | "DISPOSABLE_DEVICE_REQUIRED"
  | "INVALID_CONFIG"
  | "UPSTREAM_ERROR";

export class CommissioningError extends Error {
  readonly code: CommissioningErrorCode;
  readonly wsErrorCode?: string;
  readonly axiErrorCode?: string;

  constructor(code: CommissioningErrorCode, message: string, wsErrorCode?: string, axiErrorCode?: string) {
    super(message);
    this.name = "CommissioningError";
    this.code = code;
    if (wsErrorCode !== undefined) this.wsErrorCode = wsErrorCode;
    if (axiErrorCode !== undefined) this.axiErrorCode = axiErrorCode;
  }
}

export function assertValidRunId(runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new CommissioningError(
      "INVALID_CONFIG",
      `Invalid runId "${runId}": must be a 1-32 character lowercase slug matching ${RUN_ID_PATTERN.source}`,
    );
  }
  return runId;
}

export const artiumConfigSchema = z.strictObject({
  url: z.url(),
  credentialFile: z.string().min(1),
  caFile: z.string().min(1).optional(),
  instance: z.string().min(1).optional(),
  expectedToolVersion: z.string().min(1).optional(),
  readOnlyInstance: z.string().min(1).optional(),
  readOnlyCredentialFile: z.string().min(1).optional(),
  readGrantCredentialFile: z.string().min(1).optional(),
});

export type ArtiumConfig = z.infer<typeof artiumConfigSchema>;

export const commissioningConfigSchema = z.strictObject({
  origin: z.url(),
  runId: z.string().regex(RUN_ID_PATTERN, "runId must be a 1-32 character lowercase slug of letters, digits and underscores"),
  tokenEnv: z.string().min(1).optional(),
  tokenFile: z.string().min(1).optional(),
  disposableDeviceId: z.string().min(1).optional(),
  disposableDeviceIds: z.array(z.string().min(1)).optional(),
  backupAgentId: z.string().min(1).optional(),
  allowWrites: z.boolean().default(false),
  cases: z.array(z.string().min(1)).optional(),
  dispatch: z.enum(["local", "artium"]).optional(),
  artium: artiumConfigSchema.optional(),
}).refine((config) => (config.dispatch === "artium") === (config.artium !== undefined), {
  error: "dispatch \"artium\" requires an artium block, and an artium block requires dispatch \"artium\"",
});

export type CommissioningConfig = z.infer<typeof commissioningConfigSchema>;

export type LiveRestRequest = {
  readonly method: string;
  readonly path: string;
  readonly body?: string | Buffer;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
};

export type LiveRestResponse = {
  readonly status: number;
  readonly contentType: string;
  readonly text: string;
  readonly body: Buffer;
};

export type RegistryKind = "device" | "entity" | "area" | "floor" | "label";

export type TouchedTarget =
  | { readonly kind: RegistryKind; readonly id: string }
  | { readonly kind: "custom"; readonly id: string; readonly read: (client: LiveClient) => Promise<unknown> };

export type AxiCliRunOptions = {
  readonly input?: string;
  readonly readOnly?: boolean;
};

export type AxiCliResult = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type AxiCliRunner = (
  args: readonly string[],
  runOptions?: AxiCliRunOptions,
) => Promise<AxiCliResult>;

export type LiveClientOptions = {
  readonly origin: string;
  readonly token: string | undefined;
  readonly userAgent?: string;
  readonly caFile?: string;
  readonly disposableDeviceIds?: ReadonlySet<string>;
  readonly allowWrites?: boolean;
  readonly runAxi?: AxiCliRunner;
  readonly hostedWrites?: boolean;
};

export type LiveClient = {
  readonly origin: string;
  rest(request: LiveRestRequest): Promise<LiveRestResponse>;
  ws(type: string, payload?: Readonly<Record<string, unknown>>, timeoutMs?: number): Promise<unknown>;
  runAxi(args: readonly string[], runOptions?: AxiCliRunOptions): Promise<AxiCliResult>;
  readNotifications(): Promise<readonly Readonly<Record<string, unknown>>[]>;
  readRegistry(kind: RegistryKind): Promise<readonly Readonly<Record<string, unknown>>[]>;
  updateDeviceRegistry(deviceId: string | undefined, changes: Readonly<Record<string, unknown>>, probeId: string): Promise<unknown>;
};

export type CommissioningCaseContext = {
  readonly runId: string;
  readonly disposableDeviceId?: string;
  readonly backupFiles?: ReadonlyMap<string, string>;
  readonly pythonBin?: string;
  readonly postCleanupWaitMs: number;
  readonly postCleanupPollMs: number;
  readonly record: (evidence: Readonly<Record<string, unknown>>) => void;
};

export type CommissioningCase = {
  readonly id: string;
  readonly writes: boolean;
  readonly yamlBacked?: boolean;
  readonly deviceRegistryUpdate?: { readonly probeId: string; readonly deviceId?: string };
  readonly targets?: readonly TouchedTarget[];
  readonly run: (client: LiveClient, context: CommissioningCaseContext) => Promise<void>;
};

export type CommissioningSummary = {
  readonly runId: string;
  readonly completedCases: readonly string[];
  readonly baselineNotificationCount: number;
  readonly backupId?: string;
  readonly evidence: readonly Readonly<Record<string, unknown>>[];
};

const DEFAULT_USER_AGENT = "ha-axi/commissioning";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_POST_CLEANUP_WAIT_MS = 400;
const DEFAULT_POST_CLEANUP_POLL_MS = 25;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CLI_ENTRY_PATH = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const ALL_WRITE_GRANTS: readonly string[] = grantIdSchema.options;

const REGISTRY_LIST_TYPE: Readonly<Record<RegistryKind, string>> = {
  device: "config/device_registry/list",
  entity: "config/entity_registry/list",
  area: "config/area_registry/list",
  floor: "config/floor_registry/list",
  label: "config/label_registry/list",
};

const REGISTRY_KEY: Readonly<Record<RegistryKind, string>> = {
  device: "id",
  entity: "entity_id",
  area: "area_id",
  floor: "floor_id",
  label: "label_id",
};

const recordArraySchema = z.array(z.record(z.string(), z.unknown()));
const wsFrameSchema = z.object({ type: z.string(), id: z.unknown().optional() });
const wsResultSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true), result: z.unknown() }),
  z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);

function assertValidOrigin(origin: string): URL {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new CommissioningError("INVALID_CONFIG", `Invalid Home Assistant origin: ${origin}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CommissioningError("INVALID_CONFIG", `Unsupported origin protocol: ${url.protocol}`);
  }
  return url;
}

export function assertAuthenticatedToken(token: string | undefined, origin: string): string {
  const trimmed = token?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new CommissioningError(
      "UNAUTHENTICATED_REQUEST_REFUSED",
      `Refused to send unauthenticated request to ${origin}: a configured token is required`,
    );
  }
  return trimmed;
}

export function resolveConfiguredToken(config: CommissioningConfig, env: NodeJS.ProcessEnv = process.env): string {
  if (config.tokenEnv !== undefined) {
    return assertAuthenticatedToken(env[config.tokenEnv], config.origin);
  }
  if (config.tokenFile !== undefined) {
    let raw: string;
    try {
      raw = readFileSync(config.tokenFile, "utf8");
    } catch {
      throw new CommissioningError(
        "UNAUTHENTICATED_REQUEST_REFUSED",
        `Refused to send unauthenticated request to ${config.origin}: configured token file could not be read`,
      );
    }
    return assertAuthenticatedToken(raw, config.origin);
  }
  throw new CommissioningError(
    "UNAUTHENTICATED_REQUEST_REFUSED",
    `Refused to send unauthenticated request to ${config.origin}: configure tokenEnv or tokenFile`,
  );
}

export function disposableDevices(config: CommissioningConfig): ReadonlySet<string> {
  const ids = new Set<string>();
  if (config.disposableDeviceId !== undefined) ids.add(config.disposableDeviceId);
  for (const id of config.disposableDeviceIds ?? []) ids.add(id);
  return ids;
}

export function defaultDisposableDeviceId(config: CommissioningConfig): string | undefined {
  if (config.disposableDeviceId !== undefined) return config.disposableDeviceId;
  const list = config.disposableDeviceIds ?? [];
  return list.length === 1 ? list[0] : undefined;
}

export function assertDisposableDevice(allowed: ReadonlySet<string>, deviceId: string | undefined, probeId: string): string {
  const trimmed = deviceId?.trim() ?? "";
  if (trimmed.length === 0 || !allowed.has(trimmed)) {
    throw new CommissioningError(
      "DISPOSABLE_DEVICE_REQUIRED",
      `Refused ${probeId}: device registry update probes require a device marked disposable in the run configuration`,
    );
  }
  return trimmed;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortValue(item));
  if (!isPlainRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    result[key] = sortValue(value[key]);
  }
  return result;
}

export function stripDeviceManagedFields(value: unknown): unknown {
  if (!isPlainRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (key === "modified_at") continue;
    result[key] = value[key];
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function canonicalTargetSnapshot(value: unknown, target: TouchedTarget): string {
  const normalized = target.kind === "device" ? stripDeviceManagedFields(value) : value;
  return canonicalJson(normalized);
}

function notificationKey(entry: Readonly<Record<string, unknown>>): string {
  const id = entry["notification_id"];
  return typeof id === "string" ? id : canonicalJson(entry);
}

function sortNotifications(items: readonly Readonly<Record<string, unknown>>[]): readonly Readonly<Record<string, unknown>>[] {
  return [...items].sort((left, right) => notificationKey(left).localeCompare(notificationKey(right)));
}

function diffNotifications(
  before: readonly Readonly<Record<string, unknown>>[],
  after: readonly Readonly<Record<string, unknown>>[],
): string {
  const beforeMap = new Map(before.map((item) => [notificationKey(item), canonicalJson(item)]));
  const afterMap = new Map(after.map((item) => [notificationKey(item), canonicalJson(item)]));
  const added = [...afterMap.keys()].filter((id) => !beforeMap.has(id));
  const removed = [...beforeMap.keys()].filter((id) => !afterMap.has(id));
  const changed = [...afterMap.entries()].filter(([id, snap]) => beforeMap.has(id) && beforeMap.get(id) !== snap).map(([id]) => id);
  const parts: string[] = [];
  if (added.length > 0) parts.push(`added [${added.join(", ")}]`);
  if (removed.length > 0) parts.push(`removed [${removed.join(", ")}]`);
  if (changed.length > 0) parts.push(`changed [${changed.join(", ")}]`);
  return parts.join("; ");
}

function readResponseBuffer(response: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => chunks.push(chunk));
    response.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    response.on("error", reject);
  });
}

export function createLiveClient(options: LiveClientOptions): LiveClient {
  const baseUrl = assertValidOrigin(options.origin);
  const token = assertAuthenticatedToken(options.token, options.origin);
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const ca = options.caFile === undefined ? undefined : readFileSync(options.caFile, "utf8");
  const allowedDevices = options.disposableDeviceIds ?? new Set<string>();

  const rest = async (request: LiveRestRequest): Promise<LiveRestResponse> => {
    const activeToken = assertAuthenticatedToken(token, options.origin);
    if (options.hostedWrites === true && routeHostedRest(request) === "hosted") return hostedRest(runAxi, request);
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      if (name.toLowerCase() === "authorization" && value !== `Bearer ${activeToken}`) {
        throw new CommissioningError(
          "UNAUTHENTICATED_REQUEST_REFUSED",
          `Refused REST ${request.method} ${request.path} to ${options.origin}: overriding authorization header is not allowed`,
        );
      }
    }
    const url = new URL(request.path, baseUrl);
    if (url.origin !== baseUrl.origin) {
      throw new CommissioningError(
        "INVALID_CONFIG",
        `Refused REST ${request.method} ${request.path}: resolved origin ${url.origin} does not match configured origin ${baseUrl.origin}`,
      );
    }
    const https = url.protocol === "https:";
    const body = request.body === undefined ? undefined : Buffer.isBuffer(request.body) ? request.body : Buffer.from(request.body, "utf8");
    const signal = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const reqOptions = {
        method: request.method,
        signal,
        rejectUnauthorized: true,
        ...(ca === undefined ? {} : { ca }),
      };
      const outgoing = https ? requestHttps(url, reqOptions, resolve) : requestHttp(url, { method: request.method, signal }, resolve);
      outgoing.once("error", reject);
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        if (name.toLowerCase() === "authorization") continue;
        outgoing.setHeader(name, value);
      }
      outgoing.setHeader("user-agent", userAgent);
      outgoing.setHeader("authorization", `Bearer ${activeToken}`);
      if (body !== undefined) {
        if (outgoing.getHeader("content-type") === undefined) outgoing.setHeader("content-type", "application/json");
        outgoing.setHeader("content-length", String(body.byteLength));
      }
      outgoing.end(body);
    });
    const status = response.statusCode ?? 0;
    if (REDIRECT_STATUSES.has(status)) {
      response.destroy();
      throw new CommissioningError("UPSTREAM_ERROR", `${request.method} ${request.path} was redirected (HTTP ${String(status)})`);
    }
    const responseBody = await readResponseBuffer(response);
    const text = responseBody.toString("utf8");
    const rawType = response.headers["content-type"];
    const contentType = typeof rawType === "string" ? rawType : "";
    return { status, contentType, text, body: responseBody };
  };

  const ws = (type: string, payload: Readonly<Record<string, unknown>> = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> => {
    const activeToken = assertAuthenticatedToken(token, options.origin);
    if (type === "config/device_registry/update") {
      const targetId = typeof payload["device_id"] === "string" ? payload["device_id"] : undefined;
      assertDisposableDevice(allowedDevices, targetId, "config/device_registry/update");
    }
    if (options.hostedWrites === true && routeHostedWs(type) === "hosted") return hostedWs(runAxi, type, payload);
    const url = new URL("/api/websocket", baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(url, {
        headers: { "user-agent": userAgent },
        perMessageDeflate: false,
        followRedirects: false,
        rejectUnauthorized: true,
        ...(ca === undefined ? {} : { ca }),
      });
      const finish = (outcome: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: Error }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.terminate();
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", `WebSocket command ${type} timed out`) });
      }, timeoutMs);
      socket.on("error", (error) => {
        finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", `WebSocket command ${type} failed: ${error.message}`) });
      });
      socket.on("close", () => {
        finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", `WebSocket closed during ${type}`) });
      });
      socket.on("message", (raw: Buffer) => {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw.toString("utf8"));
        } catch {
          finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", `WebSocket command ${type} returned invalid JSON`) });
          return;
        }
        const frame = wsFrameSchema.safeParse(parsedJson);
        if (!frame.success) {
          finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", `WebSocket command ${type} returned malformed frame`) });
          return;
        }
        if (frame.data.type === "auth_required") {
          socket.send(JSON.stringify({ type: "auth", access_token: activeToken }));
          return;
        }
        if (frame.data.type === "auth_invalid") {
          finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", "WebSocket authentication failed") });
          return;
        }
        if (frame.data.type === "auth_ok") {
          socket.send(JSON.stringify({ ...payload, id: 1, type }));
          return;
        }
        if (frame.data.type === "event") return;
        if (frame.data.type === "result" && frame.data.id === 1) {
          const result = wsResultSchema.safeParse(parsedJson);
          if (!result.success) {
            finish({ ok: false, error: new CommissioningError("UPSTREAM_ERROR", `WebSocket command ${type} returned unexpected result shape`) });
            return;
          }
          if (result.data.success) finish({ ok: true, value: result.data.result });
          else finish({
            ok: false,
            error: new CommissioningError(
              "UPSTREAM_ERROR",
              `WebSocket command ${type} failed (${result.data.error.code}): ${result.data.error.message}`,
              result.data.error.code,
            ),
          });
        }
      });
    });
  };

  const readNotifications = async (): Promise<readonly Readonly<Record<string, unknown>>[]> => {
    const raw = await ws("persistent_notification/get");
    const parsed = recordArraySchema.safeParse(raw);
    if (!parsed.success) {
      throw new CommissioningError("UPSTREAM_ERROR", "persistent_notification/get did not return an array of notification records");
    }
    return sortNotifications(parsed.data);
  };

  const readRegistry = async (kind: RegistryKind): Promise<readonly Readonly<Record<string, unknown>>[]> => {
    const raw = await ws(REGISTRY_LIST_TYPE[kind]);
    const parsed = recordArraySchema.safeParse(raw);
    if (!parsed.success) {
      throw new CommissioningError("UPSTREAM_ERROR", `${REGISTRY_LIST_TYPE[kind]} did not return an array of records`);
    }
    return parsed.data;
  };

  const updateDeviceRegistry = async (
    deviceId: string | undefined,
    changes: Readonly<Record<string, unknown>>,
    probeId: string,
  ): Promise<unknown> => {
    const verifiedId = assertDisposableDevice(allowedDevices, deviceId, probeId);
    return ws("config/device_registry/update", { device_id: verifiedId, ...changes });
  };

  const runAxi = async (
    args: readonly string[],
    runOptions?: AxiCliRunOptions,
  ): Promise<AxiCliResult> => {
    const activeToken = assertAuthenticatedToken(token, options.origin);
    if (args[0] === "registries" && args[1] === "devices" && args[2] === "update") {
      const targetId = args[3]?.startsWith("-") === true ? undefined : args[3];
      assertDisposableDevice(allowedDevices, targetId, "registries devices update");
    }
    if (options.runAxi !== undefined) {
      return options.runAxi(args, runOptions);
    }
    const home = mkdtempSync(join(tmpdir(), "ha-axi-commissioning-cli-"));
    try {
      const configDir = join(home, ".config", "ha-axi");
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const profile = {
        origin: baseUrl.origin,
        ...(baseUrl.protocol === "http:" ? { allowInsecureHttp: true } : {}),
        token: { env: "HA_AXI_TOKEN" },
        writes: { allowWrites: options.allowWrites ?? false, operations: [...ALL_WRITE_GRANTS] },
      };
      writeFileSync(
        join(configDir, "config.json"),
        JSON.stringify({ version: 1, defaultProfile: "commissioning", profiles: { commissioning: profile } }),
        { mode: 0o600 },
      );
      const inherited = Object.entries(process.env).filter(
        ([key]) => !/^(?:HA_AXI_|XDG_|APPDATA$|LOCALAPPDATA$|USERPROFILE$|HOME$|NODE_EXTRA_CA_CERTS$|NODE_TLS_REJECT_UNAUTHORIZED$)/i.test(key),
      );
      const inheritedCa = process.env["NODE_EXTRA_CA_CERTS"];
      const caPath = options.caFile ?? inheritedCa;
      const env: NodeJS.ProcessEnv = {
        ...Object.fromEntries(inherited),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "Roaming"),
        LOCALAPPDATA: join(home, "Local"),
        HA_AXI_TOKEN: activeToken,
        ...(runOptions?.readOnly === true ? { HA_AXI_READ_ONLY: "true" } : {}),
        ...(caPath === undefined ? {} : { NODE_EXTRA_CA_CERTS: caPath }),
      };
      return await new Promise<AxiCliResult>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_ENTRY_PATH, ...args], { stdio: "pipe", env });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({ code, stdout, stderr });
        });
        child.stdin.end(runOptions?.input);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  return { origin: options.origin, rest, ws, runAxi, readNotifications, readRegistry, updateDeviceRegistry };
}

async function readTarget(client: LiveClient, target: TouchedTarget): Promise<unknown> {
  if (target.kind === "custom") return target.read(client);
  const rows = await client.readRegistry(target.kind);
  const key = REGISTRY_KEY[target.kind];
  const found = rows.find((row) => row[key] === target.id);
  return found ?? null;
}

function targetKey(target: TouchedTarget): string {
  return `${target.kind}:${target.id}`;
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : JSON.stringify(value));
}

export async function runCommissioning(options: {
  readonly config: CommissioningConfig;
  readonly token: string | undefined;
  readonly cases: readonly CommissioningCase[];
  readonly caFile?: string;
  readonly runAxi?: AxiCliRunner;
  readonly hosted?: AxiCliRunner;
  readonly pythonBin?: string;
  readonly postCleanupWaitMs?: number;
  readonly postCleanupPollMs?: number;
  readonly backupWaitTimeoutMs?: number;
  readonly backupPollMs?: number;
}): Promise<CommissioningSummary> {
  const runStartedAtMs = Date.now();
  const parsedConfig = commissioningConfigSchema.safeParse(options.config);
  if (!parsedConfig.success) {
    const [issue] = parsedConfig.error.issues;
    throw new CommissioningError("INVALID_CONFIG", `Invalid commissioning config: ${issue?.message ?? "schema mismatch"}`);
  }
  const config = parsedConfig.data;
  assertValidRunId(config.runId);
  const allowedDevices = disposableDevices(config);
  const selectedDisposableDevice = defaultDisposableDeviceId(config);
  const hostedMode = config.dispatch === "artium";
  if (hostedMode !== (options.hosted !== undefined)) {
    throw new CommissioningError(
      "INVALID_CONFIG",
      hostedMode ? "dispatch \"artium\" needs an Artium dispatcher for ha-axi commands" : "An Artium dispatcher was supplied, but dispatch is not \"artium\"",
    );
  }
  const clientOptions: LiveClientOptions = {
    origin: config.origin,
    token: options.token,
    disposableDeviceIds: allowedDevices,
    allowWrites: config.allowWrites,
    ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
  };
  const client = createLiveClient(clientOptions);
  const runner = options.hosted ?? options.runAxi;
  const caseClient = createLiveClient({ ...clientOptions, ...(runner === undefined ? {} : { runAxi: runner }), hostedWrites: hostedMode });

  let selected: readonly CommissioningCase[];
  if (config.cases === undefined) {
    selected = options.cases;
  } else {
    const byId = new Map(options.cases.map((item) => [item.id, item]));
    const picked: CommissioningCase[] = [];
    for (const id of config.cases) {
      const found = byId.get(id);
      if (found === undefined) {
        throw new CommissioningError("INVALID_CONFIG", `Unknown commissioning case: ${id}`);
      }
      picked.push(found);
    }
    selected = picked;
  }

  for (const item of selected) {
    if (item.deviceRegistryUpdate !== undefined) {
      const targetDevice = item.deviceRegistryUpdate.deviceId ?? selectedDisposableDevice;
      assertDisposableDevice(allowedDevices, targetDevice, item.deviceRegistryUpdate.probeId);
    }
  }

  const firstWrite = selected.find((item) => item.writes);
  if (firstWrite !== undefined && !config.allowWrites) {
    throw new CommissioningError("INVALID_CONFIG", `Case ${firstWrite.id} performs writes, but allowWrites is false`);
  }
  const needsYamlBackup = selected.some((item) => item.yamlBacked === true);
  if (needsYamlBackup) {
    assertHaYamlEnvironment(options.pythonBin, "YAML-backed commissioning");
  }

  const baselineNotifications = await client.readNotifications();
  const baselineNotificationsCanonical = canonicalJson(baselineNotifications);

  const uniqueTargets = new Map<string, TouchedTarget>();
  for (const item of selected) {
    for (const target of item.targets ?? []) {
      uniqueTargets.set(targetKey(target), target);
    }
    if (item.deviceRegistryUpdate !== undefined) {
      const targetDevice = item.deviceRegistryUpdate.deviceId ?? selectedDisposableDevice;
      if (targetDevice !== undefined) {
        const target: TouchedTarget = { kind: "device", id: targetDevice };
        uniqueTargets.set(targetKey(target), target);
      }
    }
  }

  const baselineTargets = new Map<string, { readonly target: TouchedTarget; readonly snapshot: string }>();
  for (const [key, target] of uniqueTargets) {
    const initial = await readTarget(client, target);
    baselineTargets.set(key, { target, snapshot: canonicalTargetSnapshot(initial, target) });
  }

  const verifyNotifications = async (phase: string): Promise<void> => {
    const currentNotifications = await client.readNotifications();
    if (canonicalJson(currentNotifications) !== baselineNotificationsCanonical) {
      const details = diffNotifications(baselineNotifications, currentNotifications);
      throw new CommissioningError(
        "UNEXPECTED_STATE_CHANGE",
        `Stopped ${phase}: persistent notifications changed unexpectedly (${details})`,
      );
    }
  };

  if (uniqueTargets.size > 0) {
    await verifyNotifications("during baseline collection");
  }

  let backupFiles: ReadonlyMap<string, string> | undefined;
  let backupId: string | undefined;
  if (firstWrite !== undefined || needsYamlBackup) {
    const backupOptions = {
      runId: config.runId,
      agentId: config.backupAgentId ?? "backup.local",
      runStartedAtMs,
      ...(options.backupWaitTimeoutMs === undefined ? {} : { waitTimeoutMs: options.backupWaitTimeoutMs }),
      ...(options.backupPollMs === undefined ? {} : { pollMs: options.backupPollMs }),
    };
    const backup = await createRunBackup(client, backupOptions);
    backupId = backup.backupId;
    if (needsYamlBackup) backupFiles = await loadRunBackupFiles(client, backup, backupOptions);
  }
  const evidence: Readonly<Record<string, unknown>>[] = [];

  const verifyBaseline = async (caseId: string, isLastCase: boolean): Promise<void> => {
    await verifyNotifications(`after case ${caseId}`);

    for (const [key, baseline] of baselineTargets) {
      const current = await readTarget(client, baseline.target);
      if (canonicalTargetSnapshot(current, baseline.target) !== baseline.snapshot) {
        throw new CommissioningError(
          "UNEXPECTED_STATE_CHANGE",
          `Stopped after case ${caseId}: touched object ${key} was not restored to its pre-write state`,
        );
      }
    }

    if (isLastCase) {
      await verifyNotifications(`after target verification of case ${caseId}`);
    }
  };

  const postCleanupWaitMs = options.postCleanupWaitMs ?? DEFAULT_POST_CLEANUP_WAIT_MS;
  const postCleanupPollMs = options.postCleanupPollMs ?? DEFAULT_POST_CLEANUP_POLL_MS;
  const completedCases: string[] = [];
  for (let index = 0; index < selected.length; index += 1) {
    const item = selected[index];
    if (item === undefined) continue;
    const isLastCase = index === selected.length - 1;
    if (item.writes && backupId === undefined) {
      throw new CommissioningError("INVALID_CONFIG", `Case ${item.id} performs writes, but no fresh backup ID was recorded for this run`);
    }
    if (item.writes) {
      await verifyNotifications(`before case ${item.id}`);
    }
    let caseError: Error | undefined;
    try {
      await item.run(caseClient, {
        runId: config.runId,
        ...(selectedDisposableDevice === undefined ? {} : { disposableDeviceId: selectedDisposableDevice }),
        ...(backupFiles === undefined ? {} : { backupFiles }),
        ...(options.pythonBin === undefined ? {} : { pythonBin: options.pythonBin }),
        postCleanupWaitMs,
        postCleanupPollMs,
        record: (entry) => {
          evidence.push({ caseId: item.id, ...entry });
        },
      });
    } catch (error) {
      caseError = toError(error);
    }

    let driftError: CommissioningError | undefined;
    let verifyError: Error | undefined;
    try {
      await verifyBaseline(item.id, isLastCase);
    } catch (error) {
      if (error instanceof CommissioningError && error.code === "UNEXPECTED_STATE_CHANGE") {
        driftError = error;
      } else {
        verifyError = toError(error);
      }
    }

    if (caseError !== undefined) {
      if (driftError !== undefined) {
        throw new CommissioningError(
          "UNEXPECTED_STATE_CHANGE",
          `${driftError.message}; original case failure: ${caseError.message}`,
        );
      }
      if (verifyError !== undefined) {
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Case ${item.id} failed (${caseError.message}) and post-case baseline verification also failed (${verifyError.message})`,
        );
      }
      throw caseError;
    }
    if (driftError !== undefined) throw driftError;
    if (verifyError !== undefined) throw verifyError;

    completedCases.push(item.id);
  }

  return {
    runId: config.runId,
    completedCases,
    baselineNotificationCount: baselineNotifications.length,
    ...(backupId === undefined ? {} : { backupId }),
    evidence,
  };
}
