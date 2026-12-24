import { randomUUID } from "node:crypto";
import { AxiError } from "../credentials/errors.ts";
import type { Host } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import type { Redactor } from "../credentials/redact.ts";
import { mutateRest, notSent, outcomeUnknown, refusedWrite } from "../transport/mutate.ts";
import { mutateWs, wirePayload } from "../transport/mutate-ws.ts";
import type { RestRequest, RestResponse, Session } from "../transport/rest.ts";
import { type WsRequest, type WsResult, wsFailure, wsRefusal } from "../transport/ws.ts";
import { checkRequestId, replay, statusHelp, unknownWrite } from "./coordinator.ts";
import { canonicalJson, sha256 } from "./digest.ts";
import { type Entry, type Intent, Journal, type LockTiming, type Outcome } from "./journal.ts";

export type RawContext = {
  readonly host: Host;
  readonly files: PrivateFiles;
  readonly redactor: Redactor;
  readonly session: Session;
  readonly readOnly: boolean;
  readonly requestId?: string | undefined;
  readonly lockTiming?: LockTiming | undefined;
};
export type Replayed = { readonly replayed: Record<string, unknown> };
export type Logged<T> = { readonly result: T; readonly entryId: string };

function requireWriteEnabled(readOnly: boolean, label: string): void {
  if (readOnly) throw new AxiError("WRITE_DISABLED", `${label} is a raw write and HA_AXI_READ_ONLY is true; nothing was sent`, [
    "Raw reads on the read-safe allowlist still work while HA_AXI_READ_ONLY is true",
  ]);
}

function claim(journal: Journal, context: RawContext, target: string, requestHash: string): { readonly previous: Entry } | { readonly intent: Intent } {
  const { requestId, session } = context;
  if (requestId !== undefined) {
    const previous = journal.entries().findLast((entry) => entry.intent.requestId === requestId);
    if (previous !== undefined && previous.intent.requestHash !== requestHash) {
      throw new AxiError("INVALID_ARGUMENT", `--request-id ${requestId} was already used for a different write (${previous.intent.entryId})`, [
        "Use a new request ID for a new write",
      ]);
    }
    if (previous !== undefined) return { previous };
  }
  const intent: Intent = {
    kind: "intent",
    entryId: randomUUID(),
    ...(requestId === undefined ? {} : { requestId }),
    target,
    origin: session.origin,
    requestHash,
    timestamp: new Date().toISOString(),
  };
  try {
    journal.append(intent);
  } catch (error) {
    if (!(error instanceof AxiError)) throw error;
    throw new AxiError(error.code, error.message, [...error.help, "The intent could not be journaled, so nothing was sent"]);
  }
  return { intent };
}

async function logged<T>(
  context: RawContext,
  label: string,
  normalizedRequest: unknown,
  send: () => Promise<T>,
  rejection: (result: T) => AxiError | undefined,
): Promise<Logged<T> | Replayed> {
  requireWriteEnabled(context.readOnly, label);
  const { redactor } = context;
  checkRequestId(context.requestId, redactor);
  const journal = new Journal(context.host, context.files, redactor, context.lockTiming);
  const requestHash = sha256(canonicalJson({ origin: context.session.origin, normalizedRequest }));
  const claimed = await journal.locked(() => Promise.resolve(claim(journal, context, redactor.text(label), requestHash)));
  if ("previous" in claimed) return { replayed: replay(claimed.previous) };
  const { intent } = claimed;
  const record = (outcome: Outcome, error?: AxiError): void => {
    journal.append({
      kind: "outcome",
      entryId: intent.entryId,
      outcome,
      ...(error === undefined ? {} : { code: error.code, message: error.message }),
      timestamp: new Date().toISOString(),
    });
  };
  let result: T;
  try {
    result = await send();
  } catch (error) {
    if (!(error instanceof AxiError)) throw error;
    const unknown = outcomeUnknown(error);
    const unsent = notSent(error);
    try {
      if (unknown) record("unknown_outcome");
      else record(unsent ? "not_sent" : "failed", error);
    } catch {
      throw unknown || unsent ? error : unknownWrite(intent, "the outcome could not be journaled");
    }
    throw new AxiError(error.code, error.message, [...error.help, statusHelp(intent.entryId)]);
  }
  const rejected = rejection(result);
  try {
    record(rejected === undefined ? "executed_unverified" : outcomeUnknown(rejected) ? "unknown_outcome" : "failed", rejected);
  } catch {
    throw unknownWrite(intent, "the outcome could not be journaled");
  }
  return { result, entryId: intent.entryId };
}

export async function passthroughRest(context: RawContext, request: RestRequest): Promise<Logged<RestResponse> | Replayed> {
  const { method, path, query = [], headers = [], body } = request;
  return await logged(
    context,
    `${method} ${path}`,
    { transport: "rest", method, path, query, headers, body: body?.toString("base64") ?? null },
    () => mutateRest(context.session, request, "write"),
    (response) =>
      response.status >= 200 && response.status <= 299 ? undefined
        : response.status === 403 && !context.session.earlierRules ? refusedWrite(response.status, response.text, `${method} ${path}`)
          : new AxiError("UPSTREAM_ERROR", `${method} ${path} returned HTTP ${String(response.status)}`),
  );
}

export async function passthroughWs(context: RawContext, request: WsRequest): Promise<Logged<WsResult> | Replayed> {
  const label = `WebSocket command ${request.type}`;
  return await logged(
    context,
    label,
    { transport: "ws", type: request.type, payload: wirePayload(request.payload) },
    () => mutateWs(context.session, request, "write"),
    (reply) => (reply.success ? undefined : wsRefusal(context.session, request.type, reply.error, context.redactor) ?? wsFailure(label, reply.error, context.redactor)),
  );
}
