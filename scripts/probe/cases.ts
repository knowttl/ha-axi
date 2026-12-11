import { existsSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { z } from "zod";

export type CliRunResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type ProbeCaseResult = {
  readonly name: string;
  readonly status: "pass";
  readonly steps: readonly string[];
};

export type ProbeRunner = {
  readonly origin: string;
  readonly payloadsDir: string;
  readonly secretFilePath: string;
  readonly secretEnvName: string;
  readonly secretEnvValue: string;
  readonly runCli: (args: readonly string[], extraEnv?: Readonly<Record<string, string>>) => Promise<CliRunResult>;
  readonly assertOrigin: (urlText: string) => URL;
};

const recordSchema = z.record(z.string(), z.unknown());

function decodeObject(stdout: string, label: string): Record<string, unknown> {
  const parsed: unknown = decode(stdout);
  const checked = recordSchema.safeParse(parsed);
  if (!checked.success) throw new Error(`${label} did not decode to an object: ${stdout}`);
  return checked.data;
}

function readString(obj: Readonly<Record<string, unknown>>, key: string, label: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} missing string field ${key}`);
  }
  return value;
}

function readRecord(obj: Readonly<Record<string, unknown>>, key: string, label: string): Record<string, unknown> {
  const checked = recordSchema.safeParse(obj[key]);
  if (!checked.success) throw new Error(`${label} missing object field ${key}`);
  return checked.data;
}

function writePayload(dir: string, name: string, body: Readonly<Record<string, unknown>>): string {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  return path;
}

async function runRead(runner: ProbeRunner, args: readonly string[], label: string): Promise<Record<string, unknown>> {
  const res = await runner.runCli(args);
  if (res.code !== 0) {
    throw new Error(`${label} failed (exit ${String(res.code)}): ${res.stderr || res.stdout}`);
  }
  return decodeObject(res.stdout, label);
}

async function runWrite(
  runner: ProbeRunner,
  args: readonly string[],
  label: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<{ readonly preview: Record<string, unknown>; readonly result: Record<string, unknown> }> {
  const previewRes = await runner.runCli(args, extraEnv);
  if (previewRes.code !== 0) {
    throw new Error(`${label} preview failed (exit ${String(previewRes.code)}): ${previewRes.stderr || previewRes.stdout}`);
  }
  const preview = decodeObject(previewRes.stdout, `${label} preview`);
  const confirm = readString(preview, "confirm", `${label} preview`);
  const execRes = await runner.runCli([...args, "--execute", "--confirm", confirm], extraEnv);
  if (execRes.code !== 0) {
    throw new Error(`${label} execute failed (exit ${String(execRes.code)}): ${execRes.stderr || execRes.stdout}`);
  }
  return { preview, result: decodeObject(execRes.stdout, `${label} execute`) };
}

async function runWriteExpectError(
  runner: ProbeRunner,
  args: readonly string[],
  expectedCode: number,
  expectedError: string,
  label: string,
): Promise<void> {
  const previewRes = await runner.runCli(args);
  if (previewRes.code !== 0) {
    throw new Error(`${label} preview failed (exit ${String(previewRes.code)}): ${previewRes.stderr || previewRes.stdout}`);
  }
  const preview = decodeObject(previewRes.stdout, `${label} preview`);
  const confirm = readString(preview, "confirm", `${label} preview`);
  const execRes = await runner.runCli([...args, "--execute", "--confirm", confirm]);
  const combined = `${execRes.stdout}\n${execRes.stderr}`;
  if (execRes.code !== expectedCode || !combined.includes(expectedError)) {
    throw new Error(
      `${label} expected exit ${String(expectedCode)} with ${expectedError}, got exit ${String(execRes.code)}: ${combined.trim()}`,
    );
  }
}

function getDetails(result: Readonly<Record<string, unknown>>, label: string): Record<string, unknown> {
  return readRecord(result, "details", label);
}

function getFlowStep(result: Readonly<Record<string, unknown>>, label: string): Record<string, unknown> {
  return getDetails(result, label);
}

function readCreatedEntryId(details: Readonly<Record<string, unknown>>, label: string): string {
  const entry = readRecord(details, "entry", label);
  return readString(entry, "entry_id", label);
}

async function probeReads(runner: ProbeRunner): Promise<ProbeCaseResult> {
  const steps: string[] = [];
  await runRead(runner, ["integrations", "list"], "integrations list");
  steps.push("integrations list");
  const handlersAll = await runRead(runner, ["integrations", "handlers"], "integrations handlers");
  const count = handlersAll["count"];
  if (typeof count !== "number" || count > 100) {
    throw new Error(`integrations handlers expected default cap <= 100, got ${String(count)}`);
  }
  steps.push("integrations handlers (default cap <= 100)");
  const searched = await runRead(runner, ["integrations", "handlers", "--search", "local_todo"], "integrations handlers --search");
  const found = searched["handlers"];
  if (!Array.isArray(found) || !found.includes("local_todo")) {
    throw new Error("integrations handlers --search local_todo did not return local_todo");
  }
  steps.push("integrations handlers --search local_todo");
  return { name: "reads", status: "pass", steps };
}

async function probeLocalTodo(runner: ProbeRunner): Promise<ProbeCaseResult> {
  const steps: string[] = [];
  const started = await runWrite(runner, ["integrations", "flows", "start", "local_todo"], "local_todo start");
  const startDetails = getFlowStep(started.result, "local_todo start");
  const flowId = readString(startDetails, "flowId", "local_todo start");
  if (startDetails["type"] !== "form") throw new Error(`local_todo expected form, got ${String(startDetails["type"])}`);
  steps.push("flows start -> form");

  const payloadPath = writePayload(runner.payloadsDir, "local-todo-create", { todo_list_name: "Probe List" });
  const created = await runWrite(
    runner,
    ["integrations", "flows", "step", flowId, "--payload-file", payloadPath],
    "local_todo step",
  );
  if (created.result["outcome"] !== "executed_verified") {
    throw new Error(`local_todo create expected executed_verified, got ${String(created.result["outcome"])}`);
  }
  const createDetails = getFlowStep(created.result, "local_todo step");
  if (createDetails["type"] !== "create_entry") {
    throw new Error(`local_todo expected create_entry, got ${String(createDetails["type"])}`);
  }
  const entryId = readCreatedEntryId(createDetails, "local_todo create_entry");
  steps.push("flows step -> create_entry (executed_verified)");

  const got = await runRead(runner, ["integrations", "get", entryId], "local_todo get");
  const entryObj = readRecord(got, "entry", "local_todo get");
  if (entryObj["domain"] !== "local_todo") throw new Error(`local_todo get wrong domain: ${String(entryObj["domain"])}`);
  steps.push("integrations get");

  const reloaded = await runWrite(runner, ["integrations", "reload", entryId], "local_todo reload");
  if (reloaded.result["outcome"] !== "executed_verified") {
    throw new Error(`local_todo reload expected executed_verified, got ${String(reloaded.result["outcome"])}`);
  }
  steps.push("integrations reload");

  const dupStart = await runWrite(runner, ["integrations", "flows", "start", "local_todo"], "local_todo dup start");
  const dupFlowId = readString(getFlowStep(dupStart.result, "local_todo dup start"), "flowId", "local_todo dup start");
  const dupStep = await runWrite(
    runner,
    ["integrations", "flows", "step", dupFlowId, "--payload-file", payloadPath],
    "local_todo dup step",
  );
  const dupDetails = getFlowStep(dupStep.result, "local_todo dup step");
  if (dupDetails["type"] !== "abort" || dupDetails["reason"] !== "already_configured") {
    throw new Error(`local_todo duplicate expected abort/already_configured, got ${String(dupDetails["type"])}/${String(dupDetails["reason"])}`);
  }
  steps.push("duplicate start+step -> abort already_configured");

  const removed = await runWrite(runner, ["integrations", "remove", entryId], "local_todo remove");
  if (removed.result["outcome"] !== "executed_verified") {
    throw new Error(`local_todo remove expected executed_verified, got ${String(removed.result["outcome"])}`);
  }
  steps.push("integrations remove (executed_verified)");
  return { name: "local_todo", status: "pass", steps };
}

async function probeGroup(runner: ProbeRunner): Promise<ProbeCaseResult> {
  const steps: string[] = [];
  const started = await runWrite(runner, ["integrations", "flows", "start", "group"], "group start");
  const startDetails = getFlowStep(started.result, "group start");
  const flowId = readString(startDetails, "flowId", "group start");
  if (startDetails["type"] !== "menu") throw new Error(`group expected menu, got ${String(startDetails["type"])}`);
  steps.push("flows start -> menu");

  const menuStep = await runWrite(
    runner,
    ["integrations", "flows", "step", flowId, "--menu-option", "binary_sensor"],
    "group menu step",
  );
  const menuDetails = getFlowStep(menuStep.result, "group menu step");
  if (menuDetails["type"] !== "form") throw new Error(`group menu expected form, got ${String(menuDetails["type"])}`);
  steps.push("flows step --menu-option binary_sensor -> form");

  const createPayload = writePayload(runner.payloadsDir, "group-create", {
    name: "Probe Group",
    entities: [],
    hide_members: false,
    all: false,
  });
  const created = await runWrite(
    runner,
    ["integrations", "flows", "step", flowId, "--payload-file", createPayload],
    "group create step",
  );
  const createDetails = getFlowStep(created.result, "group create step");
  if (createDetails["type"] !== "create_entry") {
    throw new Error(`group expected create_entry, got ${String(createDetails["type"])}`);
  }
  const entryId = readCreatedEntryId(createDetails, "group create_entry");
  steps.push("flows step -> create_entry");

  const optStart = await runWrite(runner, ["integrations", "options", "start", entryId], "group options start");
  const optDetails = getFlowStep(optStart.result, "group options start");
  const optFlowId = readString(optDetails, "flowId", "group options start");
  if (optDetails["type"] !== "form") throw new Error(`group options expected form, got ${String(optDetails["type"])}`);
  steps.push("options start -> form");

  const optPayload = writePayload(runner.payloadsDir, "group-options", {
    entities: [],
    hide_members: true,
    all: true,
  });
  const optDone = await runWrite(
    runner,
    ["integrations", "flows", "step", optFlowId, "--kind", "options", "--payload-file", optPayload],
    "group options step",
  );
  if (getFlowStep(optDone.result, "group options step")["type"] !== "create_entry") {
    throw new Error("group options step did not finish with create_entry");
  }
  steps.push("flows step --kind options -> create_entry");

  const removed = await runWrite(runner, ["integrations", "remove", entryId], "group remove");
  if (removed.result["outcome"] !== "executed_verified") {
    throw new Error(`group remove expected executed_verified, got ${String(removed.result["outcome"])}`);
  }
  steps.push("integrations remove (executed_verified)");
  return { name: "group", status: "pass", steps };
}

async function probeWorkday(runner: ProbeRunner): Promise<ProbeCaseResult> {
  const steps: string[] = [];
  const started = await runWrite(runner, ["integrations", "flows", "start", "workday"], "workday start");
  const startDetails = getFlowStep(started.result, "workday start");
  const flowId = readString(startDetails, "flowId", "workday start");
  if (startDetails["type"] !== "form") throw new Error(`workday expected form, got ${String(startDetails["type"])}`);
  steps.push("flows start -> form (step 1)");

  const step1Payload = writePayload(runner.payloadsDir, "workday-step1", {
    country: "US",
  });
  const step1 = await runWrite(
    runner,
    ["integrations", "flows", "step", flowId, "--payload-file", step1Payload],
    "workday step 1",
  );
  const step1Details = getFlowStep(step1.result, "workday step 1");
  let entryId: string;
  if (step1Details["type"] === "form") {
    steps.push("flows step 1 -> form (step 2)");
    const step2Payload = writePayload(runner.payloadsDir, "workday-step2", {
      workdays: ["mon", "tue", "wed", "thu", "fri"],
      excludes: ["sat", "sun", "holiday"],
      days_offset: 0,
      add_holidays: [],
      remove_holidays: [],
    });
    const step2 = await runWrite(
      runner,
      ["integrations", "flows", "step", flowId, "--payload-file", step2Payload],
      "workday step 2",
    );
    const step2Details = getFlowStep(step2.result, "workday step 2");
    if (step2Details["type"] !== "create_entry") {
      throw new Error(`workday step 2 expected create_entry, got ${String(step2Details["type"])}`);
    }
    entryId = readCreatedEntryId(step2Details, "workday create_entry");
    steps.push("flows step 2 -> create_entry");
  } else if (step1Details["type"] === "create_entry") {
    entryId = readCreatedEntryId(step1Details, "workday create_entry");
    steps.push("flows step 1 -> create_entry");
  } else {
    throw new Error(`workday unexpected step result: ${String(step1Details["type"])}`);
  }

  const optStart = await runWrite(runner, ["integrations", "options", "start", entryId], "workday options start");
  const optFlowId = readString(getFlowStep(optStart.result, "workday options start"), "flowId", "workday options start");
  const optPayload = writePayload(runner.payloadsDir, "workday-options", {
    workdays: ["mon", "tue", "wed", "thu", "fri"],
    excludes: ["sat", "sun", "holiday"],
    days_offset: 0,
    add_holidays: [],
    remove_holidays: [],
  });
  const optStep = await runWrite(
    runner,
    ["integrations", "flows", "step", optFlowId, "--kind", "options", "--payload-file", optPayload],
    "workday options step",
  );
  if (getFlowStep(optStep.result, "workday options step")["type"] !== "create_entry") {
    throw new Error("workday options step did not finish with create_entry");
  }
  steps.push("options start + step -> create_entry");

  const disabled = await runWrite(runner, ["integrations", "disable", entryId], "workday disable");
  if (getDetails(disabled.result, "workday disable")["disabledBy"] !== "user") {
    throw new Error("workday disable did not report disabledBy=user");
  }
  steps.push("integrations disable");

  const enabled = await runWrite(runner, ["integrations", "enable", entryId], "workday enable");
  if (getDetails(enabled.result, "workday enable")["disabledBy"] !== null) {
    throw new Error("workday enable did not report disabledBy=null");
  }
  steps.push("integrations enable");

  const removed = await runWrite(runner, ["integrations", "remove", entryId], "workday remove");
  if (removed.result["outcome"] !== "executed_verified") {
    throw new Error(`workday remove expected executed_verified, got ${String(removed.result["outcome"])}`);
  }
  steps.push("integrations remove (executed_verified)");
  return { name: "workday", status: "pass", steps };
}

async function probeSyntheticFull(runner: ProbeRunner): Promise<ProbeCaseResult> {
  const steps: string[] = [];
  const started = await runWrite(runner, ["integrations", "flows", "start", "ha_axi_probe"], "ha_axi_probe start");
  const startDetails = getFlowStep(started.result, "ha_axi_probe start");
  const flowId = readString(startDetails, "flowId", "ha_axi_probe start");
  if (startDetails["type"] !== "form") {
    throw new Error(`ha_axi_probe expected form, got ${String(startDetails["type"])}`);
  }
  steps.push("flows start -> form (password fields)");

  const payloadPath = writePayload(runner.payloadsDir, "probe-user", {
    name: "Probe Synthetic",
    chain_next: true,
  });
  const secretArgs = [
    "integrations",
    "flows",
    "step",
    flowId,
    "--payload-file",
    payloadPath,
    "--secret-env",
    `api_key=${runner.secretEnvName}`,
    "--secret-file",
    `token_secret=${runner.secretFilePath}`,
  ];
  const stepOne = await runWrite(runner, secretArgs, "ha_axi_probe secrets step", {
    [runner.secretEnvName]: runner.secretEnvValue,
  });
  let current = getFlowStep(stepOne.result, "ha_axi_probe secrets step");
  steps.push(`flows step (--secret-env + --secret-file) -> ${String(current["type"])}`);

  let attempts = 0;
  while ((current["type"] === "progress" || current["type"] === "progress_done") && attempts < 10) {
    attempts += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const resumed = await runWrite(runner, ["integrations", "flows", "resume", flowId], "ha_axi_probe progress resume");
    current = getFlowStep(resumed.result, "ha_axi_probe progress resume");
  }
  if (current["type"] !== "external") {
    throw new Error(`ha_axi_probe expected external after progress, got ${String(current["type"])}`);
  }
  const handoffFile = readString(current, "handoffFile", "ha_axi_probe external");
  const fileMode = statSync(handoffFile).mode & 0o777;
  if (fileMode !== 0o600) {
    throw new Error(`handoff file expected mode 0600, got ${fileMode.toString(8)}`);
  }
  const externalUrl = readFileSync(handoffFile, "utf8").trim();
  const validatedUrl = runner.assertOrigin(externalUrl);
  const callbackResponse = await fetch(validatedUrl.href, { method: "GET" });
  if (!callbackResponse.ok) {
    throw new Error(`external loopback callback failed with HTTP ${String(callbackResponse.status)}`);
  }
  steps.push("external handoff (0600) + loopback callback");

  const afterCallback = await runWrite(runner, ["integrations", "flows", "resume", flowId], "ha_axi_probe external resume 1");
  current = getFlowStep(afterCallback.result, "ha_axi_probe external resume 1");
  if (current["type"] === "external_done") {
    steps.push("flows resume -> external_done");
    const finished = await runWrite(runner, ["integrations", "flows", "resume", flowId], "ha_axi_probe external resume 2");
    current = getFlowStep(finished.result, "ha_axi_probe external resume 2");
  }
  if (current["type"] !== "create_entry") {
    throw new Error(`ha_axi_probe expected create_entry after external, got ${String(current["type"])}`);
  }
  if (existsSync(handoffFile)) {
    throw new Error("handoff file was not removed after flow completion");
  }
  const entryId = readCreatedEntryId(current, "ha_axi_probe create_entry");
  const nextFlow = readRecord(current, "nextFlow", "ha_axi_probe create_entry");
  const nextFlowId = readString(nextFlow, "flowId", "ha_axi_probe nextFlow");
  const nextKind = readString(nextFlow, "kind", "ha_axi_probe nextFlow");
  steps.push("flows resume -> create_entry + nextFlow + handoff cleanup");

  await runWrite(runner, ["integrations", "flows", "resume", nextFlowId, "--kind", nextKind], "ha_axi_probe nextFlow resume");
  const abortedNext = await runWrite(runner, ["integrations", "flows", "abort", nextFlowId, "--kind", nextKind], "ha_axi_probe nextFlow abort");
  if (getDetails(abortedNext.result, "ha_axi_probe nextFlow abort")["aborted"] !== true) {
    throw new Error("nextFlow abort did not return aborted=true");
  }
  steps.push("next_flow resume + abort");

  const reconfStart = await runWrite(
    runner,
    ["integrations", "flows", "start", "ha_axi_probe", "--reconfigure", entryId],
    "ha_axi_probe reconfigure start",
  );
  const reconfFlowId = readString(getFlowStep(reconfStart.result, "ha_axi_probe reconfigure start"), "flowId", "reconfigure start");
  const reconfPayload = writePayload(runner.payloadsDir, "probe-reconfigure", { label: "reconfigured" });
  const reconfStep = await runWrite(
    runner,
    ["integrations", "flows", "step", reconfFlowId, "--payload-file", reconfPayload],
    "ha_axi_probe reconfigure step",
  );
  const reconfDetails = getFlowStep(reconfStep.result, "ha_axi_probe reconfigure step");
  if (reconfDetails["type"] !== "abort" || reconfDetails["reason"] !== "reconfigure_successful" || reconfDetails["completed"] !== true) {
    throw new Error(`reconfigure expected abort/reconfigure_successful/completed=true`);
  }
  steps.push("reconfigure -> abort reconfigure_successful");

  const subStart = await runWrite(
    runner,
    ["integrations", "subentries", "start", entryId, "item"],
    "ha_axi_probe subentry start",
  );
  const subFlowId = readString(getFlowStep(subStart.result, "subentry start"), "flowId", "subentry start");
  const subPayload = writePayload(runner.payloadsDir, "probe-subentry-create", { name: "Sub One" });
  const subCreated = await runWrite(
    runner,
    ["integrations", "flows", "step", subFlowId, "--kind", "subentries", "--entry-id", entryId, "--payload-file", subPayload],
    "ha_axi_probe subentry create",
  );
  if (subCreated.result["outcome"] !== "executed_verified") {
    throw new Error(`subentry create expected executed_verified, got ${String(subCreated.result["outcome"])}`);
  }
  const subListed = await runRead(runner, ["integrations", "subentries", "list", entryId], "ha_axi_probe subentries list");
  const subRows = z.array(z.object({ subentryId: z.string() }).loose()).parse(subListed["subentries"]);
  const subentryId = subRows[0]?.subentryId;
  if (subentryId === undefined) throw new Error("subentries list returned no subentry");
  steps.push("subentries start + step + list");

  const subReconfStart = await runWrite(
    runner,
    ["integrations", "subentries", "start", entryId, "item", "--reconfigure", subentryId],
    "ha_axi_probe subentry reconfigure start",
  );
  const subReconfFlowId = readString(getFlowStep(subReconfStart.result, "subentry reconfigure start"), "flowId", "subentry reconfigure start");
  const subReconfPayload = writePayload(runner.payloadsDir, "probe-subentry-reconf", { name: "Sub Renamed" });
  const subReconfStep = await runWrite(
    runner,
    ["integrations", "flows", "step", subReconfFlowId, "--kind", "subentries", "--entry-id", entryId, "--payload-file", subReconfPayload],
    "ha_axi_probe subentry reconfigure step",
  );
  const subReconfDetails = getFlowStep(subReconfStep.result, "subentry reconfigure step");
  if (subReconfDetails["type"] !== "abort" || subReconfDetails["reason"] !== "reconfigure_successful") {
    throw new Error("subentry reconfigure did not end in reconfigure_successful");
  }
  steps.push("subentries reconfigure -> abort reconfigure_successful");

  const subDeleted = await runWrite(
    runner,
    ["integrations", "subentries", "delete", entryId, subentryId],
    "ha_axi_probe subentry delete",
  );
  if (subDeleted.result["outcome"] !== "executed_verified") {
    throw new Error("subentries delete did not verify");
  }
  steps.push("subentries delete (executed_verified)");

  const removed = await runWrite(runner, ["integrations", "remove", entryId], "ha_axi_probe remove");
  if (removed.result["outcome"] !== "executed_verified") {
    throw new Error("ha_axi_probe remove did not verify");
  }
  steps.push("integrations remove (executed_verified)");
  return { name: "ha_axi_probe_full", status: "pass", steps };
}

async function probeDiscovery(runner: ProbeRunner): Promise<ProbeCaseResult> {
  const steps: string[] = [];
  const listed = await runRead(runner, ["integrations", "flows", "list"], "discovery flows list");
  const flowRowSchema = z.object({
    flowId: z.string(),
    handler: z.string(),
    ignorable: z.boolean(),
    placeholders: z.record(z.string(), z.unknown()).optional(),
  });
  const rows = z.array(flowRowSchema).parse(listed["flows"]);
  const noUid = rows.find((row) => row.handler === "ha_axi_probe" && !row.ignorable);
  const ignorable = rows.find(
    (row) => row.handler === "ha_axi_probe" && row.ignorable && row.placeholders?.["name"] === "Probe Ignorable",
  );
  const resumable = rows.find(
    (row) => row.handler === "ha_axi_probe" && row.ignorable && row.placeholders?.["name"] === "Probe Resumable",
  );
  if (noUid === undefined || ignorable === undefined || resumable === undefined) {
    throw new Error(`discovery flows list missing expected ha_axi_probe flows (found ${String(rows.length)})`);
  }
  steps.push("integrations flows list (ignorable true/false)");

  await runWriteExpectError(
    runner,
    ["integrations", "flows", "ignore", noUid.flowId, "--title", "Probe No UID"],
    5,
    "NOT_EDITABLE",
    "discovery ignore no unique_id",
  );
  await runWrite(runner, ["integrations", "flows", "abort", noUid.flowId], "discovery abort no unique_id");
  steps.push("flows ignore (no unique_id -> NOT_EDITABLE) + abort");

  const ignored = await runWrite(
    runner,
    ["integrations", "flows", "ignore", ignorable.flowId, "--title", "Probe Ignorable"],
    "discovery ignore with unique_id",
  );
  if (getDetails(ignored.result, "discovery ignore")["ignored"] !== true) {
    throw new Error("discovery ignore did not return ignored=true");
  }
  steps.push("flows ignore (with unique_id -> ignored)");

  const resumed = await runWrite(runner, ["integrations", "flows", "resume", resumable.flowId], "discovery resume");
  if (getFlowStep(resumed.result, "discovery resume")["type"] !== "form") {
    throw new Error("discovery resume did not return confirmation form");
  }
  const confirmed = await runWrite(runner, ["integrations", "flows", "step", resumable.flowId], "discovery confirm step");
  const confirmDetails = getFlowStep(confirmed.result, "discovery confirm step");
  if (confirmDetails["type"] !== "create_entry") {
    throw new Error("discovery confirm did not return create_entry");
  }
  const createdId = readCreatedEntryId(confirmDetails, "discovery create_entry");
  await runWrite(runner, ["integrations", "remove", createdId], "discovery remove");
  steps.push("flows resume + empty step -> create_entry + remove");

  return { name: "ha_axi_probe_discovery", status: "pass", steps };
}

export async function runAllProbeCases(runner: ProbeRunner): Promise<readonly ProbeCaseResult[]> {
  return [
    await probeReads(runner),
    await probeLocalTodo(runner),
    await probeGroup(runner),
    await probeWorkday(runner),
    await probeSyntheticFull(runner),
    await probeDiscovery(runner),
  ];
}
