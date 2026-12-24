import { randomUUID } from "node:crypto";
import type { Selection } from "../credentials/config.ts";
import { AxiError, isErrorCode } from "../credentials/errors.ts";
import type { Host } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import { type Redactor, redactPayload } from "../credentials/redact.ts";
import type { GrantId } from "../registry/types.ts";
import { mutateRest, notSent, outcomeUnknown, refusedWrite, UNKNOWN_OUTCOME, withheld } from "../transport/mutate.ts";
import { mutateWs } from "../transport/mutate-ws.ts";
import { type RestRequest, type RestResponse, type Session, statusError } from "../transport/rest.ts";
import { type WsRequest, type WsResult, wsFailure, wsRefusal } from "../transport/ws.ts";
import {
  canonicalJson,
  CONFIRMATION_TTL_SECONDS,
  confirmationToken,
  type DigestInput,
  parseToken,
  sha256,
  stateHash,
  STATELESS,
} from "./digest.ts";
import { type Entry, type Intent, Journal, type Outcome } from "./journal.ts";

export const WRITE_OPTIONS = {
  execute: { type: "boolean" },
  confirm: { type: "string" },
  "request-id": { type: "string" },
} as const;

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type WriteOptions = { readonly execute?: boolean | undefined; readonly confirm?: string | undefined; readonly "request-id"?: string | undefined };
export type Readback = {
  readonly outcome: Extract<Outcome, `executed_${string}`>;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly help?: readonly string[];
};
type Before = { readonly snapshot: unknown; readonly changes: Output };
type Base = {
  readonly grantId: GrantId;
  readonly target: string;
  readonly before?: () => Promise<Before>;
  readonly preview?: Output;
  readonly prepare?: () => Promise<void> | Promise<Readback | undefined>;
  readonly unknownHelp?: readonly string[];
};
export type WritePlan = Base & (
  | {
    readonly rest: RestRequest;
    readonly onError?: (response: RestResponse) => AxiError | undefined;
    readonly verify: (response: RestResponse) => Promise<Readback>;
  }
  | {
    readonly ws: WsRequest;
    readonly send?: () => WsRequest;
    readonly onError?: (error: { readonly code: string; readonly message: string }) => AxiError | undefined;
    readonly verify: (response: WsResult) => Promise<Readback>;
  }
);
export type WriteContext = {
  readonly host: Host;
  readonly files: PrivateFiles;
  readonly redactor: Redactor;
  readonly selection: Selection;
  readonly session: Session;
};
type Output = Record<string, unknown>;

export const statusHelp = (entryId: string): string => `Run \`ha-axi writes status ${entryId}\` to see the journal entry`;
const nowEpoch = (): number => Math.floor(Date.now() / 1000);

export const jsonBody = (value: unknown): Buffer => Buffer.from(canonicalJson(value), "utf8");

function normalizedBody(rest: RestRequest): string | null {
  if (rest.body === undefined) return null;
  const contentType = rest.headers?.find(([key]) => key.toLowerCase() === "content-type")?.[1]?.toLowerCase();
  if (contentType === undefined || contentType.includes("json")) {
    try {
      const parsed: unknown = JSON.parse(rest.body.toString("utf8"));
      return Buffer.from(canonicalJson(parsed), "utf8").toString("base64");
    } catch {
      return rest.body.toString("base64");
    }
  }
  return rest.body.toString("base64");
}

function normalized(plan: WritePlan): unknown {
  if ("ws" in plan) return { transport: "ws", type: plan.ws.type, payload: plan.ws.payload };
  const { method, path, query = [], headers = [] } = plan.rest;
  return { transport: "rest", method, path, query, headers, body: normalizedBody(plan.rest) };
}

export function checkRequestId(requestId: string | undefined, redactor: Redactor): void {
  if (requestId !== undefined && (!REQUEST_ID.test(requestId) || redactor.text(requestId) !== requestId)) {
    throw new AxiError("INVALID_ARGUMENT", "--request-id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$ and must not look like a credential");
  }
}

function validate(options: WriteOptions, redactor: Redactor): void {
  const requestId = options["request-id"];
  if (options.execute !== true && (options.confirm !== undefined || requestId !== undefined)) {
    throw new AxiError("INVALID_ARGUMENT", "--confirm and --request-id need --execute", ["Run without them to preview the write"]);
  }
  if (options.confirm !== undefined && parseToken(options.confirm) === undefined) {
    throw new AxiError("INVALID_ARGUMENT", "--confirm must be the <issuedAtEpoch>.<sha256> token printed by the preview");
  }
  checkRequestId(requestId, redactor);
}

function gate(plan: WritePlan, selection: Selection): void {
  const refuse = (reason: string, help: string): AxiError =>
    new AxiError("WRITE_DISABLED", `${plan.grantId} is refused: ${reason}; nothing was sent`, [help, "Run without --execute to preview the write"]);
  if (selection.readOnly) throw refuse("HA_AXI_READ_ONLY is true", "Previews still work while HA_AXI_READ_ONLY is true");
  const { allowWrites, operations } = selection.writes;
  if (!allowWrites) throw refuse(`profile ${selection.name} does not allow writes`, `Set writes.allowWrites to true for profile ${selection.name}`);
  if (operations === undefined && selection.hosted) {
    throw refuse(`hosted profile ${selection.name} does not list its grants`, `List the granted operations in writes.operations for profile ${selection.name}`);
  }
  if (operations !== undefined && !operations.includes(plan.grantId)) {
    throw refuse(`profile ${selection.name} does not grant it`, `Add ${plan.grantId} to writes.operations for profile ${selection.name}`);
  }
}

export function replay(entry: Entry, extraHelp: readonly string[] = []): Output {
  const { intent, outcome } = entry;
  if (outcome === undefined || outcome.outcome === "unknown_outcome") {
    throw new AxiError("UNKNOWN_OUTCOME", `Write ${intent.entryId} for request ${intent.requestId ?? ""} has no known outcome; it was not sent again`, [
      statusHelp(intent.entryId),
      ...extraHelp,
      UNKNOWN_OUTCOME,
    ]);
  }
  if (outcome.code !== undefined && isErrorCode(outcome.code)) {
    throw new AxiError(outcome.code, `Write ${intent.entryId} already ended with ${outcome.outcome}: ${outcome.message ?? ""}`, [statusHelp(intent.entryId)]);
  }
  return { outcome: outcome.outcome, entryId: intent.entryId, ...(intent.grantId === undefined ? {} : { grantId: intent.grantId }), target: intent.target, replayed: true, help: [statusHelp(intent.entryId)] };
}

function baseStateHash(before: Before | undefined): string {
  return before === undefined ? STATELESS : stateHash(before.snapshot);
}

const confirmationMismatch = (): AxiError =>
  new AxiError("CONFIRMATION_MISMATCH", "The confirmation does not match this write or the current Home Assistant state", [
    "Run the preview again and review the changes before executing",
  ]);

function checkConfirmationAge(issuedAtEpoch: number): void {
  const age = nowEpoch() - issuedAtEpoch;
  if (age > CONFIRMATION_TTL_SECONDS) {
    throw new AxiError("CONFIRMATION_EXPIRED", `The confirmation was issued ${String(age)} seconds ago; it is valid for ${String(CONFIRMATION_TTL_SECONDS)}`, [
      "Run the preview again for a fresh digest",
    ]);
  }
  if (age < 0) throw confirmationMismatch();
}

async function confirm(plan: WritePlan, input: Omit<DigestInput, "baseStateHash">, token: string | undefined): Promise<string> {
  const parsed = token === undefined ? undefined : parseToken(token);
  if (token === undefined || parsed === undefined) {
    throw new AxiError("CONFIRMATION_REQUIRED", `${plan.grantId} needs --confirm <digest> from a preview`, ["Run without --execute to preview the write and get a digest"]);
  }
  checkConfirmationAge(parsed.issuedAtEpoch);
  const beforeHash = plan.preview === undefined ? baseStateHash(await plan.before?.()) : STATELESS;
  checkConfirmationAge(parsed.issuedAtEpoch);
  if (confirmationToken({ ...input, baseStateHash: beforeHash }, parsed.issuedAtEpoch) !== token) throw confirmationMismatch();
  return token;
}

async function dispatch(plan: WritePlan, session: Session, redactor: Redactor): Promise<Readback> {
  let early;
  try {
    early = await plan.prepare?.();
  } catch (error) {
    throw withheld(error instanceof AxiError ? error : new AxiError("UPSTREAM_ERROR", "The write could not be prepared"));
  }
  if (early !== undefined) return early;
  if ("ws" in plan) {
    const request = plan.send?.() ?? plan.ws;
    const result = await mutateWs(session, request, "write");
    if (!result.success) throw plan.onError?.(result.error) ?? wsRefusal(request.type, result.error, redactor) ?? wsFailure(`WebSocket command ${request.type}`, result.error, redactor);
    return await readback(() => plan.verify(result));
  }
  const response = await mutateRest(session, plan.rest, "write");
  if (response.status < 200 || response.status > 299) {
    const label = `${plan.rest.method} ${plan.rest.path}`;
    throw plan.onError?.(response) ?? (response.status === 403 ? refusedWrite(response.status, response.text, label, session.vendorText) : statusError(response.status, response.text, label));
  }
  return await readback(() => plan.verify(response));
}

async function readback(verify: () => Promise<Readback>): Promise<Readback> {
  try {
    return await verify();
  } catch (error) {
    const reason = error instanceof AxiError ? `${error.code}: ${error.message}` : "unexpected error";
    return { outcome: "executed_unverified", details: { readback: `failed (${reason})` } };
  }
}

export function unknownWrite(intent: Intent, cause: string, extraHelp: readonly string[] = []): AxiError {
  return new AxiError("UNKNOWN_OUTCOME", `Write ${intent.entryId} was sent but its outcome is unknown (${cause})`, [statusHelp(intent.entryId), ...extraHelp, UNKNOWN_OUTCOME]);
}

async function execute(plan: WritePlan, journal: Journal, intent: Intent, { session, redactor }: WriteContext): Promise<Output> {
  const record = (outcome: Outcome, error?: AxiError): void => {
    journal.append({
      kind: "outcome",
      entryId: intent.entryId,
      outcome,
      ...(error === undefined ? {} : { code: error.code, message: error.message }),
      timestamp: new Date().toISOString(),
    });
  };
  let result: Readback;
  try {
    result = await dispatch(plan, session, redactor);
  } catch (error) {
    if (!(error instanceof AxiError) || outcomeUnknown(error)) {
      const failure = unknownWrite(intent, error instanceof AxiError ? `${error.code}: ${error.message}` : "unexpected error", plan.unknownHelp);
      try {
        record("unknown_outcome");
      } catch {
        throw failure;
      }
      throw failure;
    }
    const unsent = notSent(error);
    try {
      record(unsent ? "not_sent" : "failed", error);
    } catch {
      throw unsent ? error : unknownWrite(intent, "the outcome could not be journaled", plan.unknownHelp);
    }
    throw new AxiError(error.code, error.message, [...error.help, statusHelp(intent.entryId)]);
  }
  const mismatch = result.outcome === "executed_mismatch"
    ? new AxiError("READBACK_MISMATCH", `Write ${intent.entryId} was acknowledged but the readback of ${intent.target} does not match`, [statusHelp(intent.entryId)])
    : undefined;
  try {
    record(result.outcome, mismatch);
  } catch {
    throw unknownWrite(intent, "the outcome could not be journaled", plan.unknownHelp);
  }
  if (mismatch !== undefined) throw mismatch;
  return {
    outcome: result.outcome,
    entryId: intent.entryId,
    ...(intent.grantId === undefined ? {} : { grantId: intent.grantId }),
    target: intent.target,
    ...(intent.requestId === undefined ? {} : { requestId: intent.requestId }),
    ...(result.details === undefined ? {} : { details: redactPayload(result.details, redactor) }),
    help: [
      ...(result.help ?? []),
      ...(result.outcome === "executed_unverified" ? [`Home Assistant acknowledged the write; check ${intent.target} to confirm its effect`] : []),
      statusHelp(intent.entryId),
    ],
  };
}

export async function runWrite(request: WritePlan, options: WriteOptions, context: WriteContext): Promise<Output> {
  try {
    return await coordinate(request, options, context);
  } catch (error) {
    if (!(error instanceof AxiError)) throw error;
    const { redactor } = context;
    throw new AxiError(error.code, redactor.text(error.message), error.help.map((line) => redactor.text(line)));
  }
}

async function coordinate(request: WritePlan, options: WriteOptions, context: WriteContext): Promise<Output> {
  const { selection, session, redactor } = context;
  validate(options, redactor);
  const plan = { ...request, target: redactor.text(request.target) };
  const input = { grantId: plan.grantId, origin: session.origin, normalizedRequest: normalized(plan) };
  if (options.execute !== true) {
    const issuedAtEpoch = nowEpoch();
    const before = plan.preview === undefined ? await plan.before?.() : undefined;
    const changes = plan.preview === undefined ? before?.changes : plan.preview;
    const token = confirmationToken({ ...input, baseStateHash: baseStateHash(before) }, issuedAtEpoch);
    return {
      outcome: "preview",
      grantId: plan.grantId,
      target: plan.target,
      confirm: token,
      expiresAt: new Date((issuedAtEpoch + CONFIRMATION_TTL_SECONDS) * 1000).toISOString(),
      ...(changes === undefined ? {} : { changes: redactor.hiding(() => redactPayload(changes, redactor)) }),
      help: [`Run the same command with --execute --confirm ${token} within ${String(CONFIRMATION_TTL_SECONDS / 60)} minutes to apply it`],
    };
  }
  gate(plan, selection);
  const journal = new Journal(context.host, context.files, redactor);
  const requestId = options["request-id"];
  const requestHash = sha256(canonicalJson(input));
  const claimed = await journal.locked(async (): Promise<{ readonly previous: Entry } | { readonly intent: Intent }> => {
    if (requestId !== undefined) {
      const previous = journal.entries().findLast((entry) => entry.intent.requestId === requestId);
      if (previous !== undefined && previous.intent.requestHash !== requestHash) {
        throw new AxiError("INVALID_ARGUMENT", `--request-id ${requestId} was already used for a different write (${previous.intent.entryId})`, [
          "Use a new request ID for a new write",
        ]);
      }
      if (previous !== undefined) return { previous };
    }
    const digest = await confirm(plan, input, options.confirm);
    const intent: Intent = {
      kind: "intent",
      entryId: randomUUID(),
      ...(requestId === undefined ? {} : { requestId }),
      grantId: plan.grantId,
      target: plan.target,
      origin: session.origin,
      requestHash,
      digest,
      timestamp: new Date().toISOString(),
    };
    try {
      journal.append(intent);
    } catch (error) {
      if (!(error instanceof AxiError)) throw error;
      throw new AxiError(error.code, error.message, [...error.help, "The intent could not be journaled, so nothing was sent"]);
    }
    return { intent };
  });
  return "previous" in claimed ? replay(claimed.previous, plan.unknownHelp) : await execute(plan, journal, claimed.intent, context);
}
