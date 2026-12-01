import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Context, type Handler, type Output, parse, SELECT, selector } from "../../core/output/command.ts";
import { connect, readJson, readRest, type Session, statusError } from "../../core/transport/rest.ts";
import { readWsJson } from "../../core/transport/ws.ts";

const LEVELS = ["debug", "info", "warning", "error", "critical"] as const;
const DURATION = /^([1-9]\d*)([smhd])$/;
const DAY_MS = 86_400_000;
const UNIT_MS: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS };
const MAX_WINDOW_MS = 365 * DAY_MS;
const ENTITY_ID = /^[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*\.[\p{Nd}a-z]+(?:_[\p{Nd}a-z]+)*$/u;
const MAX_TEMPLATE_BYTES = 16 * 1024 * 1024;

const systemLogSchema = z.array(z.object({
  message: z.tuple([z.string()], z.string()),
  level: z.string(),
  source: z.tuple([z.string(), z.number()]),
  timestamp: z.number(),
  count: z.number(),
}));
const repairsSchema = z.object({
  issues: z.array(z.object({
    domain: z.string(),
    issue_id: z.string(),
    severity: z.string(),
    is_fixable: z.boolean(),
    ignored: z.boolean(),
  })),
});
const configEntriesSchema = z.array(z.object({ entry_id: z.string(), domain: z.string(), title: z.string(), state: z.string() }));
const templateErrorSchema = z.object({ message: z.string() });
const historySchema = z.array(z.array(z.object({ state: z.string(), last_changed: z.string() })));
const logbookSchema = z.array(z.object({
  when: z.string(),
  name: z.string().nullish(),
  entity_id: z.string().nullish(),
  state: z.string().nullish(),
  message: z.string().nullish(),
}));

type Selector = { readonly config?: string | undefined; readonly profile?: string | undefined };

function open(values: Selector, { host, files, redactor, userAgent }: Context): Session {
  return connect(selectProfile(selector(values), host, files), host, files, redactor, userAgent);
}

const listing = (name: string, rows: readonly Output[], empty: string): Output =>
  rows.length > 0 ? { count: rows.length, [name]: rows } : { count: 0, [name]: `0 results: ${empty}` };

function entityId(value: string, flag: string): string {
  if (!ENTITY_ID.test(value)) throw new AxiError("INVALID_ARGUMENT", `${flag} must be an entity ID such as sun.sun`);
  return value;
}

function window(since: string | undefined): { readonly start: string; readonly end: string } {
  const match = DURATION.exec(since ?? "");
  const ms = match === null ? 0 : Number(match[1]) * (UNIT_MS[match[2] ?? ""] ?? 0);
  if (!Number.isSafeInteger(ms) || ms < 1_000 || ms > MAX_WINDOW_MS) {
    throw new AxiError("INVALID_ARGUMENT", "--since must be a duration from 1s to 365d, such as 30m, 1h or 7d");
  }
  const now = Date.now();
  return { start: new Date(now - ms).toISOString(), end: new Date(now).toISOString() };
}

const logsList: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, level: { type: "string" } }, 0);
  const level = values.level?.toLowerCase();
  const minimum = LEVELS.findIndex((name) => name === level);
  if (level !== undefined && minimum < 0) throw new AxiError("INVALID_ARGUMENT", `--level must be one of ${LEVELS.join(", ")}`);
  const entries = await readWsJson(open(values, context), { type: "system_log/list", payload: {} }, systemLogSchema, context.redactor);
  const rows = entries
    .filter((entry) => level === undefined || LEVELS.findIndex((name) => name === entry.level.toLowerCase()) >= minimum)
    .map((entry) => ({
      level: entry.level,
      source: `${context.redactor.text(entry.source[0])}:${String(entry.source[1])}`,
      occurrences: entry.count,
      lastOccurred: new Date(Math.round(entry.timestamp * 1_000)).toISOString(),
      message: context.redactor.text(entry.message.reduce((_, message) => message)),
    }));
  const scope = level === undefined ? "in the system log" : `at level ${level} or above`;
  return { ...listing("entries", rows, `no log entries ${scope}`), total: entries.length };
};

const repairsList: Handler = async (args, context) => {
  const { values } = parse(args, SELECT, 0);
  const { issues } = await readWsJson(open(values, context), { type: "repairs/list_issues", payload: {} }, repairsSchema, context.redactor);
  const rows = issues.map((issue) => ({
    domain: issue.domain,
    issueId: issue.issue_id,
    severity: issue.severity,
    fixable: issue.is_fixable,
    ignored: issue.ignored,
  }));
  return { ...listing("issues", rows, "no repair issues"), active: issues.filter((issue) => !issue.ignored).length };
};

const integrationsList: Handler = async (args, context) => {
  const { values } = parse(args, SELECT, 0);
  const entries = await readWsJson(open(values, context), { type: "config_entries/get", payload: {} }, configEntriesSchema, context.redactor);
  const rows = entries.map((entry) => ({ domain: entry.domain, title: context.redactor.text(entry.title), state: entry.state, entryId: entry.entry_id }));
  return { ...listing("integrations", rows, "no integration config entries"), loaded: entries.filter((entry) => entry.state === "loaded").length };
};

function templateErrorMessage(text: string): string {
  try {
    const parsed = templateErrorSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.message : text;
  } catch {
    return text;
  }
}

const templateRender: Handler = async (args, context) => {
  const { values, positionals } = parse(args, SELECT, 1);
  const [template = ""] = positionals;
  const body = Buffer.from(JSON.stringify({ template }));
  const response = await readRest(open(values, context), { method: "POST", path: "/api/template", body, maxBytes: MAX_TEMPLATE_BYTES })
    .catch((error: unknown) => {
      if (!(error instanceof AxiError) || error.code !== "AUTH_FAILED") throw error;
      throw new AxiError("AUTH_FAILED", "Home Assistant refused authentication for POST /api/template (HTTP 401)", [
        "Check that the profile's SecretRef points to a valid long-lived access token from a Home Assistant administrator account",
      ]);
    });
  if (response.status === 400) {
    const message = response.truncated
      ? "the response exceeded the size bound"
      : context.redactor.text(templateErrorMessage(response.text));
    throw new AxiError("INVALID_ARGUMENT", `Home Assistant could not render the template: ${message}`);
  }
  if (response.status < 200 || response.status > 299) throw statusError(response.status, response.text, "POST /api/template");
  if (response.truncated) throw new AxiError("INVALID_RESPONSE", "POST /api/template exceeded the response size bound");
  if (response.contentType.split(";")[0]?.trim().toLowerCase() !== "text/plain") {
    throw new AxiError("INVALID_RESPONSE", "POST /api/template did not return text/plain");
  }
  return { result: context.redactor.text(response.text) };
};

const historyGet: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, since: { type: "string" } }, 1);
  const entity = entityId(positionals[0] ?? "", "<entity_id>");
  const { start, end } = window(values.since);
  const query = [["filter_entity_id", entity], ["end_time", end], ["minimal_response", ""], ["no_attributes", ""]] as const;
  const series = await readJson(open(values, context), { method: "GET", path: `/api/history/period/${start}`, query }, historySchema);
  const rows = series.flat().map((row) => ({ time: row.last_changed, state: context.redactor.text(row.state) }));
  return {
    entity,
    since: start,
    ...listing("history", rows, `no state history for ${entity} since ${start}`),
    ...(rows.length === 0 ? { help: ["Widen the window with a longer --since, or check the entity ID"] } : {}),
  };
};

const logbookList: Handler = async (args, context) => {
  const { values } = parse(args, { ...SELECT, entity: { type: "string" }, since: { type: "string" } }, 0);
  const entity = values.entity === undefined ? undefined : entityId(values.entity, "--entity");
  const { start, end } = window(values.since);
  const query = [...(entity === undefined ? [] : [["entity", entity] as const]), ["end_time", end] as const];
  const entries = await readJson(open(values, context), { method: "GET", path: `/api/logbook/${start}`, query }, logbookSchema);
  const rows = entries.map((entry) => {
    const event = entry.state ?? entry.message;
    return {
      when: entry.when,
      name: entry.name == null ? null : context.redactor.text(entry.name),
      entityId: entry.entity_id ?? null,
      event: event == null ? null : context.redactor.text(event),
    };
  });
  const scope = entity === undefined ? "" : ` for ${entity}`;
  return {
    ...(entity === undefined ? {} : { entity }),
    since: start,
    ...listing("entries", rows, `no logbook entries${scope} since ${start}`),
    ...(rows.length === 0 ? { help: ["Widen the window with a longer --since"] } : {}),
  };
};

export const handlers: Readonly<Record<string, Handler>> = {
  "logs list": logsList,
  "repairs list": repairsList,
  "integrations list": integrationsList,
  "template render": templateRender,
  "history get": historyGet,
  "logbook list": logbookList,
};
