import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { redactPayload } from "../../core/credentials/redact.ts";
import { entityId, type Handler, listing, parse, PAYLOAD, payload, SELECT, selector } from "../../core/output/command.ts";
import { connect, readJson, type Session } from "../../core/transport/rest.ts";
import { type Readback, runWrite, WRITE_OPTIONS } from "../../core/writes/coordinator.ts";

const DOMAIN = /^[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*$/u;

const stateSchema = z.object({
  entity_id: z.string(),
  state: z.string(),
  attributes: z.record(z.string(), z.unknown()),
  last_changed: z.string(),
  last_updated: z.string().optional(),
});

type State = z.infer<typeof stateSchema>;

const friendlyName = (state: State): string | null => {
  const name = state.attributes["friendly_name"];
  return typeof name === "string" ? name : null;
};

const row = (state: State) => ({ entity_id: state.entity_id, state: state.state, friendly_name: friendlyName(state), last_changed: state.last_changed });

async function readState(session: Session, entity: string): Promise<State> {
  try {
    return await readJson(session, { method: "GET", path: `/api/states/${entity}` }, stateSchema);
  } catch (error) {
    if (!(error instanceof AxiError) || error.code !== "NOT_FOUND") throw error;
    throw new AxiError("NOT_FOUND", `Entity ${entity} was not found`, ["Run `ha-axi states list` to see the entity IDs Home Assistant knows"]);
  }
}

const statesList: Handler = async (args, { host, files, redactor, userAgent }) => {
  const { values } = parse(args, { ...SELECT, domain: { type: "string" } }, 0);
  const domain = values.domain;
  if (domain !== undefined && !DOMAIN.test(domain)) throw new AxiError("INVALID_ARGUMENT", "--domain must be a domain such as light or sensor");
  const session = connect(selectProfile(selector(values), host, files), host, files, redactor, userAgent);
  const states = await readJson(session, { method: "GET", path: "/api/states" }, z.array(stateSchema));
  const rows = states
    .filter((state) => domain === undefined || state.entity_id.startsWith(`${domain}.`))
    .sort((a, b) => (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0))
    .map(row);
  const scope = domain === undefined ? "" : ` in domain ${domain}`;
  return {
    ...listing("states", rows, `no entities${scope}`),
    help: rows.length > 0 ? ["Run `ha-axi states get <entity_id>` for one entity's attributes"] : ["Run `ha-axi states list` without --domain to see every domain"],
  };
};

const statesGet: Handler = async (args, { host, files, redactor, userAgent }) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const entity = entityId(positionals[0] ?? "", "<entity_id>");
  const session = connect(selectProfile(selector(values), host, files), host, files, redactor, userAgent);
  const state = await readState(session, entity);
  return {
    ...row(state),
    ...(state.last_updated === undefined ? {} : { last_updated: state.last_updated }),
    attributes: redactPayload(state.attributes, redactor),
  };
};

const statesSet: Handler = async (args, { host, files, redactor, userAgent, stdin }) => {
  const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 2);
  const entity = entityId(positionals[0] ?? "", "<entity_id>");
  const value = positionals[1] ?? "";
  const attributes = await payload(values, stdin);
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, userAgent);
  const path = `/api/states/${entity}`;
  const before = async (): Promise<unknown> => {
    try {
      const { entity_id, state, attributes: current } = await readState(session, entity);
      return { entity_id, state, attributes: current };
    } catch (error) {
      if (error instanceof AxiError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  };
  const verify = async (): Promise<Readback> => {
    const observed = await readState(session, entity);
    const matches = observed.state === value &&
      Object.entries(attributes ?? {}).every(([key, expected]) => isDeepStrictEqual(observed.attributes[key], expected));
    return { outcome: matches ? "executed_verified" : "executed_mismatch", details: { state: observed.state } };
  };
  const body = Buffer.from(JSON.stringify({ state: value, ...(attributes === undefined ? {} : { attributes }) }));
  return await runWrite({ grantId: "states.set", target: entity, rest: { method: "POST", path, body }, before, verify }, values, {
    host, files, redactor, selection, session,
  });
};

export const handlers: Readonly<Record<string, Handler>> = {
  "states list": statesList,
  "states get": statesGet,
  "states set": statesSet,
};
