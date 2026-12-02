import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import WebSocket, { type RawData } from "ws";
import { z } from "zod";
import { CommissioningError } from "./errors.ts";

const DEFAULT_USER_AGENT = "ha-axi/commissioning";
const DEFAULT_TIMEOUT_MS = 10_000;

const wsEnvelopeSchema = z.object({
  type: z.string(),
  id: z.number().optional(),
  success: z.boolean().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  message: z.string().optional(),
});

const configSchema = z.looseObject({
  version: z.string(),
  state: z.string(),
});

export type TransportConfig = {
  readonly origin: string;
  readonly token: string | undefined;
  readonly userAgent?: string;
  readonly timeoutMs?: number;
  readonly caFile?: string;
};

export type RestCall = {
  readonly method: string;
  readonly path: string;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
};

export type RestReply = {
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
};

export type CommissioningClient = {
  readonly origin: string;
  rest(call: RestCall): Promise<RestReply>;
  ws(type: string, payload?: Readonly<Record<string, unknown>>): Promise<unknown>;
  checkReachability(): Promise<{ readonly version: string; readonly state: string }>;
};

export function requireConfiguredToken(token: string | undefined): string {
  if (typeof token !== "string" || token.trim() === "") {
    throw new CommissioningError(
      "UNAUTHENTICATED_REQUEST_REFUSED",
      "Refusing to contact a live origin without a configured access token",
    );
  }
  return token;
}

export function validateOrigin(origin: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new CommissioningError("INVALID_CONFIG", "Origin must be a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CommissioningError("INVALID_CONFIG", "Origin must use http or https");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new CommissioningError("INVALID_CONFIG", "Origin must not include a path, query or fragment");
  }
  return parsed;
}

function loadCa(caFile: string | undefined): Buffer | undefined {
  const path = caFile ?? process.env["NODE_EXTRA_CA_CERTS"];
  return path !== undefined && path !== "" ? readFileSync(path) : undefined;
}

function parseJsonOrUndefined(text: string): unknown {
  if (text.trim() === "") return undefined;
  try {
    return z.unknown().parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function rawDataToText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export async function sendAuthenticatedRest(config: TransportConfig, call: RestCall): Promise<RestReply> {
  const token = requireConfiguredToken(config.token);
  const origin = validateOrigin(config.origin);
  for (const key of Object.keys(call.headers ?? {})) {
    if (key.toLowerCase() === "authorization") {
      throw new CommissioningError(
        "UNAUTHENTICATED_REQUEST_REFUSED",
        "Refusing request that overrides the configured Authorization header",
      );
    }
  }
  const url = new URL(call.path, origin);
  if (url.origin !== origin.origin) {
    throw new CommissioningError("INVALID_CONFIG", "Request path resolved outside the configured origin");
  }
  const userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bodyBuffer = call.body === undefined ? undefined : Buffer.from(call.body, "utf8");
  const headers: Record<string, string> = {
    ...(call.headers ?? {}),
    Authorization: `Bearer ${token}`,
    "User-Agent": userAgent,
    "Accept-Encoding": "identity",
    ...(bodyBuffer === undefined ? {} : { "Content-Length": String(bodyBuffer.byteLength) }),
  };
  const ca = origin.protocol === "https:" ? loadCa(config.caFile) : undefined;
  return new Promise<RestReply>((resolve, reject) => {
    const onResponse = (response: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: response.statusCode ?? 0, text, json: parseJsonOrUndefined(text) });
      });
      response.on("error", (error: Error) => {
        reject(new CommissioningError("TRANSPORT_ERROR", `REST response failed: ${error.message}`));
      });
    };
    const req =
      origin.protocol === "https:"
        ? httpsRequest(url, { method: call.method, headers, timeout: timeoutMs, rejectUnauthorized: true, ...(ca === undefined ? {} : { ca }) }, onResponse)
        : httpRequest(url, { method: call.method, headers, timeout: timeoutMs }, onResponse);
    req.on("timeout", () => {
      req.destroy(new Error("request timed out"));
    });
    req.on("error", (error: Error) => {
      reject(new CommissioningError("TRANSPORT_ERROR", `REST request failed: ${error.message}`));
    });
    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}

export async function sendAuthenticatedWs(
  config: TransportConfig,
  type: string,
  payload: Readonly<Record<string, unknown>> = {},
): Promise<unknown> {
  const token = requireConfiguredToken(config.token);
  const origin = validateOrigin(config.origin);
  const wsUrl = new URL("/api/websocket", origin);
  wsUrl.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  const userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ca = origin.protocol === "https:" ? loadCa(config.caFile) : undefined;
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const commandId = 1;
    const socket = new WebSocket(wsUrl, {
      headers: { "User-Agent": userAgent },
      handshakeTimeout: timeoutMs,
      rejectUnauthorized: true,
      ...(ca === undefined ? {} : { ca }),
    });
    const timer = setTimeout(() => {
      finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket command ${type} timed out`));
    }, timeoutMs);
    const finish = (outcome: CommissioningError | { readonly result: unknown }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.terminate();
      if (outcome instanceof CommissioningError) reject(outcome);
      else resolve(outcome.result);
    };
    socket.on("message", (raw: RawData) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToText(raw));
      } catch {
        finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket command ${type} received non-JSON frame`));
        return;
      }
      const frame = wsEnvelopeSchema.safeParse(parsed);
      if (!frame.success) {
        finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket command ${type} received malformed frame`));
        return;
      }
      if (frame.data.type === "auth_required") {
        socket.send(JSON.stringify({ type: "auth", access_token: token }));
        return;
      }
      if (frame.data.type === "auth_invalid") {
        finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket authentication rejected: ${frame.data.message ?? "invalid token"}`));
        return;
      }
      if (frame.data.type === "auth_ok") {
        socket.send(JSON.stringify({ ...payload, id: commandId, type }));
        return;
      }
      if (frame.data.type === "result" && frame.data.id === commandId) {
        if (frame.data.success === true) {
          finish({ result: frame.data.result });
        } else {
          const code = frame.data.error?.code ?? "unknown";
          const message = frame.data.error?.message ?? "command failed";
          finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket command ${type} failed (${code}): ${message}`));
        }
      }
    });
    socket.on("error", (error: Error) => {
      finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket error for ${type}: ${error.message}`));
    });
    socket.on("close", () => {
      finish(new CommissioningError("TRANSPORT_ERROR", `WebSocket closed before ${type} replied`));
    });
  });
}

export function createCommissioningClient(config: TransportConfig): CommissioningClient {
  requireConfiguredToken(config.token);
  const origin = validateOrigin(config.origin).origin;
  return {
    origin,
    rest: (call) => sendAuthenticatedRest(config, call),
    ws: (type, payload) => sendAuthenticatedWs(config, type, payload),
    checkReachability: async () => {
      const reply = await sendAuthenticatedRest(config, { method: "GET", path: "/api/config" });
      if (reply.status !== 200) {
        throw new CommissioningError("TRANSPORT_ERROR", `Authenticated reachability check returned HTTP ${String(reply.status)}`);
      }
      const parsed = configSchema.safeParse(reply.json);
      if (!parsed.success) {
        throw new CommissioningError("TRANSPORT_ERROR", "Authenticated reachability check returned an unexpected config payload");
      }
      return { version: parsed.data.version, state: parsed.data.state };
    },
  };
}
