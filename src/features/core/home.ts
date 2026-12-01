import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { type Handler, parse, SELECT, selector, selectorFlags, stateSchema } from "../../core/output/command.ts";
import { connect, readJson } from "../../core/transport/rest.ts";
import { readWsJson } from "../../core/transport/ws.ts";

const WARNING_LEVELS = new Set(["WARNING", "ERROR", "CRITICAL"]);
const RECENT_WARNINGS = 3;

const configSchema = z.object({ version: z.string(), state: z.string(), location_name: z.string() });
const statesSchema = z.array(stateSchema.pick({ entity_id: true }));
const repairsSchema = z.object({ issues: z.array(z.object({ ignored: z.boolean() })) });
const systemLogSchema = z.array(z.object({
  message: z.tuple([z.string()], z.string()),
  level: z.string(),
  source: z.tuple([z.string(), z.number()]),
  timestamp: z.number(),
}));

export const home: Handler = async (args, { host, files, redactor, userAgent }) => {
  const { values } = parse(args, SELECT, 0);
  const flags = selectorFlags(values);
  const session = connect(selectProfile(selector(values), host, files), host, files, redactor, userAgent);
  const [config, states, repairs, log] = await Promise.all([
    readJson(session, { method: "GET", path: "/api/config" }, configSchema),
    readJson(session, { method: "GET", path: "/api/states" }, statesSchema),
    readWsJson(session, { type: "repairs/list_issues", payload: {} }, repairsSchema, redactor),
    readWsJson(session, { type: "system_log/list", payload: {} }, systemLogSchema, redactor),
  ]);
  const counts = new Map<string, number>();
  for (const { entity_id } of states) {
    const domain = entity_id.split(".", 1)[0] ?? "";
    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }
  const domains = [...counts].map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || (a.domain < b.domain ? -1 : 1));
  const activeRepairs = repairs.issues.filter((issue) => !issue.ignored).length;
  const warnings = log.filter((entry) => WARNING_LEVELS.has(entry.level.toUpperCase())).sort((a, b) => b.timestamp - a.timestamp);
  const recent = warnings.slice(0, RECENT_WARNINGS).map((entry) => ({
    level: redactor.text(entry.level),
    source: `${redactor.text(entry.source[0])}:${String(entry.source[1])}`,
    lastOccurred: new Date(Math.round(entry.timestamp * 1_000)).toISOString(),
    messageSample: redactor.text(entry.message.reduce((_, message) => message)),
  }));
  return {
    homeAssistant: { version: redactor.text(config.version), state: redactor.text(config.state), location: redactor.text(config.location_name) },
    entities: states.length,
    domains: domains.length > 0 ? domains : "0 results: no entities",
    activeRepairs,
    warnings: warnings.length,
    recentWarnings: recent.length > 0 ? recent : "0 results: no warnings or errors in the system log",
    help: [
      `Run \`ha-axi states list --domain <domain>${flags}\` to list a domain's entities`,
      ...(activeRepairs > 0 ? [`Run \`ha-axi repairs list${flags}\` to see the active repair issues`] : []),
      ...(warnings.length > 0 ? [`Run \`ha-axi logs list --level warning${flags}\` for every warning and error`] : []),
      "Run `ha-axi --help` to list every command",
    ],
  };
};
