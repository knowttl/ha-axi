import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { redactPayload } from "../../core/credentials/redact.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Context, type Handler, listing, parse, SELECT, selector } from "../../core/output/command.ts";
import { connect, readJson } from "../../core/transport/rest.ts";
import { readWsJson } from "../../core/transport/ws.ts";
import { reload, disable, enable, remove, deleteSubentry } from "./lifecycle.ts";
import { flowsAbort, flowsIgnore, flowsResume, flowsStart, flowsStep, optionsStart, subentriesStart } from "./flows.ts";

type Selector = { readonly config?: string | undefined; readonly profile?: string | undefined };
const open = (values: Selector, context: Context) => connect(selectProfile(selector(values), context.host, context.files), context.host, context.files, context.redactor, context.userAgent);
const entrySchema = z.object({ entry_id: z.string(), domain: z.string(), title: z.string(), state: z.string() }).loose();
const subSchema = z.array(z.object({ subentry_id: z.string(), subentry_type: z.string(), title: z.string(), unique_id: z.string().nullable() }));
const flowSchema = z.array(z.object({ flow_id: z.string(), handler: z.string(), step_id: z.string().nullish(), context: z.object({ source: z.string(), unique_id: z.string().nullish(), title_placeholders: z.record(z.string(), z.unknown()).nullish() }) }));
const id = (value: string) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new AxiError("INVALID_ARGUMENT", "Invalid entry ID");
  return value;
};
const subentries = async (values: Selector, context: Context, entryId: string) => {
  const items = await readWsJson(open(values, context), { type: "config_entries/subentries/list", payload: { entry_id: entryId } }, subSchema, context.redactor);
  return items.map((item) => ({ subentryId: item.subentry_id, subentryType: item.subentry_type, title: context.redactor.text(item.title), uniqueId: item.unique_id }));
};
const list: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, domain: { type: "string" } }, 0);
  const entries = await readWsJson(open(values, context), { type: "config_entries/get", payload: values.domain === undefined ? {} : { domain: values.domain } }, z.array(entrySchema), context.redactor);
  const rows = entries.map((entry) => ({ domain: entry.domain, title: context.redactor.text(entry.title), state: entry.state, entryId: entry.entry_id }));
  return { ...listing("integrations", rows, "no integration config entries"), loaded: entries.filter((entry) => entry.state === "loaded").length };
};
const get: Handler = async (args, context) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const entryId = id(positionals[0] ?? "");
  const schema = z.object({ config_entry: entrySchema.extend({ supports_options: z.boolean(), supports_reconfigure: z.boolean(), supported_subentry_types: z.record(z.string(), z.unknown()), disabled_by: z.string().nullable(), reason: z.string().nullable(), num_subentries: z.number() }) });
  const { config_entry: entry } = await readWsJson(open(values, context), { type: "config_entries/get_single", payload: { entry_id: entryId } }, schema, context.redactor);
  return { entry: redactPayload(entry, context.redactor), ...(entry.num_subentries > 0 ? { subentries: await subentries(values, context, entryId) } : {}), help: [`Run ha-axi integrations subentries list ${entryId} to inspect subentries`] };
};
const subList: Handler = async (args, context) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const entryId = id(positionals[0] ?? "");
  return listing("subentries", await subentries(values, context, entryId), `no subentries for ${entryId}`);
};
const handlersList: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, type: { type: "string" }, search: { type: "string" }, all: { type: "boolean" } }, 0);
  const query = values.type === undefined ? [] : [["type", values.type] as const];
  const domains = await readJson(open(values, context), { method: "GET", path: "/api/config/config_entries/flow_handlers", query }, z.array(z.string()));
  const filtered = domains.filter((domain) => values.search === undefined || domain.toLowerCase().includes(values.search.toLowerCase()));
  const rows = values.all ? filtered : filtered.slice(0, 100);
  return { count: rows.length, handlers: rows.length === 0 ? "0 results: no integration handlers" : rows, total: filtered.length, help: ["Use --search to filter or --all to show every handler"] };
};
const flowsList: Handler = async (args, context) => {
  const { values } = parse(args, SELECT, 0);
  const flows = await readWsJson(open(values, context), { type: "config_entries/flow/progress", payload: {} }, flowSchema, context.redactor);
  const rows = flows.map((flow) => ({ flowId: flow.flow_id, handler: flow.handler, source: flow.context.source, stepId: flow.step_id ?? null, ignorable: flow.context.unique_id != null, placeholders: redactPayload(flow.context.title_placeholders ?? {}, context.redactor) }));
  return { ...listing("flows", rows, "no integration flows"), help: ["Run ha-axi integrations flows resume <flow_id> to continue a flow", ...(rows.some((row) => row.ignorable) ? ["Run ha-axi integrations flows ignore <flow_id> --title <title> to ignore a flow"] : [])] };
};
export const handlers: Readonly<Record<string, Handler>> = {
  "integrations reload": reload,
  "integrations disable": disable,
  "integrations enable": enable,
  "integrations remove": remove,
  "integrations subentries delete": deleteSubentry,
  "integrations list": list,
  "integrations get": get,
  "integrations handlers": handlersList,
  "integrations flows list": flowsList,
  "integrations subentries list": subList,
  "integrations flows start": flowsStart,
  "integrations options start": optionsStart,
  "integrations subentries start": subentriesStart,
  "integrations flows resume": flowsResume,
  "integrations flows step": flowsStep,
  "integrations flows abort": flowsAbort,
  "integrations flows ignore": flowsIgnore,
};
