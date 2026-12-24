import { z } from "zod";
import { resolveFlowSecret, type SecretRef, secretSource, selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { handoffPath } from "../../core/credentials/paths.ts";
import type { Redactor } from "../../core/credentials/redact.ts";
import { type Context, type Handler, isDomain, parse, PAYLOAD, payload, SELECT, selector } from "../../core/output/command.ts";
import { connect, type RestResponse, type Session, validate } from "../../core/transport/rest.ts";
import { readWsJson } from "../../core/transport/ws.ts";
import { jsonBody, type Readback, runWrite, WRITE_OPTIONS, type WriteOptions } from "../../core/writes/coordinator.ts";
import { type FlowKind, type FlowResult, flowResultSchema, renderFlowResult } from "./schema.ts";

const RESOURCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype", ""]);
const UNKNOWN_FLOW_HELP = [
  "Run `ha-axi integrations list`, `ha-axi integrations get <entry_id>`, or `ha-axi integrations subentries list <entry_id>` to check Home Assistant state before running `ha-axi integrations flows resume`",
];

const entrySingleSchema = z.object({ config_entry: z.object({ entry_id: z.string() }).loose() });
const subentriesSchema = z.array(z.object({ subentry_id: z.string(), subentry_type: z.string(), title: z.string(), unique_id: z.string().nullable() }));
const errorBodySchema = z.object({ errors: z.record(z.string(), z.union([z.string(), z.array(z.string())])) });
const messageBodySchema = z.object({ message: z.string() });

type SelectorAndWrite = WriteOptions & { readonly config?: string | undefined; readonly profile?: string | undefined };
type SecretBinding = { readonly path: readonly string[]; readonly field: string; readonly ref: SecretRef };

export function resourceId(value: string, label: string): string {
  if (!RESOURCE_ID.test(value)) throw new AxiError("INVALID_ARGUMENT", `Invalid ${label}`);
  return value;
}

function parseKind(raw: string | undefined): FlowKind {
  if (raw === undefined || raw === "config") return "config";
  if (raw === "options" || raw === "subentries") return raw;
  throw new AxiError("INVALID_ARGUMENT", "--kind must be config, options, or subentries");
}

function flowBasePath(kind: FlowKind): string {
  if (kind === "options") return "/api/config/config_entries/options/flow";
  if (kind === "subentries") return "/api/config/config_entries/subentries/flow";
  return "/api/config/config_entries/flow";
}

function parseSecretBindings(raw: readonly string[] | undefined, mode: "env" | "file"): SecretBinding[] {
  const result: SecretBinding[] = [];
  for (const item of raw ?? []) {
    const sep = item.indexOf("=");
    if (sep <= 0 || sep === item.length - 1) {
      throw new AxiError("INVALID_ARGUMENT", `--secret-${mode} must use the form <field>=<${mode === "env" ? "VAR" : "path"}>`);
    }
    const field = item.slice(0, sep);
    const target = item.slice(sep + 1);
    const segments = field.split(".");
    if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
      throw new AxiError("INVALID_ARGUMENT", `Invalid secret field path ${field}`);
    }
    result.push({ path: segments, field, ref: mode === "env" ? { env: target } : { file: target } });
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJsonObject(source: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (isRecord(value)) {
      copy[key] = cloneJsonObject(value);
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

function insertPath(target: Record<string, unknown>, segments: readonly string[], value: unknown, field: string): void {
  let cursor = target;
  for (let index = 0; index < segments.length - 1; index++) {
    const key = segments[index] ?? "";
    const existing = Object.hasOwn(cursor, key) ? cursor[key] : undefined;
    if (existing === undefined) {
      const next: Record<string, unknown> = {};
      cursor[key] = next;
      cursor = next;
    } else if (isRecord(existing)) {
      cursor = existing;
    } else {
      throw new AxiError("INVALID_ARGUMENT", `Field ${field} conflicts with an existing value in the payload`);
    }
  }
  const leaf = segments[segments.length - 1] ?? "";
  if (Object.hasOwn(cursor, leaf)) {
    throw new AxiError("INVALID_ARGUMENT", `Field ${field} is supplied more than once`);
  }
  cursor[leaf] = value;
}

function formatFieldErrors(errors: Readonly<Record<string, string | readonly string[]>>): string {
  return Object.entries(errors)
    .map(([field, detail]) => `${field}: ${typeof detail === "string" ? detail : detail.join(", ")}`)
    .join("; ");
}

function flowRestError(
  response: RestResponse,
  method: string,
  path: string,
  kind: FlowKind,
  redactor: Redactor,
  flowId?: string,
): AxiError | undefined {
  if (response.status === 400) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      const trimmed = redactor.untrustedText(response.text.trim());
      if (trimmed.startsWith("Failed dependencies")) {
        return new AxiError("UPSTREAM_ERROR", trimmed);
      }
      return new AxiError("INVALID_ARGUMENT", trimmed === "" ? `${method} ${path} returned HTTP 400` : trimmed);
    }
    const fieldErrors = errorBodySchema.safeParse(parsed);
    if (fieldErrors.success) {
      return new AxiError("INVALID_ARGUMENT", `Flow validation failed: ${redactor.untrustedText(formatFieldErrors(fieldErrors.data.errors))}`, [
        "Fix the field errors and run the step again",
      ]);
    }
    const messageBody = messageBodySchema.safeParse(parsed);
    if (messageBody.success) {
      return new AxiError("INVALID_ARGUMENT", redactor.untrustedText(messageBody.data.message));
    }
  }
  if (response.status === 404) {
    if (flowId !== undefined) {
      return new AxiError("NOT_FOUND", `${method} ${path} returned HTTP 404`, [
        `Flow ${flowId} was not found for kind ${kind}; run \`ha-axi integrations flows list\` or retry with --kind <config|options|subentries>`,
      ]);
    }
    return new AxiError("NOT_FOUND", `${method} ${path} returned HTTP 404`, [
      "Run `ha-axi integrations handlers` or `ha-axi integrations list` to check the target",
    ]);
  }
  return undefined;
}

function parseFlowResponse(response: RestResponse, label: string): FlowResult {
  if (response.truncated) throw new AxiError("INVALID_RESPONSE", `${label} exceeded the response size bound`);
  let json: unknown;
  try {
    json = JSON.parse(response.text);
  } catch {
    throw new AxiError("INVALID_RESPONSE", `${label} did not return JSON`);
  }
  return validate(json, flowResultSchema, label);
}

function registerExternalState(urlText: string, context: Context): void {
  try {
    const parsed = new URL(urlText);
    const state = parsed.searchParams.get("state");
    if (state === null || state === "") return;
    if (state.length >= 8) context.redactor.register(state);
    else context.redactor.registerShort(state);
  } catch {
    return;
  }
}

async function verifyFlowResult(
  result: FlowResult,
  kind: FlowKind,
  entryId: string | undefined,
  beforeSubentries: ReadonlySet<string> | undefined,
  session: Session,
  context: Context,
): Promise<Readback> {
  const filePath = handoffPath(context.host, kind, result.flow_id);
  let writtenFile: string | undefined;
  if (result.type === "external") {
    registerExternalState(result.url, context);
    context.files.writePrivate(filePath, true, `${result.url}\n`);
    writtenFile = filePath;
  } else {
    context.files.remove(filePath);
  }
  const rendered = renderFlowResult(result, { kind, entryId, handoffFile: writtenFile }, context.redactor);
  if (result.type !== "create_entry") {
    return { outcome: "executed_verified", details: rendered.details, help: rendered.help };
  }
  if (kind === "config") {
    const createdId = result.result?.entry_id;
    if (createdId === undefined) {
      return { outcome: "executed_unverified", details: rendered.details, help: rendered.help };
    }
    await readWsJson(session, { type: "config_entries/get_single", payload: { entry_id: createdId } }, entrySingleSchema, context.redactor);
    return {
      outcome: "executed_verified",
      details: rendered.details,
      help: [`Run \`ha-axi integrations remove ${createdId}\` to undo`, ...rendered.help],
    };
  }
  if (kind === "options") {
    const targetEntryId = typeof result.handler === "string" ? result.handler : entryId;
    if (targetEntryId !== undefined) {
      await readWsJson(session, { type: "config_entries/get_single", payload: { entry_id: targetEntryId } }, entrySingleSchema, context.redactor);
    }
    return {
      outcome: "executed_unverified",
      details: rendered.details,
      help: [
        ...(targetEntryId === undefined ? [] : [`Run \`ha-axi integrations options start ${targetEntryId}\` to change or undo options`]),
        ...rendered.help,
      ],
    };
  }
  const parentEntryId = entryId ?? (Array.isArray(result.handler) ? result.handler[0] : undefined);
  if (entryId !== undefined && beforeSubentries !== undefined) {
    const after = await readWsJson(session, { type: "config_entries/subentries/list", payload: { entry_id: entryId } }, subentriesSchema, context.redactor);
    const added = after.filter((item) => !beforeSubentries.has(item.subentry_id));
    if (added.length === 1 && added[0] !== undefined) {
      const subentryId = added[0].subentry_id;
      return {
        outcome: "executed_verified",
        details: { ...rendered.details, subentryId },
        help: [`Run \`ha-axi integrations subentries delete ${entryId} ${subentryId}\` to undo`, ...rendered.help],
      };
    }
  }
  return {
    outcome: "executed_unverified",
    details: rendered.details,
    help: [
      ...(parentEntryId === undefined ? [] : [`Run \`ha-axi integrations subentries list ${parentEntryId}\` to inspect subentries`]),
      ...rendered.help,
    ],
  };
}

function writeContext(values: SelectorAndWrite, context: Context) {
  const selection = selectProfile(selector(values), context.host, context.files);
  const session = connect(selection, context.host, context.files, context.redactor, context.userAgent);
  return { host: context.host, files: context.files, redactor: context.redactor, selection, session };
}

async function snapshotSubentries(session: Session, entryId: string, context: Context): Promise<ReadonlySet<string> | undefined> {
  try {
    const items = await readWsJson(session, { type: "config_entries/subentries/list", payload: { entry_id: entryId } }, subentriesSchema, context.redactor);
    return new Set(items.map((item) => item.subentry_id));
  } catch {
    return undefined;
  }
}

export const flowsStart: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS, reconfigure: { type: "string" } }, 1);
  const domain = positionals[0] ?? "";
  if (!isDomain(domain)) throw new AxiError("INVALID_ARGUMENT", "Invalid integration domain");
  const reconfigure = values.reconfigure === undefined ? undefined : resourceId(values.reconfigure, "entry ID");
  const ctx = writeContext(values, context);
  const path = flowBasePath("config");
  const body = reconfigure === undefined ? { handler: domain } : { handler: domain, entry_id: reconfigure };
  return await runWrite({
    grantId: "integrations.flow",
    target: reconfigure === undefined ? `config flow ${domain}` : `reconfigure flow ${domain} (${reconfigure})`,
    preview: { kind: "config", handler: domain, ...(reconfigure === undefined ? {} : { reconfigure }) },
    unknownHelp: UNKNOWN_FLOW_HELP,
    rest: { method: "POST", path, body: jsonBody(body) },
    onError: (response: RestResponse) => flowRestError(response, "POST", path, "config", context.redactor),
    verify: async (response: RestResponse) => await verifyFlowResult(parseFlowResponse(response, `POST ${path}`), "config", reconfigure, undefined, ctx.session, context),
  }, values, ctx);
};

export const optionsStart: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
  const entryId = resourceId(positionals[0] ?? "", "entry ID");
  const ctx = writeContext(values, context);
  const path = flowBasePath("options");
  return await runWrite({
    grantId: "integrations.flow",
    target: `options flow ${entryId}`,
    preview: { kind: "options", entryId },
    unknownHelp: UNKNOWN_FLOW_HELP,
    rest: { method: "POST", path, body: jsonBody({ handler: entryId }) },
    onError: (response: RestResponse) => flowRestError(response, "POST", path, "options", context.redactor),
    verify: async (response: RestResponse) => await verifyFlowResult(parseFlowResponse(response, `POST ${path}`), "options", entryId, undefined, ctx.session, context),
  }, values, ctx);
};

export const subentriesStart: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS, reconfigure: { type: "string" } }, 2);
  const entryId = resourceId(positionals[0] ?? "", "entry ID");
  const subentryType = resourceId(positionals[1] ?? "", "subentry type");
  const reconfigure = values.reconfigure === undefined ? undefined : resourceId(values.reconfigure, "subentry ID");
  const ctx = writeContext(values, context);
  const path = flowBasePath("subentries");
  const body = reconfigure === undefined
    ? { handler: [entryId, subentryType] }
    : { handler: [entryId, subentryType], subentry_id: reconfigure };
  let beforeSubentries: ReadonlySet<string> | undefined;
  return await runWrite({
    grantId: "integrations.flow",
    target: `subentries flow ${entryId}/${subentryType}`,
    preview: { kind: "subentries", entryId, subentryType, ...(reconfigure === undefined ? {} : { reconfigure }) },
    unknownHelp: UNKNOWN_FLOW_HELP,
    prepare: async () => {
      beforeSubentries = await snapshotSubentries(ctx.session, entryId, context);
    },
    rest: { method: "POST", path, body: jsonBody(body) },
    onError: (response: RestResponse) => flowRestError(response, "POST", path, "subentries", context.redactor),
    verify: async (response: RestResponse) => await verifyFlowResult(parseFlowResponse(response, `POST ${path}`), "subentries", entryId, beforeSubentries, ctx.session, context),
  }, values, ctx);
};

export const flowsStep: Handler = async (args, context) => {
  const { values, positionals } = parse(args, {
    ...SELECT,
    ...WRITE_OPTIONS,
    ...PAYLOAD,
    kind: { type: "string" },
    "entry-id": { type: "string" },
    "menu-option": { type: "string" },
    "secret-env": { type: "string", multiple: true },
    "secret-file": { type: "string", multiple: true },
  }, 1);
  const flowId = resourceId(positionals[0] ?? "", "flow ID");
  const kind = parseKind(values.kind);
  const entryId = values["entry-id"] === undefined ? undefined : resourceId(values["entry-id"], "entry ID");
  const secretBindings = [
    ...parseSecretBindings(values["secret-env"], "env"),
    ...parseSecretBindings(values["secret-file"], "file"),
  ];
  const hasPayload = values["payload-file"] !== undefined || values.stdin === true;
  if (values["menu-option"] !== undefined && (hasPayload || secretBindings.length > 0)) {
    throw new AxiError("INVALID_ARGUMENT", "--menu-option cannot be combined with --payload-file, --stdin, --secret-env, or --secret-file");
  }
  const basePayload = values["menu-option"] !== undefined
    ? { next_step_id: values["menu-option"] }
    : (await payload(values, context.stdin, "write", context.redactor) ?? {});
  const previewPayload = cloneJsonObject(basePayload);
  const dispatchPayload = cloneJsonObject(basePayload);
  for (const binding of secretBindings) {
    insertPath(previewPayload, binding.path, context.redactor.placeholder(`[SECRET ${secretSource(binding.ref)}]`), binding.field);
    const resolved = resolveFlowSecret(binding.ref, context.host, context.files, context.redactor);
    insertPath(dispatchPayload, binding.path, resolved, binding.field);
  }
  const ctx = writeContext(values, context);
  const path = `${flowBasePath(kind)}/${flowId}`;
  let beforeSubentries: ReadonlySet<string> | undefined;
  return await runWrite({
    grantId: "integrations.flow",
    target: `${kind} flow ${flowId}`,
    preview: { kind, flowId, payload: previewPayload },
    unknownHelp: UNKNOWN_FLOW_HELP,
    ...(kind === "subentries" && entryId !== undefined
      ? {
        prepare: async () => {
          beforeSubentries = await snapshotSubentries(ctx.session, entryId, context);
        },
      }
      : {}),
    rest: { method: "POST", path, body: jsonBody(dispatchPayload) },
    onError: (response: RestResponse) => {
      if (response.status === 404) context.files.remove(handoffPath(context.host, kind, flowId));
      return flowRestError(response, "POST", path, kind, context.redactor, flowId);
    },
    verify: async (response: RestResponse) => await verifyFlowResult(parseFlowResponse(response, `POST ${path}`), kind, entryId, beforeSubentries, ctx.session, context),
  }, values, ctx);
};

export const flowsResume: Handler = async (args, context) => {
  const { values, positionals } = parse(args, {
    ...SELECT,
    ...WRITE_OPTIONS,
    kind: { type: "string" },
    "entry-id": { type: "string" },
  }, 1);
  const flowId = resourceId(positionals[0] ?? "", "flow ID");
  const kind = parseKind(values.kind);
  const entryId = values["entry-id"] === undefined ? undefined : resourceId(values["entry-id"], "entry ID");
  const ctx = writeContext(values, context);
  const path = `${flowBasePath(kind)}/${flowId}`;
  let beforeSubentries: ReadonlySet<string> | undefined;
  return await runWrite({
    grantId: "integrations.flow",
    target: `${kind} flow ${flowId}`,
    preview: { kind, flowId, action: "resume" },
    unknownHelp: UNKNOWN_FLOW_HELP,
    ...(kind === "subentries" && entryId !== undefined
      ? {
        prepare: async () => {
          beforeSubentries = await snapshotSubentries(ctx.session, entryId, context);
        },
      }
      : {}),
    rest: { method: "GET", path },
    onError: (response: RestResponse) => {
      if (response.status === 404) context.files.remove(handoffPath(context.host, kind, flowId));
      return flowRestError(response, "GET", path, kind, context.redactor, flowId);
    },
    verify: async (response: RestResponse) => await verifyFlowResult(parseFlowResponse(response, `GET ${path}`), kind, entryId, beforeSubentries, ctx.session, context),
  }, values, ctx);
};

export const flowsAbort: Handler = async (args, context) => {
  const { values, positionals } = parse(args, {
    ...SELECT,
    ...WRITE_OPTIONS,
    kind: { type: "string" },
  }, 1);
  const flowId = resourceId(positionals[0] ?? "", "flow ID");
  const kind = parseKind(values.kind);
  const ctx = writeContext(values, context);
  const path = `${flowBasePath(kind)}/${flowId}`;
  return await runWrite({
    grantId: "integrations.flow",
    target: `${kind} flow ${flowId}`,
    preview: { kind, flowId, action: "abort" },
    unknownHelp: UNKNOWN_FLOW_HELP,
    rest: { method: "DELETE", path },
    onError: (response: RestResponse) => {
      if (response.status === 404) context.files.remove(handoffPath(context.host, kind, flowId));
      return flowRestError(response, "DELETE", path, kind, context.redactor, flowId);
    },
    verify: () => {
      context.files.remove(handoffPath(context.host, kind, flowId));
      return Promise.resolve({ outcome: "executed_verified" as const, details: { aborted: true, flowId, kind } });
    },
  }, values, ctx);
};

export const flowsIgnore: Handler = async (args, context) => {
  const { values, positionals } = parse(args, {
    ...SELECT,
    ...WRITE_OPTIONS,
    title: { type: "string" },
  }, 1);
  const flowId = resourceId(positionals[0] ?? "", "flow ID");
  const title = values.title;
  if (title === undefined || title.trim() === "") {
    throw new AxiError("INVALID_ARGUMENT", "--title is required to ignore a flow");
  }
  const ctx = writeContext(values, context);
  return await runWrite({
    grantId: "integrations.flow",
    target: `ignore flow ${flowId}`,
    preview: { flowId, title, action: "ignore" },
    unknownHelp: UNKNOWN_FLOW_HELP,
    ws: { type: "config_entries/ignore_flow", payload: { flow_id: flowId, title } },
    onError: (error: { readonly code: string; readonly message: string }) => {
      if (error.code === "no_unique_id") {
        return new AxiError("NOT_EDITABLE", `Flow ${flowId} cannot be ignored because it has no unique_id`);
      }
      return undefined;
    },
    verify: () => {
      context.files.remove(handoffPath(context.host, "config", flowId));
      return Promise.resolve({ outcome: "executed_verified" as const, details: { ignored: true, flowId, title } });
    },
  }, values, ctx);
};
