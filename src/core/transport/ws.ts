import type { z } from "zod";
import { AxiError } from "../credentials/errors.ts";
import type { Redactor } from "../credentials/redact.ts";
import { UNKNOWN_OUTCOME } from "./mutate.ts";
import { mutateWs } from "./mutate-ws.ts";
import { type Session, validate } from "./rest.ts";

export const HOSTED_WS_READS = [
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

export const WS_READS = [
  "config/auth/list",
  "backup/config/info",
  "config_entries/get_single",
  "config_entries/flow/progress",
  "config_entries/subentries/list",
  ...HOSTED_WS_READS,
] as const;

export type WsRead = (typeof WS_READS)[number];
export type WsPayload = Readonly<Record<string, unknown>>;
export type WsRequest = { readonly type: string; readonly payload: WsPayload; readonly timeoutMs?: number };
export type WsReadRequest = WsRequest & { readonly type: WsRead };
export type WsResult =
  | { readonly success: true; readonly result: unknown }
  | { readonly success: false; readonly error: { readonly code: string; readonly message: string } };

export const isWsRead = (type: string, hosted: boolean): type is WsRead => (hosted ? HOSTED_WS_READS : WS_READS).some((read) => read === type);

export const readWs = (session: Session, request: WsReadRequest): Promise<WsResult> => mutateWs(session, request, "read");

export async function readWsJson<T>(session: Session, request: WsReadRequest, schema: z.ZodType<T>, redactor: Redactor): Promise<T> {
  const label = `WebSocket command ${request.type}`;
  const reply = await readWs(session, request);
  if (reply.success) return validate(reply.result, schema, label);
  throw wsFailure(label, reply.error, redactor);
}

const RUNS_ACTIONS = new Set(["call_service", "execute_script"]);

export function wsRefusal(session: Session, type: string, error: { readonly code: string; readonly message: string }, redactor: Redactor): AxiError | undefined {
  const denied = error.code === "unauthorized" || (error.code === "home_assistant_error" && error.message === "Unauthorized");
  if (!denied || session.earlierRules) return undefined;
  const reason = redactor.untrustedText(error.message);
  if (RUNS_ACTIONS.has(type)) return new AxiError("FORBIDDEN", `WebSocket command ${type} was refused (unauthorized) after it may have run earlier steps: ${reason}`, [UNKNOWN_OUTCOME]);
  return error.code === "unauthorized"
    ? new AxiError("FORBIDDEN", `Home Assistant refused WebSocket command ${type} (unauthorized), so nothing changed: ${reason}`, ["Use a token from a Home Assistant administrator account"])
    : undefined;
}

export function wsFailure(label: string, error: { readonly code: string; readonly message: string }, redactor: Redactor): AxiError {
  const message = `${label} failed (${redactor.untrustedText(error.code)}): ${redactor.untrustedText(error.message)}`;
  if (error.code === "not_found") return new AxiError("NOT_FOUND", message);
  const denied = error.code === "unauthorized" || (error.code === "home_assistant_error" && error.message === "Unauthorized");
  return denied
    ? new AxiError("FORBIDDEN", message, ["Use a token from a Home Assistant administrator account"])
    : new AxiError("UPSTREAM_ERROR", message);
}
