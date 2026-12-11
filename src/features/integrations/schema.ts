import { z } from "zod";
import { isSecretKey, type Redactor, redactPayload } from "../../core/credentials/redact.ts";
import type { Output } from "../../core/output/command.ts";

export type FlowKind = "config" | "options" | "subentries";

const handlerSchema = z.union([z.string(), z.tuple([z.string(), z.string()])]);
const placeholdersSchema = z.record(z.string(), z.unknown()).nullish();
const entryFragmentSchema = z.object({ entry_id: z.string(), domain: z.string(), title: z.string(), state: z.string() }).loose();

const formSchema = z.object({
  type: z.literal("form"),
  flow_id: z.string(),
  handler: handlerSchema,
  step_id: z.string(),
  data_schema: z.array(z.record(z.string(), z.unknown())).nullish(),
  errors: z.record(z.string(), z.string()).nullish(),
  description_placeholders: placeholdersSchema,
  last_step: z.boolean().nullish(),
  preview: z.string().nullish(),
}).loose();

const menuSchema = z.object({
  type: z.literal("menu"),
  flow_id: z.string(),
  handler: handlerSchema,
  step_id: z.string(),
  menu_options: z.union([z.array(z.string()), z.record(z.string(), z.string())]),
  sort: z.boolean().nullish(),
  description_placeholders: placeholdersSchema,
}).loose();

const externalSchema = z.object({
  type: z.literal("external"),
  flow_id: z.string(),
  handler: handlerSchema,
  step_id: z.string(),
  url: z.string().min(1),
  description_placeholders: placeholdersSchema,
}).loose();

const externalDoneSchema = z.object({
  type: z.literal("external_done"),
  flow_id: z.string(),
  handler: handlerSchema,
  step_id: z.string().nullish(),
  next_step_id: z.string().nullish(),
}).loose();

const progressSchema = z.object({
  type: z.literal("progress"),
  flow_id: z.string(),
  handler: handlerSchema,
  step_id: z.string(),
  progress_action: z.string(),
  description_placeholders: placeholdersSchema,
}).loose();

const progressDoneSchema = z.object({
  type: z.literal("progress_done"),
  flow_id: z.string(),
  handler: handlerSchema,
  step_id: z.string().nullish(),
  next_step_id: z.string().nullish(),
}).loose();

const abortSchema = z.object({
  type: z.literal("abort"),
  flow_id: z.string(),
  handler: handlerSchema,
  reason: z.string(),
  description_placeholders: placeholdersSchema,
  translation_domain: z.string().nullish(),
}).loose();

const createEntrySchema = z.object({
  type: z.literal("create_entry"),
  flow_id: z.string(),
  handler: handlerSchema,
  title: z.string().nullish(),
  description: z.string().nullish(),
  result: entryFragmentSchema.nullish(),
  next_flow: z.tuple([z.string(), z.string()]).nullish(),
}).loose();

export const flowResultSchema = z.discriminatedUnion("type", [
  formSchema,
  menuSchema,
  externalSchema,
  externalDoneSchema,
  progressSchema,
  progressDoneSchema,
  abortSchema,
  createEntrySchema,
]);

export type FlowResult = z.infer<typeof flowResultSchema>;

export type RenderMeta = {
  readonly kind: FlowKind;
  readonly entryId?: string | undefined;
  readonly handoffFile?: string | undefined;
};

export type RenderedFlow = {
  readonly details: Output;
  readonly help: readonly string[];
};

type FieldRow = {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly default: unknown;
  readonly visible: string;
};

const MAX_PLACEHOLDER_LENGTH = 160;
const NEXT_FLOW_KINDS: Readonly<Record<string, FlowKind>> = {
  config_flow: "config",
  options_flow: "options",
  config_subentries_flow: "subentries",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPasswordSelector(selector: unknown): boolean {
  if (!isRecord(selector)) return false;
  const text = selector["text"];
  return isRecord(text) && text["type"] === "password";
}

function inferType(item: Record<string, unknown>): string {
  if (typeof item["type"] === "string" && item["type"] !== "") return item["type"];
  if (isRecord(item["selector"])) {
    const [key] = Object.keys(item["selector"]);
    if (key !== undefined) return key;
  }
  return "string";
}

function formatVisible(value: unknown): string {
  if (value === undefined || value === null || value === true) return "always";
  if (value === false) return "hidden";
  return "conditional";
}

function extractConstraints(item: Record<string, unknown>): Output | undefined {
  const result: Output = {};
  if (item["options"] !== undefined) result["options"] = item["options"];
  if (typeof item["valueMin"] === "number") result["min"] = item["valueMin"];
  if (typeof item["valueMax"] === "number") result["max"] = item["valueMax"];
  if (typeof item["valueStep"] === "number") result["step"] = item["valueStep"];
  if (isRecord(item["selector"])) {
    const select = item["selector"]["select"];
    if (isRecord(select) && select["options"] !== undefined) result["options"] = select["options"];
    const number = item["selector"]["number"];
    if (isRecord(number)) {
      if (typeof number["min"] === "number") result["min"] = number["min"];
      if (typeof number["max"] === "number") result["max"] = number["max"];
      if (typeof number["step"] === "number") result["step"] = number["step"];
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function flattenFields(
  items: readonly Record<string, unknown>[],
  prefix: string,
  redactor: Redactor,
  rows: FieldRow[],
  constraints: Output,
): boolean {
  let nested = false;
  for (const item of items) {
    const rawName = typeof item["name"] === "string" ? item["name"] : "";
    const fullName = prefix === "" ? rawName : `${prefix}.${rawName}`;
    const childSchema = item["schema"];
    if (Array.isArray(childSchema)) {
      nested = true;
      const children = childSchema.filter(isRecord);
      flattenFields(children, fullName, redactor, rows, constraints);
      continue;
    }
    const secret = isPasswordSelector(item["selector"]) || isSecretKey(rawName) || isSecretKey(fullName);
    const hasDefault = Object.hasOwn(item, "default") && item["default"] !== undefined;
    const defaultValue = !hasDefault ? null : secret ? "[SECRET default]" : redactPayload(item["default"], redactor, true);
    rows.push({
      name: fullName,
      type: inferType(item),
      required: item["required"] === true,
      secret,
      default: defaultValue,
      visible: formatVisible(item["visible"]),
    });
    const constraint = extractConstraints(item);
    if (constraint !== undefined) constraints[fullName] = redactPayload(constraint, redactor, true);
  }
  return nested;
}

function compactPlaceholders(raw: Record<string, unknown> | null | undefined, redactor: Redactor): Output | undefined {
  if (raw === undefined || raw === null) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const result: Output = {};
  for (const [key, value] of entries) {
    const safe = redactPayload(value, redactor, true);
    if (typeof safe === "string" && safe.length > MAX_PLACEHOLDER_LENGTH) {
      result[key] = `${safe.slice(0, MAX_PLACEHOLDER_LENGTH - 3)}...`;
    } else {
      result[key] = safe;
    }
  }
  return result;
}

export function flowFlags(kind: FlowKind, entryId?: string): string {
  const kindFlag = kind === "config" ? "" : ` --kind ${kind}`;
  const entryFlag = kind === "subentries" && entryId !== undefined ? ` --entry-id ${entryId}` : "";
  return `${kindFlag}${entryFlag}`;
}

export function renderFlowResult(result: FlowResult, meta: RenderMeta, redactor: Redactor): RenderedFlow {
  const flags = flowFlags(meta.kind, meta.entryId);
  const kindOnly = meta.kind === "config" ? "" : ` --kind ${meta.kind}`;
  switch (result.type) {
    case "form": {
      const rows: FieldRow[] = [];
      const constraints: Output = {};
      const nested = result.data_schema != null ? flattenFields(result.data_schema, "", redactor, rows, constraints) : false;
      const placeholders = compactPlaceholders(result.description_placeholders, redactor);
      const hasErrors = result.errors != null && Object.keys(result.errors).length > 0;
      const hasSecret = rows.some((row) => row.secret);
      const stepCmd = rows.length === 0
        ? `Run \`ha-axi integrations flows step ${result.flow_id}${flags}\` to confirm`
        : hasSecret
          ? `Run \`ha-axi integrations flows step ${result.flow_id}${flags} --payload-file <path> --secret-env <field>=<VAR>\` to submit`
          : `Run \`ha-axi integrations flows step ${result.flow_id}${flags} --payload-file <path>\` to submit`;
      return {
        details: {
          type: "form",
          flowId: result.flow_id,
          stepId: result.step_id,
          ...(rows.length === 0 ? { confirmationOnly: true, fields: [] } : { fields: rows }),
          ...(nested ? { nested: true } : {}),
          ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
          ...(hasErrors ? { errors: redactPayload(result.errors, redactor, true) } : {}),
          ...(placeholders === undefined ? {} : { descriptionPlaceholders: placeholders }),
          ...(typeof result.last_step === "boolean" ? { lastStep: result.last_step } : {}),
          ...(typeof result.preview === "string" ? { preview: redactor.untrustedText(result.preview) } : {}),
        },
        help: hasErrors ? [`Fix the form errors and retry: ${stepCmd}`] : [stepCmd],
      };
    }
    case "menu": {
      const options = Array.isArray(result.menu_options)
        ? result.menu_options.map((stepId) => ({ stepId, label: stepId }))
        : Object.entries(result.menu_options).map(([stepId, label]) => ({ stepId, label: redactor.untrustedText(label) }));
      const placeholders = compactPlaceholders(result.description_placeholders, redactor);
      return {
        details: {
          type: "menu",
          flowId: result.flow_id,
          stepId: result.step_id,
          options,
          ...(placeholders === undefined ? {} : { descriptionPlaceholders: placeholders }),
        },
        help: [`Run \`ha-axi integrations flows step ${result.flow_id}${flags} --menu-option <stepId>\` to choose an option`],
      };
    }
    case "external": {
      const placeholders = compactPlaceholders(result.description_placeholders, redactor);
      const handoffFile = meta.handoffFile ?? "";
      return {
        details: {
          type: "external",
          flowId: result.flow_id,
          stepId: result.step_id,
          handoffFile,
          ...(placeholders === undefined ? {} : { descriptionPlaceholders: placeholders }),
        },
        help: [
          `Open the URL stored in ${handoffFile} in a browser to complete authorization`,
          `Run \`ha-axi integrations flows resume ${result.flow_id}${flags}\` after completing the browser step`,
          `Run \`ha-axi integrations flows abort ${result.flow_id}${kindOnly}\` to cancel`,
        ],
      };
    }
    case "external_done":
      return {
        details: {
          type: "external_done",
          flowId: result.flow_id,
          stepId: result.step_id ?? null,
        },
        help: [`Run \`ha-axi integrations flows resume ${result.flow_id}${flags}\` to advance the flow`],
      };
    case "progress": {
      const placeholders = compactPlaceholders(result.description_placeholders, redactor);
      return {
        details: {
          type: "progress",
          flowId: result.flow_id,
          stepId: result.step_id,
          progressAction: result.progress_action,
          ...(placeholders === undefined ? {} : { descriptionPlaceholders: placeholders }),
        },
        help: [`Run \`ha-axi integrations flows resume ${result.flow_id}${flags}\` to poll progress`],
      };
    }
    case "progress_done":
      return {
        details: {
          type: "progress_done",
          flowId: result.flow_id,
          stepId: result.step_id ?? null,
        },
        help: [`Run \`ha-axi integrations flows resume ${result.flow_id}${flags}\` to continue`],
      };
    case "abort": {
      const completed = result.reason === "reconfigure_successful";
      const placeholders = compactPlaceholders(result.description_placeholders, redactor);
      const help = completed
        ? meta.kind === "subentries" && meta.entryId !== undefined
          ? [`Run \`ha-axi integrations subentries list ${meta.entryId}\` to inspect updated subentries`]
          : meta.entryId !== undefined
            ? [`Run \`ha-axi integrations get ${meta.entryId}\` to inspect the updated entry`]
            : ["Run `ha-axi integrations list` to inspect entries"]
        : [];
      return {
        details: {
          type: "abort",
          flowId: result.flow_id,
          reason: result.reason,
          completed,
          ...(placeholders === undefined ? {} : { descriptionPlaceholders: placeholders }),
        },
        help,
      };
    }
    case "create_entry": {
      const next = result.next_flow;
      const nextKind = next != null ? (NEXT_FLOW_KINDS[next[0]] ?? "config") : undefined;
      const nextFlowId = next != null ? next[1] : undefined;
      const nextEntryId = result.result?.entry_id ?? meta.entryId;
      const nextHelp = nextKind !== undefined && nextFlowId !== undefined
        ? [`Run \`ha-axi integrations flows resume ${nextFlowId}${flowFlags(nextKind, nextEntryId)}\` to continue the chained flow`]
        : [];
      return {
        details: {
          type: "create_entry",
          flowId: result.flow_id,
          ...(typeof result.title === "string" ? { title: redactor.untrustedText(result.title) } : {}),
          ...(result.result != null ? { entry: redactPayload(result.result, redactor) } : {}),
          ...(nextKind !== undefined && nextFlowId !== undefined ? { nextFlow: { kind: nextKind, flowId: nextFlowId } } : {}),
        },
        help: nextHelp,
      };
    }
  }
}
