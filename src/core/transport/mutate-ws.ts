import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import { z } from "zod";
import { AxiError, errnoCode } from "../credentials/errors.ts";
import { authFailed, DEFAULT_TIMEOUT_MS, rejectedStatus, transportError, UNKNOWN_OUTCOME } from "./mutate.ts";
import { type Session, statusError } from "./rest.ts";
import type { WsRequest, WsResult } from "./ws.ts";

export const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const COMMAND_ID = 1;
const MAX_HANDSHAKE_BODY_BYTES = 64 * 1024;

const frameSchema = z.object({ type: z.string(), id: z.unknown().optional() });
const resultSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true), result: z.unknown().optional() }),
  z.object({ success: z.literal(false), error: z.looseObject({ code: z.string(), message: z.string() }) }),
]);

async function handshakeError(response: IncomingMessage, label: string): Promise<AxiError> {
  const rejected = rejectedStatus(response, label);
  if (rejected !== undefined) return rejected;
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const body: AsyncIterable<Buffer> = response;
    for await (const chunk of body) {
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size >= MAX_HANDSHAKE_BODY_BYTES) break;
    }
  } catch {
    chunks.length = 0;
  }
  return statusError(response.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"), label);
}

function resultOf(message: unknown, label: string): WsResult | AxiError {
  const parsed = resultSchema.safeParse(message);
  if (!parsed.success) return new AxiError("INVALID_RESPONSE", `${label} returned a result frame with an unexpected shape`);
  return parsed.data.success ? { success: true, result: parsed.data.result ?? null } : { success: false, error: parsed.data.error };
}

const text = (data: WebSocket.RawData): string =>
  (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString("utf8");

export function mutateWs(session: Session, request: WsRequest, effect: "read" | "write"): Promise<WsResult> {
  const url = new URL("/api/websocket", session.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const label = `WebSocket command ${request.type}`;
  return new Promise<WsResult>((resolve, reject) => {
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
      phase = "settled";
      clearTimeout(timer);
      socket.terminate();
      if (outcome instanceof AxiError) reject(outcome);
      else resolve(outcome);
    };
    const timer = setTimeout(() => {
      settle(transportError(undefined, session.origin, true, unknownOutcome()));
    }, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const handle = (message: unknown): void => {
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
        socket.send(JSON.stringify({ ...request.payload, id: COMMAND_ID, type: request.type }));
      } else if (type === "auth_invalid") {
        settle(authFailed(label, "auth_invalid"));
      } else if (type === "result" && id === COMMAND_ID && phase === "sent") {
        settle(resultOf(message, label));
      }
    };
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text(data));
      } catch {
        settle(new AxiError("INVALID_RESPONSE", `${label} received a WebSocket message that is not JSON`, unknownOutcome() ? [UNKNOWN_OUTCOME] : []));
        return;
      }
      const messages: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      for (const message of messages) handle(message);
    });
    socket.on("unexpected-response", (_request, response) => {
      void handshakeError(response, label).then(settle);
    });
    socket.on("error", (error) => {
      settle(errnoCode(error) === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
        ? new AxiError("UPSTREAM_ERROR", `${label} exceeded the ${String(MAX_WS_MESSAGE_BYTES)}-byte message limit`, unknownOutcome() ? [UNKNOWN_OUTCOME] : [])
        : transportError(error, session.origin, false, unknownOutcome()));
    });
    socket.on("close", (code) => {
      const sent = phase === "sent";
      const help = unknownOutcome() ? [UNKNOWN_OUTCOME] : sent ? [] : ["Check the profile origin and that Home Assistant is running"];
      const stage = sent ? "returned a result" : "was sent";
      settle(new AxiError("UPSTREAM_UNREACHABLE", `${session.origin} closed the connection before ${label} ${stage} (close code ${String(code)})`, help));
    });
  });
}
