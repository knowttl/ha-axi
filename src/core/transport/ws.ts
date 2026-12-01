import type { z } from "zod";
import { AxiError } from "../credentials/errors.ts";
import type { Redactor } from "../credentials/redact.ts";
import { mutateWs } from "./mutate-ws.ts";
import { type Session, validate } from "./rest.ts";

export const WS_READS = [
  "get_config",
  "get_states",
  "get_services",
  "system_log/list",
  "repairs/list_issues",
  "config_entries/get",
  "trace/list",
  "trace/get",
  "automation/config",
  "lovelace/dashboards/list",
  "lovelace/config",
  "lovelace/resources",
  "config/entity_registry/list",
  "config/device_registry/list",
  "config/area_registry/list",
  "config/floor_registry/list",
  "config/label_registry/list",
  "input_boolean/list",
  "input_number/list",
  "input_text/list",
  "input_select/list",
  "input_datetime/list",
  "input_button/list",
  "counter/list",
  "timer/list",
  "schedule/list",
  "search/related",
] as const;

export type WsRead = (typeof WS_READS)[number];
export type WsPayload = Readonly<Record<string, unknown>>;
export type WsRequest = { readonly type: string; readonly payload: WsPayload; readonly timeoutMs?: number };
export type WsReadRequest = WsRequest & { readonly type: WsRead };
export type WsResult =
  | { readonly success: true; readonly result: unknown }
  | { readonly success: false; readonly error: { readonly code: string; readonly message: string } };

export const isWsRead = (type: string): type is WsRead => WS_READS.some((read) => read === type);

export const readWs = (session: Session, request: WsReadRequest): Promise<WsResult> => mutateWs(session, request, "read");

export async function readWsJson<T>(session: Session, request: WsReadRequest, schema: z.ZodType<T>, redactor: Redactor): Promise<T> {
  const label = `WebSocket command ${request.type}`;
  const reply = await readWs(session, request);
  if (reply.success) return validate(reply.result, schema, label);
  const message = `${label} failed (${redactor.text(reply.error.code)}): ${redactor.text(reply.error.message)}`;
  throw reply.error.code === "unauthorized"
    ? new AxiError("FORBIDDEN", message, ["Use a token from a Home Assistant administrator account"])
    : new AxiError("UPSTREAM_ERROR", message);
}
