import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { redactPayload, type Redactor } from "../../core/credentials/redact.ts";
import { type Context, type Handler, type JsonObject, listing, parse, PAYLOAD, payload, recordSchema, SELECT, selector, selectorFlags, stateSchema } from "../../core/output/command.ts";
import { connect, readJson, readResource, type Session } from "../../core/transport/rest.ts";
import { type Readback, runWrite, WRITE_OPTIONS, type WriteContext } from "../../core/writes/coordinator.ts";

const RESOURCE_NOT_FOUND = "Resource not found";

type State = z.infer<typeof stateSchema>;
type Config = z.infer<typeof recordSchema>;
type Flags = { readonly config?: string | undefined; readonly profile?: string | undefined };

export type Kind = {
  readonly group: "scripts" | "scenes";
  readonly noun: "script" | "scene";
  readonly pattern: RegExp;
  readonly idRule: string;
  readonly storesId: boolean;
  readonly lastTriggered: boolean;
  readonly listHelp: string;
  readonly configId: (state: State) => string | null;
};

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const nullableText = (value: unknown, redactor: Redactor): string | null => (typeof value === "string" ? redactor.text(value) : null);

export function resource(kind: Kind): Readonly<Record<string, Handler>> {
  const { group, noun } = kind;
  const label = `${noun[0]?.toUpperCase() ?? ""}${noun.slice(1)}`;
  const configPath = (id: string): string => `/api/config/${noun}/config/${id}`;

  function open(values: Flags, context: Context): WriteContext {
    const { host, files, redactor, userAgent } = context;
    const selection = selectProfile(selector(values), host, files);
    return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
  }

  function configId(value: string): string {
    if (!kind.pattern.test(value)) {
      throw new AxiError("INVALID_ARGUMENT", `<id> must be ${kind.idRule}`, [`Run \`ha-axi ${group} list\` to see config IDs`]);
    }
    return value;
  }

  async function readConfig(session: Session, id: string): Promise<Config | null> {
    try {
      return await readResource(session, configPath(id), RESOURCE_NOT_FOUND, recordSchema);
    } catch (error) {
      if (error instanceof AxiError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  }

  async function states(session: Session) {
    const all = await readJson(session, { method: "GET", path: "/api/states" }, z.array(stateSchema));
    return all
      .filter((state) => state.entity_id.startsWith(`${noun}.`))
      .sort((a, b) => compare(a.entity_id, b.entity_id))
      .map((state) => ({ ...state, id: kind.configId(state) }));
  }

  async function yamlEntity(session: Session, id: string): Promise<string | undefined> {
    return (await states(session)).find((state) => state.id === id)?.entity_id;
  }

  async function missing(session: Session, id: string, values: Flags, redactor: Redactor): Promise<AxiError> {
    const entity = await yamlEntity(session, id);
    if (entity !== undefined) {
      return new AxiError("NOT_EDITABLE", `${label} ${id} (${redactor.text(entity)}) is defined in YAML, so Home Assistant cannot read or change its config through the API`, [
        "Edit it in Home Assistant's YAML configuration",
      ]);
    }
    return new AxiError("NOT_FOUND", `${label} ${id} was not found`, [`Run \`ha-axi ${group} list${selectorFlags(values)}\` to see config IDs`]);
  }

  const list: Handler = async (args, context) => {
    const { values } = parse(args, SELECT, 0);
    const { redactor } = context;
    const rows = (await states(open(values, context).session)).map((state) => ({
      entity_id: redactor.text(state.entity_id),
      id: nullableText(state.id, redactor),
      name: nullableText(state.attributes["friendly_name"], redactor),
      state: redactor.text(state.state),
      ...(kind.lastTriggered ? { last_triggered: nullableText(state.attributes["last_triggered"], redactor) } : {}),
    }));
    return {
      ...listing(group, rows, `no ${group}`),
      ...(rows.length > 0 ? { help: [`Run \`ha-axi ${group} get <id>${selectorFlags(values)}\` for one ${noun}'s config; ${kind.listHelp}`] } : {}),
    };
  };

  const get: Handler = async (args, context) => {
    const { values, positionals } = parse(args, SELECT, 1);
    const id = configId(positionals[0] ?? "");
    const { session } = open(values, context);
    const config = await readConfig(session, id);
    if (config === null) throw await missing(session, id, values, context.redactor);
    return { id, config: redactPayload(config, context.redactor) };
  };

  async function requestedConfig(values: { readonly "payload-file"?: string | undefined; readonly stdin?: boolean | undefined }, id: string, stdin: () => Promise<Buffer>, redactor: Redactor): Promise<JsonObject> {
    const body = await payload(values, stdin, "write", redactor);
    if (body === undefined) throw new AxiError("INVALID_ARGUMENT", `Pass the ${noun} config as one JSON object with --payload-file <path> or --stdin`);
    if (!kind.storesId) {
      if (Object.hasOwn(body, "id")) throw new AxiError("INVALID_ARGUMENT", `A ${noun} config has no id; the ID is the <id> argument`);
      return body;
    }
    if (Object.hasOwn(body, "id") && body["id"] !== id) throw new AxiError("INVALID_ARGUMENT", `The payload id must be omitted or equal <id> (${id})`);
    return { ...body, id };
  }

  const upsert = (mode: "create" | "update"): Handler => async (args, context) => {
    const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 1);
    const id = configId(positionals[0] ?? "");
    const config = await requestedConfig(values, id, context.stdin, context.redactor);
    const write = open(values, context);
    const before = async () => {
      const current = await readConfig(write.session, id);
      if (mode === "update" && current === null) throw await missing(write.session, id, values, context.redactor);
      if (mode === "create" && (current !== null || (await yamlEntity(write.session, id)) !== undefined)) {
        throw new AxiError("ALREADY_EXISTS", `${label} ${id} already exists; nothing was sent`, [
          `Run \`ha-axi ${group} update ${id} --payload-file <path>${selectorFlags(values)}\` to change a UI ${noun}, or choose a new ID`,
        ]);
      }
      return { snapshot: current, changes: { before: current, after: config } };
    };
    const verify = async (): Promise<Readback> => {
      const observed = await readConfig(write.session, id);
      return { outcome: observed !== null && isDeepStrictEqual(observed, config) ? "executed_verified" : "executed_mismatch" };
    };
    const rest = { method: "POST", path: configPath(id), body: Buffer.from(JSON.stringify(config)) } as const;
    return await runWrite({ grantId: `${group}.write`, target: `${noun} ${id}`, rest, before, verify }, values, write);
  };

  const remove: Handler = async (args, context) => {
    const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
    const id = configId(positionals[0] ?? "");
    const write = open(values, context);
    const before = async () => {
      const current = await readConfig(write.session, id);
      if (current === null) throw await missing(write.session, id, values, context.redactor);
      return { snapshot: current, changes: { before: current, after: null } };
    };
    const verify = async (): Promise<Readback> => ({ outcome: (await readConfig(write.session, id)) === null ? "executed_verified" : "executed_mismatch" });
    return await runWrite({ grantId: `${group}.delete`, target: `${noun} ${id}`, rest: { method: "DELETE", path: configPath(id) }, before, verify }, values, write);
  };

  return {
    [`${group} list`]: list,
    [`${group} get`]: get,
    [`${group} create`]: upsert("create"),
    [`${group} update`]: upsert("update"),
    [`${group} delete`]: remove,
  };
}
