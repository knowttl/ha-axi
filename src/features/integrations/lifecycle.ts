import { z } from "zod";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Context, type Handler, parse, SELECT, selector } from "../../core/output/command.ts";
import { connect, type RestResponse, validate } from "../../core/transport/rest.ts";
import { readWs, readWsJson, wsFailure, type WsResult } from "../../core/transport/ws.ts";
import { runWrite, WRITE_OPTIONS, type Readback, type WriteContext } from "../../core/writes/coordinator.ts";
import { resourceId } from "./flows.ts";

const entrySchema = z.object({ config_entry: z.object({ entry_id: z.string(), state: z.string(), disabled_by: z.string().nullable() }).loose() });
const restartSchema = z.object({ require_restart: z.boolean() });
const subentriesSchema = z.array(z.object({ subentry_id: z.string() }).loose());
type Values = { readonly config?: string | undefined; readonly profile?: string | undefined };

function open(values: Values, context: Context): WriteContext {
  const { host, files, redactor, userAgent } = context;
  const selection = selectProfile(selector(values), host, files);
  return { host, files, redactor, selection, session: connect(selection, host, files, redactor, userAgent) };
}

function restart(response: RestResponse): boolean {
  if (response.truncated) throw new AxiError("INVALID_RESPONSE", "Response exceeded the size bound");
  let data: unknown;
  try { data = JSON.parse(response.text); } catch { throw new AxiError("INVALID_RESPONSE", "Response did not contain JSON"); }
  return validate(data, restartSchema, "Lifecycle response").require_restart;
}

export const reload: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
  const entryId = resourceId(positionals[0] ?? "", "entry ID");
  const ctx = open(values, context);
  return await runWrite({
    grantId: "integrations.manage", target: `integration ${entryId}`, preview: { entryId, action: "reload" },
    rest: { method: "POST", path: `/api/config/config_entries/entry/${entryId}/reload` },
    onError: (response: RestResponse) => response.status === 403 && response.text.includes("Entry cannot be reloaded")
      ? new AxiError("NOT_EDITABLE", "Entry cannot be reloaded", ["Restart Home Assistant if the integration requires it"]) : undefined,
    verify: async (response: RestResponse): Promise<Readback> => {
      const requireRestart = restart(response);
      const { config_entry: entry } = await readWsJson(ctx.session, { type: "config_entries/get_single", payload: { entry_id: entryId } }, entrySchema, context.redactor);
      return { outcome: "executed_verified", details: { entryId, state: entry.state, requireRestart }, help: [`Run \`ha-axi integrations reload ${entryId}\` to reload again`] };
    },
  }, values, ctx);
};

function setDisabled(disabled: boolean): Handler {
  return async (args, context) => {
    const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
    const entryId = resourceId(positionals[0] ?? "", "entry ID");
    const ctx = open(values, context);
    const disabledBy = disabled ? "user" : null;
    return await runWrite({
      grantId: "integrations.manage", target: `integration ${entryId}`, preview: { entryId, disabledBy },
      prepare: async (): Promise<Readback | undefined> => {
        const { config_entry: entry } = await readWsJson(ctx.session, { type: "config_entries/get_single", payload: { entry_id: entryId } }, entrySchema, context.redactor);
        if (entry.disabled_by === disabledBy) return { outcome: "executed_verified", details: { entryId, disabledBy, requireRestart: false, unchanged: true }, help: [`Run \`ha-axi integrations ${disabled ? "enable" : "disable"} ${entryId}\` to change the state`] };
        return undefined;
      },
      ws: { type: "config_entries/disable", payload: { entry_id: entryId, disabled_by: disabledBy } },
      verify: async (result: WsResult): Promise<Readback> => {
        if (!result.success) throw new AxiError("UPSTREAM_ERROR", "Disable command failed");
        const { require_restart: requireRestart } = validate(result.result, restartSchema, "Disable response");
        const { config_entry: entry } = await readWsJson(ctx.session, { type: "config_entries/get_single", payload: { entry_id: entryId } }, entrySchema, context.redactor);
        return { outcome: entry.disabled_by === disabledBy ? "executed_verified" : requireRestart ? "executed_unverified" : "executed_mismatch", details: { entryId, disabledBy: entry.disabled_by, requireRestart }, help: [`Run \`ha-axi integrations ${disabled ? "enable" : "disable"} ${entryId}\` to undo`] };
      },
    }, values, ctx);
  };
}
export const disable = setDisabled(true);
export const enable = setDisabled(false);

export const remove: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 1);
  const entryId = resourceId(positionals[0] ?? "", "entry ID");
  const ctx = open(values, context);
  return await runWrite({
    grantId: "integrations.delete", target: `integration ${entryId}`, preview: { entryId, action: "remove" },
    rest: { method: "DELETE", path: `/api/config/config_entries/entry/${entryId}` },
    verify: async (response: RestResponse): Promise<Readback> => {
      const requireRestart = restart(response);
      const result = await readWs(ctx.session, { type: "config_entries/get_single", payload: { entry_id: entryId } });
      if (!result.success && result.error.code !== "not_found") throw wsFailure("WebSocket command config_entries/get_single", result.error, context.redactor);
      return { outcome: result.success ? "executed_mismatch" : "executed_verified", details: { removed: true, entryId, requireRestart }, help: ["Run `ha-axi integrations flows start <domain>` to recreate the integration"] };
    },
  }, values, ctx);
};

export const deleteSubentry: Handler = async (args, context) => {
  const { values, positionals } = parse(args, { ...SELECT, ...WRITE_OPTIONS }, 2);
  const entryId = resourceId(positionals[0] ?? "", "entry ID");
  const subentryId = resourceId(positionals[1] ?? "", "subentry ID");
  const ctx = open(values, context);
  return await runWrite({
    grantId: "integrations.delete", target: `subentry ${entryId}/${subentryId}`, preview: { entryId, subentryId, action: "delete" },
    ws: { type: "config_entries/subentries/delete", payload: { entry_id: entryId, subentry_id: subentryId } },
    verify: async (): Promise<Readback> => {
      const entries = await readWsJson(ctx.session, { type: "config_entries/subentries/list", payload: { entry_id: entryId } }, subentriesSchema, context.redactor);
      return { outcome: entries.some((entry) => entry.subentry_id === subentryId) ? "executed_mismatch" : "executed_verified", details: { deleted: true, entryId, subentryId }, help: [`Run \`ha-axi integrations subentries start ${entryId} <type>\` to recreate the subentry`] };
    },
  }, values, ctx);
};
