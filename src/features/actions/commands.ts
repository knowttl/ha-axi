import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { redactPayload } from "../../core/credentials/redact.ts";
import { type Context, type Handler, isDomain, isEntityId, type JsonObject, listing, parse, PAYLOAD, payload, SELECT, selector, selectorFlags, stateFor } from "../../core/output/command.ts";
import { connect, readEntityState, type Session } from "../../core/transport/rest.ts";
import { readWsJson, type WsResult } from "../../core/transport/ws.ts";
import { type Readback, runWrite, WRITE_OPTIONS, type WriteContext } from "../../core/writes/coordinator.ts";

const SLUG = /^[\p{Nd}a-z_]+$/u;
const SELECTOR_UNICODE_SPACE = /\p{White_Space}/u;
const HOSTED_DENIED_EVENTS = new Set([
  "*",
  "call_service",
  "component_loaded",
  "core_config_updated",
  "labs_updated",
  "logbook_entry",
  "logging_changed",
  "lovelace_updated",
  "panels_updated",
  "recorder_5min_statistics_generated",
  "recorder_hourly_statistics_generated",
  "service_registered",
  "service_removed",
  "shopping_list_updated",
  "state_changed",
  "state_reported",
  "themes_updated",
]);
const HOSTED_DENIED_ACTIONS = new Set(["homeassistant.restart", "homeassistant.stop"]);
const HOSTED_DENIED_DOMAINS = new Set(["hassio"]);
const READBACK_WAIT_MS = 2_000;
const READBACK_POLL_MS = 250;

const fieldSectionSchema = z.object({ fields: z.record(z.string(), z.unknown()) });
const servicesSchema = z.record(z.string(), z.record(z.string(), z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  target: z.unknown().optional(),
})));
const targetId = z.union([z.string(), z.array(z.string())]).nullable().optional();
const targetSelectors = { device_id: targetId, area_id: targetId, floor_id: targetId, label_id: targetId };
const excludedEntityId = z.string().refine(isEntityId);
const excludeSchema = z.strictObject({
  ...targetSelectors,
  entity_id: z.union([excludedEntityId, z.array(excludedEntityId)]).nullable().optional(),
});
const targetEntityId = z.string().refine((id) => isEntityId(id.toLowerCase()));

function isSelectorSpace(character: string): boolean {
  const code = character.charCodeAt(0);
  return (code >= 0x1c && code <= 0x1f) || SELECTOR_UNICODE_SPACE.test(character);
}

function trimSelector(id: string): string {
  let start = 0;
  let end = id.length;
  while (start < end && isSelectorSpace(id.charAt(start))) start++;
  while (end > start && isSelectorSpace(id.charAt(end - 1))) end--;
  return id.slice(start, end);
}

const scalarEntityIds = (value: string): string[] => value.split(",").map((id) => trimSelector(id).toLowerCase());
const targetSchema = z.strictObject({
  ...targetSelectors,
  entity_id: z.union([
    z.string().refine((ids) => /^(?:all|none)$/i.test(ids) || scalarEntityIds(ids).every(isEntityId)),
    z.array(targetEntityId),
  ]).optional(),
  exclude: excludeSchema.optional(),
});
const callPayloadSchema = z.strictObject({
  target: targetSchema.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
const responseSchema = z.object({ response: z.unknown() });
const eventReplySchema = z.object({ message: z.string() });

type EntityState = Pick<z.infer<ReturnType<typeof stateFor>>, "entity_id" | "state" | "attributes">;

function open(values: { readonly config?: string | undefined; readonly profile?: string | undefined }, context: Context): WriteContext {
  const { host, files, redactor, userAgent } = context;
  const selection = selectProfile(selector(values), host, files);
  return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
}

function entityIds(value: unknown): string[] {
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const ids = typeof value === "string" ? scalarEntityIds(value) : list.filter((item) => typeof item === "string").map((item) => item.toLowerCase());
  return [...new Set(ids.filter(isEntityId))].sort();
}

async function readState(session: Session, entity: string, timeoutMs?: number): Promise<EntityState> {
  const { entity_id, state, attributes } = await readEntityState(session, entity, stateFor(entity), timeoutMs);
  return { entity_id, state, attributes };
}

async function observe(session: Session, before: readonly EntityState[]) {
  const deadline = performance.now() + READBACK_WAIT_MS;
  let changed = false;
  const watch = async (base: EntityState) => {
    let latest: PromiseSettledResult<EntityState | null> | undefined;
    while (!changed) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      try {
        const value = await readState(session, base.entity_id, Math.ceil(remaining));
        if (performance.now() >= deadline) break;
        latest = { status: "fulfilled", value };
        if (!isDeepStrictEqual(value, base)) changed = true;
      } catch (reason) {
        if (reason instanceof AxiError && reason.code === "NOT_FOUND" && performance.now() < deadline) {
          latest = { status: "fulfilled", value: null };
          changed = true;
        } else if (latest === undefined || (latest.status === "rejected" && !(reason instanceof AxiError && reason.code === "UPSTREAM_TIMEOUT"))) {
          latest = { status: "rejected", reason };
        }
      }
      const wait = Math.min(READBACK_POLL_MS, deadline - performance.now());
      if (changed || wait <= 0) break;
      await delay(Math.ceil(wait));
    }
    return latest;
  };
  const after = await Promise.all(before.map(watch));
  return { changed, after };
}

const actionsList: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, domain: { type: "string" } }, 0);
  const domain = values.domain;
  if (domain !== undefined && !isDomain(domain)) throw new AxiError("INVALID_ARGUMENT", "--domain must be a domain such as light or input_boolean");
  const { session } = open(values, context);
  const { redactor } = context;
  const services = await readWsJson(session, { type: "get_services", payload: {} }, servicesSchema, redactor);
  const rows = Object.entries(services)
    .filter(([name]) => domain === undefined || name === domain)
    .flatMap(([name, actions]) => Object.entries(actions).map(([service, action]) => ({
      action: redactor.text(`${name}.${service}`),
      name: action.name === undefined ? null : redactor.text(action.name),
      description: action.description === undefined ? null : redactor.text(action.description),
      fields: Object.entries(action.fields ?? {}).flatMap(([field, metadata]) => {
        const section = fieldSectionSchema.safeParse(metadata);
        return section.success ? Object.keys(section.data.fields) : [field];
      }).map((field) => redactor.text(field)),
      target: redactPayload(action.target ?? null, redactor),
    })))
    .sort((a, b) => (a.action < b.action ? -1 : a.action > b.action ? 1 : 0));
  const scope = domain === undefined ? "" : ` in domain ${domain}`;
  return {
    ...listing("actions", rows, `no actions${scope}`),
    ...(rows.length > 0 ? { help: [`Run \`ha-axi actions call <domain.action> --payload-file <path>${selectorFlags(values)}\` to preview a call`] } : {}),
  };
};

function action(raw: string, hosted: boolean): { readonly domain: string; readonly service: string } {
  const name = raw.toLowerCase();
  const [domain = "", service = "", ...rest] = name.split(".");
  if (rest.length > 0 || !isDomain(domain) || !SLUG.test(service)) {
    throw new AxiError("INVALID_ARGUMENT", "<action> must be <domain>.<action>, such as light.turn_on");
  }
  if (hosted && (HOSTED_DENIED_DOMAINS.has(domain) || HOSTED_DENIED_ACTIONS.has(name))) {
    throw new AxiError("WRITE_DISABLED", `${name} is refused: ha-axi actions call never sends hassio actions, homeassistant.restart or homeassistant.stop; nothing was sent`, [
      "Restart or stop Home Assistant from its own interface",
    ]);
  }
  return { domain, service };
}

const actionsCall: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS, "return-response": { type: "boolean" } }, 1);
  const { domain, service } = action(positionals[0] ?? "", context.hosted);
  const parsed = callPayloadSchema.safeParse((await payload(values, context.stdin, "write", context.redactor)) ?? {});
  if (!parsed.success) {
    throw new AxiError("INVALID_ARGUMENT", "Use a JSON object with optional target and data objects. Target accepts entity_id, device_id, area_id, floor_id, label_id, and an exclude object with the same selectors.");
  }
  const { target, data } = parsed.data;
  const returnResponse = values["return-response"] === true;
  const write = open(values, context);
  const effective = { ...data, ...target };
  const exclusion = Object.hasOwn(effective, "exclude");
  const entities = exclusion ? [] : entityIds(effective["entity_id"]);
  let baseline: EntityState[] = [];
  const before = async () => {
    baseline = await Promise.all(entities.map((entity) => readState(write.session, entity)));
    return { snapshot: baseline, changes: { before: baseline.map(({ entity_id, state }) => ({ entity_id, state })) } };
  };
  const verify = async (result: WsResult): Promise<Readback> => {
    const reply = responseSchema.safeParse(result.success ? result.result : undefined);
    const response = returnResponse && reply.success && reply.data.response !== undefined ? { response: reply.data.response } : {};
    if (entities.length === 0) {
      const readback = exclusion ? "exclusions are not resolved locally" : "no entity target";
      return { outcome: "executed_unverified", details: { ...response, readback } };
    }
    const observed = await observe(write.session, baseline);
    const states = baseline.map(({ entity_id, state }, index) => {
      const read = observed.after[index];
      const current = read?.status === "fulfilled" ? read.value : undefined;
      return { entity_id, before: state, after: current?.state ?? null, ...(current === null ? { absent: true } : {}) };
    });
    const failure = observed.after.find((read) => read?.status === "rejected");
    const error: unknown = failure?.reason;
    const reason = error instanceof AxiError ? `${error.code}: ${error.message}` : "unexpected error";
    return {
      outcome: observed.changed ? "executed_verified" : "executed_unverified",
      details: { ...response, states, ...(failure === undefined ? {} : { readback: `failed (${reason})` }) },
    };
  };
  const payloadFields: JsonObject = {
    domain,
    service,
    ...(data === undefined ? {} : { service_data: data }),
    ...(target === undefined ? {} : { target }),
    ...(returnResponse ? { return_response: true } : {}),
  };
  return await runWrite(
    {
      grantId: "actions.call",
      target: entities.length === 0 ? `${domain}.${service}` : `${domain}.${service} on ${entities.join(", ")}`,
      ws: { type: "call_service", payload: payloadFields },
      ...(entities.length === 0 ? {} : { before }),
      verify,
    },
    values,
    write,
  );
};

const eventsFire: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...PAYLOAD, ...WRITE_OPTIONS }, 1);
  const eventType = positionals[0] ?? "";
  if (eventType === "" || Array.from(eventType).length > 64 || eventType === "." || eventType === "..") {
    throw new AxiError("INVALID_ARGUMENT", "<event_type> must be 1 to 64 characters and cannot be . or ..");
  }
  if (context.hosted && (eventType.startsWith("homeassistant_") || eventType.endsWith("_registry_updated") || HOSTED_DENIED_EVENTS.has(eventType))) {
    throw new AxiError("WRITE_DISABLED", `${eventType} is reserved by Home Assistant; nothing was sent`);
  }
  const data = (await payload(values, context.stdin, "write", context.redactor)) ?? {};
  const write = open(values, context);
  const verify = (response: { readonly text: string }): Promise<Readback> => {
    let json: unknown;
    try {
      json = JSON.parse(response.text);
    } catch {
      json = undefined;
    }
    const reply = eventReplySchema.safeParse(json);
    return Promise.resolve({
      outcome: "executed_unverified",
      ...(reply.success ? { details: { message: reply.data.message } } : {}),
    });
  };
  return await runWrite(
    { grantId: "events.fire", target: eventType, rest: { method: "POST", path: `/api/events/${encodeURIComponent(eventType)}`, body: Buffer.from(JSON.stringify(data)) }, verify },
    values,
    write,
  );
};

export const handlers: Readonly<Record<string, Handler>> = {
  "actions list": actionsList,
  "actions call": actionsCall,
  "events fire": eventsFire,
};
