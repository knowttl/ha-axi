import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decode } from "@toon-format/toon";
import { expect, it } from "vitest";
import { z } from "zod";
import { isolatedEnv, writeLog, writeProfile } from "./support/run.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();
const previewSchema = z.object({ outcome: z.literal("preview"), confirm: z.string(), expiresAt: z.string() });

async function executeFlow(args: readonly string[], env: NodeJS.ProcessEnv, input?: string) {
  const preview = await runCli(args, env, input);
  expect(preview.code, preview.stdout).toBe(0);
  const token = previewSchema.parse(decode(preview.stdout)).confirm;
  return await runCli([...args, "--execute", "--confirm", token], env, input);
}

it("walks multi-step config flows covering form, menu, external, external_done, progress, progress_done and create_entry", async () => {
  const home = mkdtempSync(join(tmpdir(), "int-flows-"));
  const stateToken = "eyJhbGciOiJIUzI1NiJ9.eyJmbG93X2lkIjoiZmxvd19hbGwifQ.canaryStateSig98765";
  const externalUrl = `https://oauth.example.test/authorize?client_id=demo&state=${stateToken}`;
  const pinDefault = "987654321secretdefault";
  const entry = {
    entry_id: "entry_created_1",
    domain: "example",
    title: "Example Device",
    state: "loaded",
    supports_options: true,
    supports_reconfigure: true,
    supported_subentry_types: {},
    disabled_by: null,
    reason: null,
    num_subentries: 0,
  };
  let resumeStep = 0;
  let stepCount = 0;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      "POST /api/config/config_entries/flow": {
        json: {
          type: "menu",
          flow_id: "flow_all",
          handler: "example",
          step_id: "user",
          menu_options: { manual: "Manual Setup", cloud: "Cloud OAuth" },
          data_schema: [{ name: "next_step_id", type: "select" }],
        },
      },
      "POST /api/config/config_entries/flow/flow_all": {
        handle: (req) => {
          stepCount += 1;
          const body: unknown = JSON.parse(req.body.toString("utf8"));
          if (stepCount === 1) {
            expect(body).toEqual({ next_step_id: "cloud" });
            return {
              json: {
                type: "form",
                flow_id: "flow_all",
                handler: "example",
                step_id: "credentials",
                data_schema: [
                  { name: "host", type: "string", required: true, visible: { field: "mode", value: "local" } },
                  { name: "pin", type: "string", required: true, selector: { text: { type: "password" } }, default: pinDefault },
                  {
                    name: "auth",
                    type: "expandable",
                    schema: [
                      { name: "api_key", type: "string", required: true, default: "raw-secret-key" },
                      { name: "port", type: "integer", valueMin: 1, valueMax: 65535, default: 8443 },
                    ],
                  },
                ],
                last_step: false,
              },
            };
          }
          if (stepCount === 2) {
            return {
              status: 200,
              json: {
                type: "form",
                flow_id: "flow_all",
                handler: "example",
                step_id: "confirm",
                data_schema: null,
                errors: { base: "retry_once" },
              },
            };
          }
          expect(body).toEqual({});
          return {
            json: {
              type: "external",
              flow_id: "flow_all",
              handler: "example",
              step_id: "auth",
              url: externalUrl,
            },
          };
        },
      },
      "GET /api/config/config_entries/flow/flow_all": {
        handle: () => {
          resumeStep += 1;
          if (resumeStep === 1) {
            return { json: { type: "external_done", flow_id: "flow_all", handler: "example", step_id: "auth" } };
          }
          if (resumeStep === 2) {
            return { json: { type: "progress", flow_id: "flow_all", handler: "example", step_id: "wait", progress_action: "fetching_devices" } };
          }
          if (resumeStep === 3) {
            return { json: { type: "progress_done", flow_id: "flow_all", handler: "example", step_id: "wait" } };
          }
          return {
            json: {
              type: "create_entry",
              flow_id: "flow_all",
              handler: "example",
              title: "Example Device",
              result: entry,
              next_flow: ["options_flow", "opt_chain_1"],
            },
          };
        },
      },
    },
    ws: {
      "config_entries/get_single": {
        frames: (id) => [{ id, type: "result", success: true, result: { config_entry: entry } }],
      },
    },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
    const env = isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });

    const started = await executeFlow(["integrations", "flows", "start", "example"], env);
    expect(started.code, started.stdout).toBe(0);
    expect(decode(started.stdout)).toMatchObject({
      outcome: "executed_verified",
      details: {
        type: "menu",
        flowId: "flow_all",
        stepId: "user",
        options: [
          { stepId: "manual", label: "Manual Setup" },
          { stepId: "cloud", label: "Cloud OAuth" },
        ],
      },
    });
    expect(started.stdout).not.toContain("next_step_id");

    const menuStep = await executeFlow(["integrations", "flows", "step", "flow_all", "--menu-option", "cloud"], env);
    expect(menuStep.code, menuStep.stdout).toBe(0);
    expect(menuStep.stdout).not.toContain(pinDefault);
    expect(menuStep.stdout).not.toContain("raw-secret-key");
    expect(decode(menuStep.stdout)).toMatchObject({
      outcome: "executed_verified",
      details: {
        type: "form",
        flowId: "flow_all",
        stepId: "credentials",
        nested: true,
        lastStep: false,
        fields: [
          { name: "host", type: "string", required: true, secret: false, default: null, visible: "conditional" },
          { name: "pin", type: "string", required: true, secret: true, default: "[SECRET default]", visible: "always" },
          { name: "auth.api_key", type: "string", required: true, secret: true, default: "[SECRET default]", visible: "always" },
          { name: "auth.port", type: "integer", required: false, secret: false, default: 8443, visible: "always" },
        ],
        constraints: { "auth.port": { min: 1, max: 65535 } },
      },
    });

    const inlineErr = await executeFlow(["integrations", "flows", "step", "flow_all", "--stdin"], env, '{"host":"10.0.0.1"}');
    expect(inlineErr.code, inlineErr.stdout).toBe(0);
    expect(decode(inlineErr.stdout)).toMatchObject({
      outcome: "executed_verified",
      details: { type: "form", confirmationOnly: true, fields: [], errors: { base: "retry_once" } },
    });

    const externalStep = await executeFlow(["integrations", "flows", "step", "flow_all"], env);
    expect(externalStep.code, externalStep.stdout).toBe(0);
    expect(externalStep.stdout).not.toContain(stateToken);
    expect(externalStep.stdout).not.toContain("oauth.example.test");
    expect(externalStep.stderr).not.toContain(stateToken);
    const parsedExternal = z.object({
      details: z.object({ type: z.literal("external"), flowId: z.string(), stepId: z.string(), handoffFile: z.string() }),
      help: z.array(z.string()),
    }).parse(decode(externalStep.stdout));
    const handoffFile = parsedExternal.details.handoffFile;
    expect(existsSync(handoffFile)).toBe(true);
    expect(statSync(handoffFile).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(handoffFile)).mode & 0o777).toBe(0o700);
    expect(readFileSync(handoffFile, "utf8").trim()).toBe(externalUrl);
    expect(parsedExternal.help.some((line) => line.includes("integrations flows resume flow_all"))).toBe(true);

    const logAfterExternal = readFileSync(writeLog(home), "utf8");
    expect(logAfterExternal).not.toContain(stateToken);
    expect(logAfterExternal).not.toContain("oauth.example.test");

    const previewResume = await runCli(["integrations", "flows", "resume", "flow_all"], env);
    expect(previewResume.code, previewResume.stdout).toBe(0);
    expect(ha.requests.filter((r) => r.method === "GET" && r.url === "/api/config/config_entries/flow/flow_all")).toHaveLength(0);

    const extDone = await executeFlow(["integrations", "flows", "resume", "flow_all"], env);
    expect(extDone.code, extDone.stdout).toBe(0);
    expect(decode(extDone.stdout)).toMatchObject({ details: { type: "external_done", flowId: "flow_all" } });
    expect(existsSync(handoffFile)).toBe(false);

    const progress = await executeFlow(["integrations", "flows", "resume", "flow_all"], env);
    expect(progress.code, progress.stdout).toBe(0);
    expect(decode(progress.stdout)).toMatchObject({ details: { type: "progress", progressAction: "fetching_devices" } });

    const progressDone = await executeFlow(["integrations", "flows", "resume", "flow_all"], env);
    expect(progressDone.code, progressDone.stdout).toBe(0);
    expect(decode(progressDone.stdout)).toMatchObject({ details: { type: "progress_done", flowId: "flow_all" } });

    const created = await executeFlow(["integrations", "flows", "resume", "flow_all"], env);
    expect(created.code, created.stdout).toBe(0);
    expect(decode(created.stdout)).toMatchObject({
      outcome: "executed_verified",
      details: {
        type: "create_entry",
        flowId: "flow_all",
        title: "Example Device",
        entry: { entry_id: "entry_created_1" },
        nextFlow: { kind: "options", flowId: "opt_chain_1" },
      },
    });
    expect(created.stdout).toContain("integrations remove entry_created_1");
    expect(created.stdout).toContain("integrations flows resume opt_chain_1 --kind options");
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

it("handles options, subentries, abort, reconfigure, ignore, 400 errors and canonical JSON bodies", async () => {
  const home = mkdtempSync(join(tmpdir(), "int-flows-kinds-"));
  let subentriesState = [{ subentry_id: "sub_old", subentry_type: "sensor", title: "Old", unique_id: null }];
  let subStepCount = 0;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      "POST /api/config/config_entries/options/flow": {
        json: { type: "form", flow_id: "opt_1", handler: "entry_1", step_id: "init", data_schema: [{ name: "interval", type: "integer" }] },
      },
      "POST /api/config/config_entries/options/flow/opt_1": {
        json: { type: "create_entry", flow_id: "opt_1", handler: "entry_1", title: "" },
      },
      "POST /api/config/config_entries/subentries/flow": {
        json: { type: "form", flow_id: "sub_flow_1", handler: ["entry_1", "sensor"], step_id: "user", data_schema: [{ name: "name", type: "string" }] },
      },
      "POST /api/config/config_entries/subentries/flow/sub_flow_1": {
        handle: () => {
          subStepCount += 1;
          if (subStepCount === 1) {
            subentriesState = [
              ...subentriesState,
              { subentry_id: "sub_new_1", subentry_type: "sensor", title: "New", unique_id: null },
            ];
          }
          return { json: { type: "create_entry", flow_id: "sub_flow_1", handler: ["entry_1", "sensor"], title: "New" } };
        },
      },
      "POST /api/config/config_entries/flow": {
        handle: (req) => {
          const parsed = z.object({ handler: z.string(), entry_id: z.string().optional() }).parse(JSON.parse(req.body.toString("utf8")));
          if (parsed.handler === "dep_broken") return { status: 400, text: "Failed dependencies: mqtt" };
          if (parsed.entry_id !== undefined) {
            return { json: { type: "abort", flow_id: "reconf_1", handler: parsed.handler, reason: "reconfigure_successful" } };
          }
          return { json: { type: "external", flow_id: "abort_me", handler: parsed.handler, step_id: "auth", url: "https://oauth.example.test/?state=opaqueStateCanary99" } };
        },
      },
      "POST /api/config/config_entries/flow/err_flow": {
        status: 400,
        json: { errors: { host: "cannot_connect", base: ["invalid_auth"] } },
      },
      "DELETE /api/config/config_entries/flow/abort_me": {
        json: { message: "Flow aborted" },
      },
    },
    ws: {
      "config_entries/get_single": {
        frames: (id) => [{ id, type: "result", success: true, result: { config_entry: { entry_id: "entry_1", domain: "example", title: "Ex", state: "loaded" } } }],
      },
      "config_entries/subentries/list": {
        frames: (id) => [{ id, type: "result", success: true, result: subentriesState }],
      },
      "config_entries/ignore_flow": {
        frames: (id, message) => {
          const parsed = z.object({ flow_id: z.string() }).parse(message);
          if (parsed.flow_id === "no_uid") {
            return [{ id, type: "result", success: false, error: { code: "no_unique_id", message: "No unique id" } }];
          }
          return [{ id, type: "result", success: true, result: null }];
        },
      },
    },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
    const env = isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile });

    const optStart = await executeFlow(["integrations", "options", "start", "entry_1"], env);
    expect(optStart.code, optStart.stdout).toBe(0);
    expect(optStart.stdout).toContain("--kind options");

    const fileA = join(home, "a.json");
    const fileB = join(home, "b.json");
    writeFileSync(fileA, '{\n  "b": 2,\n  "a": 1\n}\n');
    writeFileSync(fileB, '{"a":1,"b":2}');
    const previewA = await runCli(["integrations", "flows", "step", "opt_1", "--kind", "options", "--payload-file", fileA], env);
    expect(previewA.code, previewA.stdout).toBe(0);
    const tokenA = previewSchema.parse(decode(previewA.stdout)).confirm;
    const optDone = await runCli(["integrations", "flows", "step", "opt_1", "--kind", "options", "--payload-file", fileB, "--execute", "--confirm", tokenA], env);
    expect(optDone.code, optDone.stdout).toBe(0);
    expect(decode(optDone.stdout)).toMatchObject({ outcome: "executed_unverified", details: { type: "create_entry", flowId: "opt_1" } });
    expect(optDone.stdout).toContain("integrations options start entry_1");

    const subStart = await executeFlow(["integrations", "subentries", "start", "entry_1", "sensor"], env);
    expect(subStart.code, subStart.stdout).toBe(0);
    expect(subStart.stdout).toContain("--kind subentries --entry-id entry_1");

    const subDone = await executeFlow(["integrations", "flows", "step", "sub_flow_1", "--kind", "subentries", "--entry-id", "entry_1", "--stdin"], env, '{"name":"New"}');
    expect(subDone.code, subDone.stdout).toBe(0);
    expect(decode(subDone.stdout)).toMatchObject({ outcome: "executed_verified", details: { type: "create_entry", subentryId: "sub_new_1" } });
    expect(subDone.stdout).toContain("integrations subentries delete entry_1 sub_new_1");

    const subUnverified = await executeFlow(["integrations", "flows", "step", "sub_flow_1", "--kind", "subentries", "--stdin"], env, '{"name":"New"}');
    expect(subUnverified.code, subUnverified.stdout).toBe(0);
    expect(decode(subUnverified.stdout)).toMatchObject({ outcome: "executed_unverified" });
    expect(subUnverified.stdout).toContain("integrations subentries list entry_1");

    const reconf = await executeFlow(["integrations", "flows", "start", "example", "--reconfigure", "entry_1"], env);
    expect(reconf.code, reconf.stdout).toBe(0);
    expect(decode(reconf.stdout)).toMatchObject({ details: { type: "abort", reason: "reconfigure_successful", completed: true } });
    expect(reconf.stdout).toContain("integrations get entry_1");

    const depErr = await executeFlow(["integrations", "flows", "start", "dep_broken"], env);
    expect(depErr.code).toBe(6);
    expect(depErr.stdout).toContain("UPSTREAM_ERROR");
    expect(depErr.stdout).toContain("Failed dependencies: mqtt");

    const valErr = await executeFlow(["integrations", "flows", "step", "err_flow", "--stdin"], env, '{"host":"bad"}');
    expect(valErr.code).toBe(2);
    expect(valErr.stdout).toContain("INVALID_ARGUMENT");
    expect(valErr.stdout).toContain("cannot_connect");
    expect(valErr.stdout).toContain("invalid_auth");

    const extForAbort = await executeFlow(["integrations", "flows", "start", "example"], env);
    const abortHandoff = z.object({ details: z.object({ handoffFile: z.string() }) }).parse(decode(extForAbort.stdout)).details.handoffFile;
    expect(existsSync(abortHandoff)).toBe(true);
    const aborted = await executeFlow(["integrations", "flows", "abort", "abort_me"], env);
    expect(aborted.code, aborted.stdout).toBe(0);
    expect(decode(aborted.stdout)).toMatchObject({ outcome: "executed_verified", details: { aborted: true, flowId: "abort_me", kind: "config" } });
    expect(existsSync(abortHandoff)).toBe(false);

    const wrongKind = await executeFlow(["integrations", "flows", "resume", "missing_flow", "--kind", "options"], env);
    expect(wrongKind.code).toBe(5);
    expect(wrongKind.stdout).toContain("NOT_FOUND");
    expect(wrongKind.stdout).toContain("--kind");

    const ignored = await executeFlow(["integrations", "flows", "ignore", "disc_1", "--title", "My Device"], env);
    expect(ignored.code, ignored.stdout).toBe(0);
    expect(decode(ignored.stdout)).toMatchObject({ outcome: "executed_verified", details: { ignored: true, flowId: "disc_1", title: "My Device" } });

    const noUid = await executeFlow(["integrations", "flows", "ignore", "no_uid", "--title", "My Device"], env);
    expect(noUid.code).toBe(5);
    expect(noUid.stdout).toContain("NOT_EDITABLE");

    const badCombo = await runCli(["integrations", "flows", "step", "opt_1", "--menu-option", "a", "--stdin"], env, "{}");
    expect(badCombo.code).toBe(2);
    expect(badCombo.stdout).toContain("INVALID_ARGUMENT");
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
