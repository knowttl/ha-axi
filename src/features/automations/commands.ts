import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { redactPayload, type Redactor } from "../../core/credentials/redact.ts";
import { type Context, type Handler, type JsonObject, listing, parse, PAYLOAD, payload, recordSchema, SELECT, selector, selectorFlags, stateSchema } from "../../core/output/command.ts";
import { connect, readJson, readResource, type Session } from "../../core/transport/rest.ts";
import { readWsJson } from "../../core/transport/ws.ts";
import { type Readback, runWrite, WRITE_OPTIONS, type WriteContext } from "../../core/writes/coordinator.ts";

const CONFIG_ID = /^[A-Za-z0-9_-]{1,255}$/;
const RUN_ID = /^[A-Za-z0-9]{1,64}$/;
const RESOURCE_NOT_FOUND = "Resource not found";

const summarySchema = z.object({
  run_id: z.string(),
  state: z.string(),
  script_execution: z.string().nullable(),
  last_step: z.string().nullable(),
  error: z.string().nullable().optional(),
  trigger: z.string().nullable().optional(),
  timestamp: z.object({ start: z.string(), finish: z.string().nullable() }),
});
const stepSchema = z.object({ path: z.string(), timestamp: z.string(), result: z.unknown().optional(), error: z.string().optional() });
const traceSchema = summarySchema.extend({ trace: z.record(z.string(), z.array(stepSchema)) });

type Config = z.infer<typeof recordSchema>;
type Flags = { readonly config?: string | undefined; readonly profile?: string | undefined };

function open(values: Flags, context: Context): WriteContext {
  const { host, files, redactor, userAgent } = context;
  const selection = selectProfile(selector(values), host, files);
  return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
}

function configId(value: string): string {
  if (!CONFIG_ID.test(value)) {
    throw new AxiError("INVALID_ARGUMENT", "<id> must be an automation config ID of letters, digits, _ or -, such as 1700000000001", [
      "Run `ha-axi automations list` to see config IDs",
    ]);
  }
  return value;
}

const configPath = (id: string): string => `/api/config/automation/config/${id}`;
const nullableText = (value: string | null | undefined, redactor: Redactor): string | null => (value === null || value === undefined ? null : redactor.text(value));

async function readConfig(session: Session, id: string): Promise<Config | null> {
  try {
    return await readResource(session, configPath(id), RESOURCE_NOT_FOUND, recordSchema);
  } catch (error) {
    if (error instanceof AxiError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

async function automationStates(session: Session) {
  const states = await readJson(session, { method: "GET", path: "/api/states" }, z.array(stateSchema));
  return states
    .filter((state) => state.entity_id.startsWith("automation."))
    .sort((a, b) => (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0))
    .map((state) => ({ ...state, id: typeof state.attributes["id"] === "string" ? state.attributes["id"] : null }));
}

async function yamlEntity(session: Session, id: string): Promise<string | undefined> {
  return (await automationStates(session)).find((state) => state.id === id)?.entity_id;
}

async function missing(session: Session, id: string, values: Flags, redactor: Redactor): Promise<AxiError> {
  const entity = await yamlEntity(session, id);
  if (entity !== undefined) {
    return new AxiError("NOT_EDITABLE", `Automation ${id} (${redactor.text(entity)}) is defined in YAML, so Home Assistant cannot read or change its config through the API`, [
      "Edit it in Home Assistant's YAML configuration",
    ]);
  }
  return new AxiError("NOT_FOUND", `Automation ${id} was not found`, [`Run \`ha-axi automations list${selectorFlags(values)}\` to see config IDs`]);
}

const automationsList: Handler = async (args, context) => {
  const { values } = parse(args, SELECT, 0);
  const { redactor } = context;
  const states = await automationStates(open(values, context).session);
  const rows = states.map((state) => {
    const name = state.attributes["friendly_name"];
    const last = state.attributes["last_triggered"];
    return {
      entity_id: redactor.text(state.entity_id),
      id: nullableText(state.id, redactor),
      name: typeof name === "string" ? redactor.text(name) : null,
      state: redactor.text(state.state),
      last_triggered: typeof last === "string" ? redactor.text(last) : null,
    };
  });
  return {
    ...listing("automations", rows, "no automations"),
    ...(rows.length > 0
      ? { help: [`Run \`ha-axi automations get <id>${selectorFlags(values)}\` for one automation's config; an automation with a null id is defined in YAML`] }
      : {}),
  };
};

const automationsGet: Handler = async (args, context) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const id = configId(positionals[0] ?? "");
  const { session } = open(values, context);
  const config = await readConfig(session, id);
  if (config === null) throw await missing(session, id, values, context.redactor);
  return {
    id,
    config: redactPayload(config, context.redactor),
    help: [`Run \`ha-axi automations traces ${id}${selectorFlags(values)}\` to see its recent runs`],
  };
};

const automationsTraces: Handler = async (args, context) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const id = configId(positionals[0] ?? "");
  const { redactor } = context;
  const request = { type: "trace/list", payload: { domain: "automation", item_id: id } } as const;
  const runs = await readWsJson(open(values, context).session, request, z.array(summarySchema), redactor);
  const rows = runs.map((run) => ({
    run_id: redactor.text(run.run_id),
    start: redactor.text(run.timestamp.start),
    script_execution: nullableText(run.script_execution, redactor),
    last_step: nullableText(run.last_step, redactor),
    error: nullableText(run.error, redactor),
  }));
  return {
    ...listing("traces", rows, `no stored traces for automation ${id}`),
    ...(rows.length > 0 ? { help: [`Run \`ha-axi automations trace-get ${id} <run_id>${selectorFlags(values)}\` for one run's steps`] } : {}),
  };
};

const automationsTraceGet: Handler = async (args, context) => {
  const { values, positionals } = parse(args, SELECT, 2);
  const id = configId(positionals[0] ?? "");
  const runId = positionals[1] ?? "";
  if (!RUN_ID.test(runId)) throw new AxiError("INVALID_ARGUMENT", "<run_id> must be the run ID printed by `ha-axi automations traces`");
  const { redactor } = context;
  const request = { type: "trace/get", payload: { domain: "automation", item_id: id, run_id: runId } } as const;
  const run = await readWsJson(open(values, context).session, request, traceSchema, redactor);
  return {
    run_id: redactor.text(run.run_id),
    state: redactor.text(run.state),
    script_execution: nullableText(run.script_execution, redactor),
    trigger: nullableText(run.trigger, redactor),
    last_step: nullableText(run.last_step, redactor),
    error: nullableText(run.error, redactor),
    start: redactor.text(run.timestamp.start),
    finish: nullableText(run.timestamp.finish, redactor),
    steps: Object.values(run.trace).flat().map((step) => ({
      path: redactor.text(step.path),
      timestamp: redactor.text(step.timestamp),
      error: nullableText(step.error, redactor),
      result: redactPayload(step.result ?? null, redactor),
    })),
  };
};

async function requestedConfig(values: { readonly "payload-file"?: string | undefined; readonly stdin?: boolean | undefined }, id: string, stdin: () => Promise<Buffer>): Promise<JsonObject> {
  const body = await payload(values, stdin);
  if (body === undefined) throw new AxiError("INVALID_ARGUMENT", "Pass the automation config as one JSON object with --payload-file <path> or --stdin");
  if (Object.hasOwn(body, "id") && body["id"] !== id) throw new AxiError("INVALID_ARGUMENT", `The payload id must be omitted or equal <id> (${id})`);
  return { ...body, id };
}

const upsert = (mode: "create" | "update"): Handler => async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 1);
  const id = configId(positionals[0] ?? "");
  const config = await requestedConfig(values, id, context.stdin);
  const write = open(values, context);
  const before = async () => {
    const current = await readConfig(write.session, id);
    if (mode === "update" && current === null) throw await missing(write.session, id, values, context.redactor);
    if (mode === "create" && (current !== null || (await yamlEntity(write.session, id)) !== undefined)) {
      throw new AxiError("ALREADY_EXISTS", `Automation ${id} already exists; nothing was sent`, [
        `Run \`ha-axi automations update ${id} --payload-file <path>${selectorFlags(values)}\` to change a UI automation, or choose a new ID`,
      ]);
    }
    return { snapshot: current, changes: { before: current, after: config } };
  };
  const verify = async (): Promise<Readback> => {
    const observed = await readConfig(write.session, id);
    return { outcome: observed !== null && isDeepStrictEqual(observed, config) ? "executed_verified" : "executed_mismatch" };
  };
  const rest = { method: "POST", path: configPath(id), body: Buffer.from(JSON.stringify(config)) };
  return await runWrite({ grantId: "automations.write", target: `automation ${id}`, rest, before, verify }, values, write);
};

const automationsDelete: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
  const id = configId(positionals[0] ?? "");
  const write = open(values, context);
  const before = async () => {
    const current = await readConfig(write.session, id);
    if (current === null) throw await missing(write.session, id, values, context.redactor);
    return { snapshot: current, changes: { before: current, after: null } };
  };
  const verify = async (): Promise<Readback> => ({ outcome: (await readConfig(write.session, id)) === null ? "executed_verified" : "executed_mismatch" });
  return await runWrite({ grantId: "automations.delete", target: `automation ${id}`, rest: { method: "DELETE", path: configPath(id) }, before, verify }, values, write);
};

export const handlers: Readonly<Record<string, Handler>> = {
  "automations list": automationsList,
  "automations get": automationsGet,
  "automations traces": automationsTraces,
  "automations trace-get": automationsTraceGet,
  "automations create": upsert("create"),
  "automations update": upsert("update"),
  "automations delete": automationsDelete,
};
