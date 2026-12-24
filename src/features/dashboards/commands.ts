import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Context, type Handler, listing, parse, PAYLOAD, payload, SELECT, selector, selectorFlags } from "../../core/output/command.ts";
import { redactPayload } from "../../core/credentials/redact.ts";
import { connect, type Session, validate } from "../../core/transport/rest.ts";
import { readWs, readWsJson, type WsResult, wsFailure } from "../../core/transport/ws.ts";
import { type Readback, runWrite, WRITE_OPTIONS, type WriteContext } from "../../core/writes/coordinator.ts";
import { type Config, configSchema, createSchema, dashboardRow, isStrategy, type Row, resourceRow, summary, updateSchema } from "./types.ts";

type Values = { readonly config?: string | undefined; readonly profile?: string | undefined };
type Payload = { readonly "payload-file"?: string | undefined; readonly stdin?: boolean | undefined };

const URL_PATH = /^[a-z0-9][a-z0-9_-]*$/;
const URL_PATH_FLAG = { "url-path": { type: "string" } } as const;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const where = (urlPath: string | null): string => (urlPath === null ? "the default overview" : `dashboard ${urlPath}`);

function open(values: Values, context: Context): WriteContext {
  const { host, files, redactor, userAgent } = context;
  const selection = selectProfile(selector(values), host, files);
  return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
}

function urlPathOf(value: string | undefined, required: boolean): string | null {
  if (value === undefined) {
    if (required) throw new AxiError("INVALID_ARGUMENT", "--url-path is required", ["Run `ha-axi dashboards list` to see URL paths"]);
    return null;
  }
  if (!URL_PATH.test(value)) {
    throw new AxiError("INVALID_ARGUMENT", "--url-path must look like example-dash (lowercase letters, digits, hyphens and underscores)", ["Run `ha-axi dashboards list` to see URL paths"]);
  }
  return value;
}

const readAll = async (session: Session, context: Context): Promise<readonly z.infer<typeof dashboardRow>[]> =>
  await readWsJson(session, { type: "lovelace/dashboards/list", payload: {} }, z.array(dashboardRow), context.redactor);

async function find(session: Session, urlPath: string, context: Context, values: Values): Promise<z.infer<typeof dashboardRow>> {
  const row = (await readAll(session, context)).find((candidate) => candidate.url_path === urlPath);
  if (row === undefined) throw new AxiError("NOT_FOUND", `Dashboard ${urlPath} was not found`, [`Run \`ha-axi dashboards list${selectorFlags(values)}\` to see URL paths`]);
  return row;
}

async function readConfig(session: Session, urlPath: string | null, context: Context): Promise<Config | null> {
  const label = "WebSocket command lovelace/config";
  const reply = await readWs(session, { type: "lovelace/config", payload: { url_path: urlPath } });
  if (reply.success) return validate(reply.result, configSchema, label);
  if (reply.error.code === "config_not_found") return null;
  throw wsFailure(label, reply.error, context.redactor);
}

async function body<T extends Row>(schema: z.ZodType<T>, mode: string, fields: string, values: Payload, context: Context): Promise<T> {
  const input = await payload(values, context.stdin, "write", context.redactor);
  if (input === undefined) throw new AxiError("INVALID_ARGUMENT", `Pass the dashboard ${mode === "save" ? "config" : "fields"} as one JSON object with --payload-file <path> or --stdin`);
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue === undefined ? "" : `: ${issue.path.length === 0 ? "" : `${issue.path.join(".")} `}${issue.message}`;
    throw new AxiError("INVALID_ARGUMENT", `ha-axi dashboards ${mode} accepts only ${fields}${detail}`);
  }
  return parsed.data;
}

const matches = (found: Row | undefined, fields: Row): boolean => found !== undefined && Object.entries(fields).every(([field, expected]) => isDeepStrictEqual(expected, found[field]));

const list: Handler = async (args, context) => {
  const { values } = parse(args, SELECT, 0);
  const rows = [...(await readAll(open(values, context).session, context))]
    .sort((a, b) => compare(a.url_path, b.url_path))
    .map((row) => ({ id: context.redactor.text(row.id), url_path: context.redactor.text(row.url_path), title: context.redactor.text(row.title), mode: context.redactor.text(row.mode) }));
  return {
    ...listing("dashboards", rows, "no dashboards"),
    help: [
      "The default overview has no URL path: run `ha-axi dashboards get` without --url-path to read it",
      ...(rows.length > 0 ? [`Run \`ha-axi dashboards get --url-path <url_path>${selectorFlags(values)}\` for one dashboard's config`] : []),
    ],
  };
};

const get: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, ...URL_PATH_FLAG }, 0);
  const urlPath = urlPathOf(values["url-path"], false);
  const config = await readConfig(open(values, context).session, urlPath, context);
  if (config === null) {
    throw new AxiError("NOT_FOUND", `${where(urlPath)} has no saved config`, [`Run \`ha-axi dashboards save${urlPath === null ? "" : ` --url-path ${urlPath}`} (--payload-file <path> | --stdin)\` to save one`]);
  }
  return { url_path: urlPath, ...z.record(z.string(), z.unknown()).parse(redactPayload(summary(config), context.redactor)), config: redactPayload(config, context.redactor) };
};

const resources: Handler = async (args, context) => {
  const { values } = parse(args, SELECT, 0);
  const rows = (await readWsJson(open(values, context).session, { type: "lovelace/resources", payload: {} }, z.array(resourceRow), context.redactor))
    .map((row) => ({ id: context.redactor.text(row.id), type: context.redactor.text(row.type), url: context.redactor.text(row.url) }));
  return listing("resources", rows, "no resources");
};

const create: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 0);
  const fields = await body(createSchema, "create", "url_path, title, icon, show_in_sidebar, require_admin", values, context);
  const sent = { ...fields, mode: "storage" };
  const write = open(values, context);
  const before = async () => {
    const id = fields.url_path.replaceAll("-", "_");
    const clash = (await readAll(write.session, context)).find((row) => row.url_path === fields.url_path || row.id === id);
    if (clash !== undefined) {
      throw new AxiError("ALREADY_EXISTS", `Dashboard ${clash.url_path} already uses the URL path or ID of ${fields.url_path}; nothing was sent`, [
        `Run \`ha-axi dashboards update --url-path ${clash.url_path}${selectorFlags(values)}\` to change it, or choose a new URL path`,
      ]);
    }
    return { snapshot: null, changes: { before: null, after: sent } };
  };
  const verify = async (result: WsResult): Promise<Readback> => {
    const { id } = z.looseObject({ id: z.string() }).parse(result.success ? result.result : undefined);
    const found = (await readAll(write.session, context)).find((row) => row.id === id);
    return { outcome: matches(found, sent) ? "executed_verified" : "executed_mismatch", details: { dashboard_id: id, url_path: fields.url_path } };
  };
  return await runWrite({ grantId: "dashboards.write", target: `dashboard ${fields.url_path}`, ws: { type: "lovelace/dashboards/create", payload: sent }, before, verify }, values, write);
};

const update: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, ...URL_PATH_FLAG, ...PAYLOAD, ...WRITE_OPTIONS }, 0);
  const urlPath = urlPathOf(values["url-path"], true) ?? "";
  const fields = await body(updateSchema, "update", "title, icon, show_in_sidebar, require_admin", values, context);
  if (Object.keys(fields).length === 0) throw new AxiError("INVALID_ARGUMENT", "Pass at least one field to change with --payload-file <path> or --stdin");
  const write = open(values, context);
  const current = await find(write.session, urlPath, context, values);
  const before = () => {
    const previous = Object.fromEntries(Object.keys(fields).map((field) => [field, current[field] ?? null]));
    return Promise.resolve({ snapshot: previous, changes: { dashboard_id: current.id, before: previous, after: fields } });
  };
  const verify = async (): Promise<Readback> => {
    const found = (await readAll(write.session, context)).find((row) => row.id === current.id);
    return { outcome: matches(found, fields) ? "executed_verified" : "executed_mismatch" };
  };
  return await runWrite({ grantId: "dashboards.write", target: `dashboard ${urlPath}`, ws: { type: "lovelace/dashboards/update", payload: { dashboard_id: current.id, ...fields } }, before, verify }, values, write);
};

const save: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, ...URL_PATH_FLAG, ...PAYLOAD, ...WRITE_OPTIONS, "replace-strategy": { type: "boolean" } }, 0);
  const urlPath = urlPathOf(values["url-path"], false);
  const config = await body(configSchema, "save", "a config with a views list or a strategy object, not both", values, context);
  const write = open(values, context);
  const before = async () => {
    const current = await readConfig(write.session, urlPath, context);
    if (current !== null && isStrategy(current) && values["replace-strategy"] !== true) {
      throw new AxiError("STRATEGY_OVERWRITE_REFUSED", `${where(urlPath)} uses the generated ${current.strategy.type} strategy; saving would replace it; nothing was sent`, [
        "Add --replace-strategy to replace the strategy with the saved config",
      ]);
    }
    const warnings = current !== null && isStrategy(current) ? [`Replaces the ${current.strategy.type} strategy with a stored config`] : [];
    return { snapshot: current, changes: { url_path: urlPath, before: summary(current), after: summary(config), ...(warnings.length > 0 ? { warnings } : {}) } };
  };
  const verify = async (): Promise<Readback> => ({
    outcome: isDeepStrictEqual(await readConfig(write.session, urlPath, context), config) ? "executed_verified" : "executed_mismatch",
  });
  return await runWrite({ grantId: "dashboards.write", target: where(urlPath), ws: { type: "lovelace/config/save", payload: { url_path: urlPath, config } }, before, verify }, values, write);
};

const remove: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, ...URL_PATH_FLAG, ...WRITE_OPTIONS }, 0);
  const urlPath = urlPathOf(values["url-path"], true) ?? "";
  const write = open(values, context);
  let current: z.infer<typeof dashboardRow> | undefined;
  const before = async () => {
    current = await find(write.session, urlPath, context, values);
    return { snapshot: current, changes: { before: current, after: null } };
  };
  const send = () => {
    if (current === undefined) throw new AxiError("INVALID_ARGUMENT", "The dashboard was not read before the delete");
    return { type: "lovelace/dashboards/delete", payload: { dashboard_id: current.id } };
  };
  const verify = async (): Promise<Readback> => ({
    outcome: (await readAll(write.session, context)).some((row) => row.id === current?.id) ? "executed_mismatch" : "executed_verified",
  });
  return await runWrite({ grantId: "dashboards.delete", target: `dashboard ${urlPath}`, ws: { type: "lovelace/dashboards/delete", payload: { url_path: urlPath } }, send, before, verify }, values, write);
};

export const handlers: Readonly<Record<string, Handler>> = {
  "dashboards list": list,
  "dashboards get": get,
  "dashboards resources": resources,
  "dashboards create": create,
  "dashboards update": update,
  "dashboards save": save,
  "dashboards delete": remove,
};
