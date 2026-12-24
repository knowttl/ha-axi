import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Context, type Handler, listing, parse, PAYLOAD, payload, SELECT, selector, selectorFlags } from "../../core/output/command.ts";
import { connect, type Session } from "../../core/transport/rest.ts";
import { readWsJson, type WsResult } from "../../core/transport/ws.ts";
import { type Readback, runWrite, WRITE_OPTIONS, type WriteContext } from "../../core/writes/coordinator.ts";
import { type Helper, HELPER_TYPES, HELPERS, type Row } from "./types.ts";

const CLEAR_FLAG = /^--clear-([a-z_]+)$/;
const HELPER_ID = /^[a-z0-9_]+$/;
const rowSchema = z.looseObject({ id: z.string(), name: z.string(), icon: z.string().nullish() });
type Values = { readonly config?: string | undefined; readonly profile?: string | undefined };

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const stored = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([key, value]) => key !== "id" && value !== null && value !== undefined));

function helperOf(type: string): Helper {
  const helper = HELPERS.find((candidate) => candidate.type === type);
  if (helper === undefined) throw new AxiError("INVALID_ARGUMENT", `<type> must be one of ${HELPER_TYPES.join(", ")}`);
  return helper;
}

function helperId(value: string): string {
  if (!HELPER_ID.test(value)) throw new AxiError("INVALID_ARGUMENT", "<id> must look like example_flag (lowercase letters, digits and underscores)", ["Run `ha-axi helpers list` to see IDs"]);
  return value;
}

function open(values: Values, context: Context): WriteContext {
  const { host, files, redactor, userAgent } = context;
  const selection = selectProfile(selector(values), host, files);
  return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
}

const readAll = async (session: Session, helper: Helper, context: Context): Promise<readonly Row[]> =>
  await readWsJson(session, { type: helper.listType, payload: {} }, z.array(rowSchema), context.redactor);

async function find(session: Session, helper: Helper, id: string, context: Context, values: Values): Promise<Row> {
  const row = (await readAll(session, helper, context)).find((candidate) => candidate["id"] === id);
  if (row === undefined) throw new AxiError("NOT_FOUND", `${helper.type} ${id} was not found`, [`Run \`ha-axi helpers list --type ${helper.type}${selectorFlags(values)}\` to see IDs`]);
  return row;
}

async function body(schema: z.ZodType<Row>, helper: Helper, mode: string, values: { readonly "payload-file"?: string | undefined; readonly stdin?: boolean | undefined }, context: Context): Promise<Row | undefined> {
  const input = await payload(values, context.stdin, "write", context.redactor);
  if (input === undefined) return undefined;
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue === undefined ? "" : `: ${issue.path.length === 0 ? "" : `${issue.path.join(".")} `}${issue.message}`;
    throw new AxiError("INVALID_ARGUMENT", `ha-axi helpers ${mode} ${helper.type} accepts only ${helper.fields}${detail}`);
  }
  return parsed.data;
}

function matches(found: Row | undefined, fields: Row, cleared: readonly string[]): boolean {
  if (found === undefined) return false;
  const observed = stored(found);
  return Object.entries(fields).every(([field, expected]) => isDeepStrictEqual(expected, observed[field])) && cleared.every((field) => observed[field] === undefined);
}

function clearFlags(args: readonly string[]): { readonly rest: readonly string[]; readonly cleared: readonly string[] } {
  const cleared = new Set<string>();
  const rest: string[] = [];
  let literal = false;
  for (const arg of args) {
    const field = literal ? undefined : CLEAR_FLAG.exec(arg)?.[1];
    if (arg === "--") literal = true;
    if (field === undefined) rest.push(arg);
    else cleared.add(field);
  }
  return { rest, cleared: [...cleared].sort(compare) };
}

const list: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, type: { type: "string" } }, 0);
  const wanted = values.type === undefined ? HELPERS : [helperOf(values.type)];
  const { session } = open(values, context);
  const rows = [];
  for (const helper of wanted) {
    for (const row of [...(await readAll(session, helper, context))].sort((a, b) => compare(String(a["id"]), String(b["id"])))) {
      rows.push({ type: helper.type, id: context.redactor.text(String(row["id"])), name: context.redactor.text(String(row["name"])), icon: typeof row["icon"] === "string" ? context.redactor.text(row["icon"]) : null });
    }
  }
  return {
    ...listing("helpers", rows, values.type === undefined ? "no helpers" : `no helpers of type ${values.type}`),
    ...(rows.length > 0 ? { help: ["Run `ha-axi helpers update <type> <id> (--payload-file <path> | --stdin) [--clear-<field>]` to preview a change"] } : {}),
  };
};

const create: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 1);
  const helper = helperOf(positionals[0] ?? "");
  const fields = await body(helper.create, helper, "create", values, context);
  if (fields === undefined) throw new AxiError("INVALID_ARGUMENT", `Pass the ${helper.type} fields as one JSON object with --payload-file <path> or --stdin`);
  const write = open(values, context);
  const verify = async (result: WsResult): Promise<Readback> => {
    const { id } = z.looseObject({ id: z.string() }).parse(result.success ? result.result : undefined);
    const found = (await readAll(write.session, helper, context)).find((row) => row["id"] === id);
    return { outcome: matches(found, fields, []) ? "executed_verified" : "executed_mismatch", details: { id } };
  };
  return await runWrite({
    grantId: "helpers.create",
    target: `${helper.type} ${String(fields["name"])}`,
    ws: { type: `${helper.type}/create`, payload: fields },
    before: () => Promise.resolve({ snapshot: null, changes: { before: null, after: fields } }),
    verify,
  }, values, write);
};

const update: Handler = async (args, context) => {
  const { rest, cleared } = clearFlags(args);
  const { values, positionals } = parse(rest, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 2);
  const helper = helperOf(positionals[0] ?? "");
  const id = helperId(positionals[1] ?? "");
  const unknownFlag = cleared.find((field) => !helper.clearable.includes(field));
  if (unknownFlag !== undefined) {
    throw new AxiError("INVALID_ARGUMENT", `--clear-${unknownFlag} is not available for ${helper.type}; clearable fields: ${helper.clearable.join(", ")}`);
  }
  const fields = (await body(helper.update, helper, "update", values, context)) ?? {};
  if (Object.keys(fields).length === 0 && cleared.length === 0) {
    throw new AxiError("INVALID_ARGUMENT", "Pass at least one field to change with --payload-file <path> or --stdin, or a --clear-<field> flag");
  }
  const clash = cleared.find((field) => Object.hasOwn(fields, field));
  if (clash !== undefined) throw new AxiError("INVALID_ARGUMENT", `${clash} is both set in the payload and cleared with --clear-${clash}`);
  const write = open(values, context);
  let desired: Row | undefined;
  const before = async () => {
    const current = await find(write.session, helper, id, context, values);
    desired = Object.fromEntries(Object.entries({ ...stored(current), ...fields }).filter(([field]) => !cleared.includes(field)));
    const changed = [...Object.keys(fields), ...cleared];
    return {
      snapshot: current,
      changes: {
        before: Object.fromEntries(changed.map((field) => [field, current[field] ?? null])),
        after: { ...fields, ...Object.fromEntries(cleared.map((field) => [field, null])) },
      },
    };
  };
  const send = () => {
    if (desired === undefined) throw new AxiError("INVALID_ARGUMENT", "The helper was not read before the update");
    return { type: `${helper.type}/update`, payload: { [helper.idKey]: id, ...desired } };
  };
  const verify = async (): Promise<Readback> => {
    const found = (await readAll(write.session, helper, context)).find((row) => row["id"] === id);
    return { outcome: matches(found, desired ?? {}, cleared) ? "executed_verified" : "executed_mismatch" };
  };
  return await runWrite({
    grantId: "helpers.update",
    target: `${helper.type} ${id}`,
    ws: { type: `${helper.type}/update`, payload: { [helper.idKey]: id, ...fields, ...(cleared.length > 0 ? { clear: cleared } : {}) } },
    send,
    before,
    verify,
  }, values, write);
};

const remove: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 2);
  const helper = helperOf(positionals[0] ?? "");
  const id = helperId(positionals[1] ?? "");
  const write = open(values, context);
  const before = async () => {
    const current = await find(write.session, helper, id, context, values);
    return { snapshot: current, changes: { before: current, after: null } };
  };
  const verify = async (): Promise<Readback> => ({
    outcome: (await readAll(write.session, helper, context)).some((row) => row["id"] === id) ? "executed_mismatch" : "executed_verified",
  });
  return await runWrite({ grantId: "helpers.delete", target: `${helper.type} ${id}`, ws: { type: `${helper.type}/delete`, payload: { [helper.idKey]: id } }, before, verify }, values, write);
};

export const handlers: Readonly<Record<string, Handler>> = {
  "helpers list": list,
  "helpers create": create,
  "helpers update": update,
  "helpers delete": remove,
};
