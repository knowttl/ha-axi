import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Context, type Handler, isDomain, listing, parse, PAYLOAD, payload, refusedFlag, SELECT, selector, selectorFlags } from "../../core/output/command.ts";
import { connect, type Session } from "../../core/transport/rest.ts";
import { readWsJson, type WsResult } from "../../core/transport/ws.ts";
import { type Readback, runWrite, WRITE_OPTIONS, type WriteContext } from "../../core/writes/coordinator.ts";
import type { Filter, Kind, Row } from "./kinds.ts";

const SET_FIELDS = new Set(["labels", "aliases"]);
const LIST_FILTERS = {
  domain: { type: "string" },
  area: { type: "string" },
  device: { type: "string" },
  label: { type: "string" },
  floor: { type: "string" },
  manufacturer: { type: "string" },
} as const;
const FILTER_NAMES: readonly Filter[] = ["domain", "area", "device", "label", "floor", "manufacturer"];

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (value: readonly unknown[]): string[] => [...new Set(value.map(String))].sort(compare);

function same(field: string, expected: unknown, actual: unknown): boolean {
  const observed = actual ?? null;
  return SET_FIELDS.has(field) && Array.isArray(expected) && Array.isArray(observed)
    ? isDeepStrictEqual(sorted(expected), sorted(observed))
    : isDeepStrictEqual(expected, observed);
}

export function resource(kind: Kind): Readonly<Record<string, Handler>> {
  const { group, noun, rowKey } = kind;
  const label = `${noun[0]?.toUpperCase() ?? ""}${noun.slice(1)}`;
  const registry = `ha-axi registries ${group}`;
  const idOf = (row: Row): string => String(row[rowKey]);

  function open(values: { readonly config?: string | undefined; readonly profile?: string | undefined }, context: Context): WriteContext {
    const { host, files, redactor, userAgent } = context;
    const selection = selectProfile(selector(values), host, files);
    return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
  }

  const readAll = async (session: Session, context: Context): Promise<readonly Row[]> =>
    await readWsJson(session, { type: kind.listType, payload: {} }, z.array(kind.row), context.redactor);

  function registryId(value: string): string {
    if (!kind.isId(value)) {
      throw new AxiError("INVALID_ARGUMENT", `<${kind.payloadKey}> must look like ${kind.idExample}`, [`Run \`${registry} list\` to see IDs`]);
    }
    return value;
  }

  async function find(session: Session, id: string, context: Context, values: { readonly config?: string | undefined; readonly profile?: string | undefined }): Promise<Row> {
    const row = (await readAll(session, context)).find((candidate) => idOf(candidate) === id);
    if (row === undefined) throw new AxiError("NOT_FOUND", `${label} ${id} was not found`, [`Run \`${registry} list${selectorFlags(values)}\` to see IDs`]);
    return row;
  }

  const list: Handler = async (args, context) => {
    const { values } = parse(args, { ...SELECT, ...LIST_FILTERS }, 0);
    const active = FILTER_NAMES.filter((name) => values[name] !== undefined);
    for (const name of active) if (kind.filters[name] === undefined) throw refusedFlag(`--${name}`);
    const domain = values.domain;
    if (domain !== undefined && !isDomain(domain)) throw new AxiError("INVALID_ARGUMENT", "--domain must be a domain such as light or input_boolean");
    const rows = (await readAll(open(values, context).session, context))
      .filter((row) => active.every((name) => kind.filters[name]?.(row, values[name] ?? "") === true))
      .sort((a, b) => compare(idOf(a), idOf(b)));
    const scope = active.length === 0 ? "" : ` matching ${active.map((name) => `--${name} ${values[name] ?? ""}`).join(" ")}`;
    return {
      ...listing(group, rows.map((row) => kind.columns(row, context.redactor)), `no ${group}${scope}`),
      ...(rows.length > 0 ? { help: [`Run \`${registry} update <${kind.payloadKey}> --payload-file <path>${selectorFlags(values)}\` to preview a change`] } : {}),
    };
  };

  async function body(schema: z.ZodType<Row>, values: { readonly "payload-file"?: string | undefined; readonly stdin?: boolean | undefined }, mode: string, context: Context): Promise<Row> {
    const input = await payload(values, context.stdin, "write", context.redactor);
    if (input === undefined) throw new AxiError("INVALID_ARGUMENT", `Pass the ${noun} fields as one JSON object with --payload-file <path> or --stdin`);
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail = issue === undefined ? "" : `: ${issue.path.length === 0 ? "" : `${issue.path.join(".")} `}${issue.message}`;
      throw new AxiError("INVALID_ARGUMENT", `${registry} ${mode} accepts only ${kind.fields}${detail}`);
    }
    return parsed.data;
  }

  const observed = (rows: readonly Row[], id: string, fields: Row): Readback => {
    const found = rows.find((row) => idOf(row) === id);
    const match = found !== undefined && Object.entries(fields).every(([field, expected]) => field === "new_entity_id" || same(field, expected, found[field]));
    return { outcome: match ? "executed_verified" : "executed_mismatch" };
  };

  const create: Handler = async (args, context) => {
    if (kind.create === undefined) throw new AxiError("INVALID_ARGUMENT", `${registry} has no create command`);
    const { values } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 0);
    const fields = await body(kind.create, values, "create", context);
    const write = open(values, context);
    const before = async () => {
      const name = String(fields["name"]).trim().toLowerCase();
      const clash = (await readAll(write.session, context)).find((row) => typeof row["name"] === "string" && row["name"].trim().toLowerCase() === name);
      if (clash !== undefined) {
        throw new AxiError("ALREADY_EXISTS", `${label} ${idOf(clash)} already uses the name ${String(fields["name"])}; nothing was sent`, [
          `Run \`${registry} update ${idOf(clash)} --payload-file <path>${selectorFlags(values)}\` to change it, or choose a new name`,
        ]);
      }
      return { snapshot: null, changes: { before: null, after: fields } };
    };
    const verify = async (result: WsResult): Promise<Readback> => {
      const created = z.looseObject({ [rowKey]: z.string() }).parse(result.success ? result.result : undefined);
      const id = String(created[rowKey]);
      const readback = observed(await readAll(write.session, context), id, fields);
      return { ...readback, details: { [rowKey]: id } };
    };
    return await runWrite({ grantId: "registries.write", target: `${noun} ${String(fields["name"])}`, ws: { type: `${kind.writeType}/create`, payload: fields }, before, verify }, values, write);
  };

  const update: Handler = async (args, context) => {
    const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 1);
    const id = registryId(positionals[0] ?? "");
    const fields = await body(kind.update, values, "update", context);
    const write = open(values, context);
    let original: Row | undefined;
    const before = async () => {
      const current = await find(write.session, id, context, values);
      original = current;
      const previous = Object.fromEntries(Object.keys(fields).map((field) => [field, (field === "new_entity_id" ? current["entity_id"] : current[field]) ?? null]));
      const warnings = kind.warnings?.(current, fields) ?? [];
      return { snapshot: previous, changes: { before: previous, after: fields, ...(warnings.length > 0 ? { warnings } : {}) } };
    };
    const verify = async (): Promise<Readback> => {
      const renamed = fields["new_entity_id"];
      const rows = await readAll(write.session, context);
      if (typeof renamed !== "string" || renamed === id) return observed(rows, id, fields);
      const stable = original?.["id"];
      const moved = !rows.some((row) => idOf(row) === id) && (typeof stable !== "string" || rows.find((row) => idOf(row) === renamed)?.["id"] === stable);
      return moved ? observed(rows, renamed, fields) : { outcome: "executed_mismatch" };
    };
    return await runWrite({ grantId: "registries.write", target: `${noun} ${id}`, ws: { type: `${kind.writeType}/update`, payload: { [kind.payloadKey]: id, ...fields } }, before, verify }, values, write);
  };

  const remove: Handler = async (args, context) => {
    const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
    const id = registryId(positionals[0] ?? "");
    const write = open(values, context);
    const before = async () => {
      const current = await find(write.session, id, context, values);
      return { snapshot: current, changes: { before: current, after: null } };
    };
    const verify = async (): Promise<Readback> => ({
      outcome: (await readAll(write.session, context)).some((row) => idOf(row) === id) ? "executed_mismatch" : "executed_verified",
    });
    return await runWrite({ grantId: "registries.delete", target: `${noun} ${id}`, ws: { type: `${kind.writeType}/delete`, payload: { [kind.payloadKey]: id } }, before, verify }, values, write);
  };

  return {
    [`registries ${group} list`]: list,
    ...(kind.create === undefined ? {} : { [`registries ${group} create`]: create }),
    [`registries ${group} update`]: update,
    ...(kind.deletable ? { [`registries ${group} delete`]: remove } : {}),
  };
}
