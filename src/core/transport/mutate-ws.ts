import type { IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import { AxiError, errnoCode } from "../credentials/errors.ts";
import { authFailed, DEFAULT_TIMEOUT_MS, rejectedStatus, transportError, UNKNOWN_OUTCOME, withheld } from "./mutate.ts";
import { type Session, statusError } from "./rest.ts";
import type { WsPayload, WsRequest, WsResult } from "./ws.ts";

const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const COMMAND_ID = 1;
const MAX_HANDSHAKE_BODY_BYTES = 64 * 1024;
const UPGRADE_HELP = "Allow WebSocket upgrades on /api/websocket in Home Assistant and any proxy";

const frameSchema = z.object({ type: z.string(), id: z.unknown().optional() });
const vendorErrorSchema = z.custom<Extract<WsResult, { success: false }>["error"]>((value) =>
  typeof value === "object" && value !== null &&
  "code" in value && typeof value.code === "string" &&
  "message" in value && typeof value.message === "string",
);
const resultSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true), result: z.unknown().nonoptional() }),
  z.object({ success: z.literal(false), error: vendorErrorSchema }),
]);

async function handshakeBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const body: AsyncIterable<Buffer> = response;
    for await (const chunk of body) {
      chunks.push(chunk.subarray(0, MAX_HANDSHAKE_BODY_BYTES - size));
      size += chunk.byteLength;
      if (size >= MAX_HANDSHAKE_BODY_BYTES) break;
    }
  } catch {
    return "";
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handshakeError(response: IncomingMessage, label: string, remainingMs: number): Promise<AxiError> {
  const status = response.statusCode ?? 0;
  const rejected = rejectedStatus(response, label);
  if (rejected !== undefined) {
    return rejected.code === "AUTH_FAILED"
      ? new AxiError(rejected.code, `${label} upgrade was refused before authentication (HTTP ${String(status)})`, [UPGRADE_HELP])
      : rejected;
  }
  const body = status === 403 && remainingMs > 0
    ? await Promise.race([handshakeBody(response), delay(Math.min(1_000, remainingMs), "", { ref: false })])
    : "";
  return statusError(status, body, label, UPGRADE_HELP);
}

export function wirePayload(payload: WsPayload): WsPayload {
  try {
    const wire: unknown = JSON.parse(JSON.stringify(payload));
    if (typeof wire === "object" && wire !== null && !Array.isArray(wire)) return Object.fromEntries(Object.entries(wire));
  } catch {
    throw new AxiError("INVALID_ARGUMENT", "Payload cannot be serialized");
  }
  throw new AxiError("INVALID_ARGUMENT", "Payload cannot be serialized");
}

export function mutateWs(session: Session, request: WsRequest, effect: "read" | "write"): Promise<WsResult> {
  const url = new URL("/api/websocket", session.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const label = `WebSocket command ${request.type}`;
  return new Promise<WsResult>((resolve, reject) => {
    let command: string;
    try {
      command = JSON.stringify({ ...wirePayload(request.payload), id: COMMAND_ID, type: request.type });
    } catch (error) {
      reject(error instanceof AxiError ? error : new AxiError("INVALID_ARGUMENT", "Payload cannot be serialized"));
      return;
    }
    let phase: "connecting" | "authenticating" | "sent" | "settled" = "connecting";
    const socket = new WebSocket(url, {
      headers: { "user-agent": session.userAgent },
      maxPayload: MAX_WS_MESSAGE_BYTES,
      perMessageDeflate: false,
      followRedirects: false,
      rejectUnauthorized: true,
    });
    const unknownOutcome = (): boolean => effect === "write" && phase === "sent";
    const settle = (outcome: WsResult | AxiError): void => {
      if (phase === "settled") return;
      const invalidWriteReply = outcome instanceof AxiError && outcome.code === "INVALID_RESPONSE" && unknownOutcome();
      const sent = phase === "sent";
      phase = "settled";
      clearTimeout(timer);
      socket.terminate();
      if (outcome instanceof AxiError) reject(invalidWriteReply
        ? new AxiError(outcome.code, outcome.message, [...outcome.help, UNKNOWN_OUTCOME])
        : effect === "write" && !sent && !session.earlierRules ? withheld(outcome) : outcome);
      else resolve(outcome);
    };
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => {
      settle(transportError(undefined, session, true, phase === "sent", effect));
    }, timeoutMs);
    const handle = (message: unknown): void => {
      if (phase === "settled") return;
      const frame = frameSchema.safeParse(message);
      if (!frame.success) {
        settle(new AxiError("INVALID_RESPONSE", `${label} received a WebSocket message with no type`));
        return;
      }
      const { type, id } = frame.data;
      if (type === "auth_required" && phase === "connecting") {
        phase = "authenticating";
        socket.send(JSON.stringify({ type: "auth", access_token: session.token }));
      } else if (type === "auth_ok" && phase === "authenticating") {
        phase = "sent";
        socket.send(command);
      } else if (type === "auth_invalid") {
        settle(authFailed(label, "auth_invalid"));
      } else if (phase === "sent" && type === "result" && id !== COMMAND_ID) {
        if (!Number.isInteger(id)) settle(new AxiError("INVALID_RESPONSE", `${label} received a result frame without an integer id`));
      } else if (phase === "sent" && type === "result") {
        const reply = resultSchema.safeParse(message);
        if (!reply.success) settle(new AxiError("INVALID_RESPONSE", `${label} returned a result frame with an unexpected shape`));
        else settle(reply.data.success ? { success: true, result: reply.data.result } : { success: false, error: reply.data.error });
      } else if (phase === "sent" && request.type === "ping" && type === "pong" && id === COMMAND_ID) {
        settle({ success: true, result: null });
      }
    };
    socket.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") {
        settle(new AxiError("INVALID_RESPONSE", `${label} received a binary WebSocket message`));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        settle(new AxiError("INVALID_RESPONSE", `${label} received a WebSocket message that is not JSON`));
        return;
      }
      const messages: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      for (const message of messages) handle(message);
    });
    socket.on("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      void handshakeError(response, label, deadline - performance.now()).then(settle);
    });
    socket.on("error", (error) => {
      const code = errnoCode(error);
      if (code === "WS_ERR_INVALID_UTF8") {
        settle(new AxiError("INVALID_RESPONSE", `${label} received a WebSocket message with invalid UTF-8`));
      } else if (code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
        settle(new AxiError("UPSTREAM_ERROR", `${label} exceeded the ${String(MAX_WS_MESSAGE_BYTES)}-byte message limit`, unknownOutcome() ? [UNKNOWN_OUTCOME] : []));
      } else {
        settle(transportError(error, session, false, phase === "sent", effect));
      }
    });
    socket.on("close", (code) => {
      const sent = phase === "sent";
      const help = unknownOutcome() ? [UNKNOWN_OUTCOME] : sent ? [] : ["Check the profile origin and that Home Assistant is running"];
      const stage = sent ? "returned a result" : "was sent";
      settle(new AxiError("UPSTREAM_UNREACHABLE", `${session.origin} closed the connection before ${label} ${stage} (close code ${String(code)})`, help));
    });
  });
}
