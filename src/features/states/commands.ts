import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { redactPayload, type Redactor } from "../../core/credentials/redact.ts";
import { entityId, type Handler, listing, parse, PAYLOAD, payload, SELECT, selector, selectorFlags, stateFor, stateSchema } from "../../core/output/command.ts";
import { connect, readEntityState, readJson, type Session } from "../../core/transport/rest.ts";
import { type Readback, runWrite, WRITE_OPTIONS } from "../../core/writes/coordinator.ts";

const STATE_VALUE = /^[\s\S]{0,255}$/u;
const DOMAIN = /^[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*$/u;

type State = z.infer<typeof stateSchema>;

const row = (state: State, redactor: Redactor) => {
  const name = state.attributes["friendly_name"];
  return {
    entity_id: redactor.text(state.entity_id),
    state: redactor.text(state.state),
    friendly_name: typeof name === "string" ? redactor.text(name) : null,
    last_changed: redactor.text(state.last_changed),
  };
};

async function readState(session: Session, entity: string): Promise<State | null> {
  try {
    return await readEntityState(session, entity, stateFor(entity));
  } catch (error) {
    if (error instanceof AxiError && error.code === "NOT_FOUND") return null;
    throw error;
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
    .map((state) => row(state, redactor));
  const scope = domain === undefined ? "" : ` in domain ${domain}`;
  return {
    ...listing("states", rows, `no entities${scope}`),
    ...(rows.length > 0
      ? { help: [`Run \`ha-axi states get <entity_id>${selectorFlags(values)}\` for one entity's attributes`] }
      : domain === undefined ? {} : { help: [`Run \`ha-axi states list${selectorFlags(values)}\` without --domain to see every domain`] }),
  };
};

const statesGet: Handler = async (args, { host, files, redactor, userAgent }) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const entity = entityId(positionals[0] ?? "", "<entity_id>");
  const session = connect(selectProfile(selector(values), host, files), host, files, redactor, userAgent);
  const state = await readState(session, entity);
  if (state === null) {
    throw new AxiError("NOT_FOUND", `Entity ${entity} was not found`, [`Run \`ha-axi states list${selectorFlags(values)}\` to see the entity IDs Home Assistant knows`]);
  }
  return {
    ...row(state, redactor),
    attributes: redactPayload(state.attributes, redactor),
  };
};

const statesSet: Handler = async (args, { host, files, redactor, userAgent, stdin }) => {
  const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 2);
  const entity = entityId(positionals[0] ?? "", "<entity_id>");
  const value = positionals[1] ?? "";
  if (!STATE_VALUE.test(value)) throw new AxiError("INVALID_ARGUMENT", "<state> must be at most 255 characters");
  const attributes = await payload(values, stdin);
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, userAgent);
  const path = `/api/states/${entity}`;
  const before = async () => {
    const observed = await readState(session, entity);
    const current = observed === null ? null : { state: observed.state, attributes: observed.attributes };
    const clearsAttributes = current !== null && Object.keys(current.attributes).length > 0 && Object.keys(attributes ?? {}).length === 0;
    return {
      snapshot: current === null ? null : { entity_id: entity, ...current },
      changes: {
        before: current,
        after: { state: value, attributes: attributes ?? {} },
        ...(clearsAttributes ? { warning: "Home Assistant will clear the entity's existing attributes" } : {}),
      },
    };
  };
  const verify = async (): Promise<Readback> => {
    const observed = await readState(session, entity);
    if (observed === null) return { outcome: "executed_mismatch" };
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
