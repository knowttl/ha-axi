import { AxiError } from "../../core/credentials/errors.ts";
import { type Handler, parse } from "../../core/output/command.ts";
import { type Entry, Journal } from "../../core/writes/journal.ts";

const state = (entry: Entry): string => entry.outcome?.outcome ?? "pending";

function reconcile(entry: Entry): string[] {
  const value = state(entry);
  if (value === "pending") {
    return [`No outcome is journaled; if no ha-axi process is still sending this write, check ${entry.intent.target} in Home Assistant before sending it again`];
  }
  return value === "unknown_outcome" ? [`Check ${entry.intent.target} in Home Assistant before sending this write again`] : [];
}

const writesStatus: Handler = (args, { host, files, redactor }) => {
  const { positionals } = parse(args, {}, 1);
  const [entryId = ""] = positionals;
  const journal = new Journal(host, files, redactor);
  const entry = journal.entries().find((candidate) => candidate.intent.entryId === entryId);
  if (entry === undefined) {
    throw new AxiError("NOT_FOUND", `No write ${entryId} in ${journal.path}`, ["Run `ha-axi writes pending` to list writes without a known outcome"]);
  }
  const { intent, outcome } = entry;
  const help = reconcile(entry);
  return {
    entryId: intent.entryId,
    state: state(entry),
    ...(intent.grantId === undefined ? {} : { grantId: intent.grantId }),
    target: intent.target,
    origin: intent.origin,
    ...(intent.requestId === undefined ? {} : { requestId: intent.requestId }),
    intentAt: intent.timestamp,
    ...(outcome === undefined ? {} : { outcomeAt: outcome.timestamp }),
    ...(outcome?.code === undefined ? {} : { error: { code: outcome.code, message: outcome.message ?? "" } }),
    ...(help.length > 0 ? { help } : {}),
  };
};

const writesPending: Handler = (args, { host, files, redactor }) => {
  parse(args, {}, 0);
  const journal = new Journal(host, files, redactor);
  const pending = journal.entries()
    .filter((entry) => ["pending", "unknown_outcome"].includes(state(entry)))
    .map((entry) => ({ entryId: entry.intent.entryId, state: state(entry), ...(entry.intent.grantId === undefined ? {} : { grantId: entry.intent.grantId }), target: entry.intent.target, intentAt: entry.intent.timestamp }));
  return {
    writeLog: journal.path,
    count: pending.length,
    pending,
    ...(pending.length > 0 ? { help: ["Run `ha-axi writes status <entryId>` for one write and how to reconcile it"] } : {}),
  };
};

export const handlers: Readonly<Record<string, Handler>> = {
  "writes status": writesStatus,
  "writes pending": writesPending,
};
