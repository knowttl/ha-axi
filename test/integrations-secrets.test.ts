import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { expect, it } from "vitest";
import { z } from "zod";
import type { FakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runCli as spawnCli, writeLog, writeProfile } from "./support/run.ts";
import { virtualClock } from "./support/virtual-clock.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();
const previewSchema = z.object({ outcome: z.literal("preview"), confirm: z.string(), expiresAt: z.string() });

it("injects secrets from env and file, masks previews, keeps short PINs safe, and passes canary scan", async () => {
  const home = mkdtempSync(join(tmpdir(), "int-secrets-"));
  const envCanary = "CANARY_ENV_SECRET_VALUE_98765";
  const fileCanary = "-----BEGIN PRIVATE KEY-----\nCANARY_PEM_BODY_12345\n-----END PRIVATE KEY-----";
  const shortPin = "1234";
  const secretFile = join(home, "pem.key");
  writeFileSync(secretFile, `${fileCanary}\n`, { mode: 0o600 });

  let receivedBody: unknown;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      "POST /api/config/config_entries/flow/flow1234": {
        handle: (req) => {
          receivedBody = JSON.parse(req.body.toString("utf8"));
          return {
            json: {
              type: "abort",
              flow_id: "flow1234",
              handler: "example",
              reason: "reconfigure_successful",
            },
          };
        },
      },
    },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
    const env = isolatedEnv(home, {
      HA_AXI_TOKEN: "fake-token",
      NODE_EXTRA_CA_CERTS: ha.caFile,
      MY_API_KEY: envCanary,
      MY_PIN: shortPin,
    });

    const args = [
      "integrations", "flows", "step", "flow1234",
      "--stdin",
      "--secret-env", "auth.api_key=MY_API_KEY",
      "--secret-env", "pin=MY_PIN",
      "--secret-file", `auth.cert=${secretFile}`,
    ];
    const preview = await runCli(args, env, '{"host":"10.0.0.5"}');
    expect(preview.code, preview.stdout).toBe(0);
    const parsedPreview = previewSchema.parse(decode(preview.stdout));
    expect(preview.stdout).toContain("[SECRET env:MY_API_KEY]");
    expect(preview.stdout).toContain("[SECRET env:MY_PIN]");
    expect(preview.stdout).toContain(`[SECRET file:${secretFile}]`);
    expect(preview.stdout).toContain("flow1234");
    expect(preview.stdout).not.toContain(envCanary);
    expect(preview.stdout).not.toContain("CANARY_PEM_BODY_12345");
    expect(preview.stderr).not.toContain(envCanary);

    const changedEnv = { ...env, MY_API_KEY: "DIFFERENT_SECRET_VALUE_99999" };
    const mismatch = await runCli([...args, "--execute", "--confirm", parsedPreview.confirm], changedEnv, '{"host":"10.0.0.5"}');
    expect(mismatch.code).toBe(4);
    expect(mismatch.stdout).toContain("CONFIRMATION_MISMATCH");

    const executed = await runCli([...args, "--execute", "--confirm", parsedPreview.confirm], env, '{"host":"10.0.0.5"}');
    expect(executed.code, executed.stdout).toBe(0);
    expect(executed.stdout).toContain("flow1234");
    expect(receivedBody).toEqual({
      host: "10.0.0.5",
      pin: shortPin,
      auth: { api_key: envCanary, cert: fileCanary },
    });

    const logContent = readFileSync(writeLog(home), "utf8");
    expect(logContent).toContain("flow1234");
    for (const surface of [preview.stdout, preview.stderr, executed.stdout, executed.stderr, logContent]) {
      expect(surface).not.toContain(envCanary);
      expect(surface).not.toContain("CANARY_PEM_BODY_12345");
    }
    const fixtureFiles = readdirSync(join(import.meta.dirname, "fixtures"));
    for (const file of fixtureFiles) {
      const content = readFileSync(join(import.meta.dirname, "fixtures", file), "utf8");
      expect(content).not.toContain(envCanary);
      expect(content).not.toContain("CANARY_PEM_BODY_12345");
    }

  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

it("refuses reserved, unset, relative, insecure, symlinked, argv, duplicate and malformed secret inputs", async () => {
  const home = mkdtempSync(join(tmpdir(), "int-secret-refusals-"));
  const secretFile = join(home, "pem.key");
  writeFileSync(secretFile, "secret-value\n", { mode: 0o600 });
  const badPermsFile = join(home, "bad.key");
  writeFileSync(badPermsFile, "secret-value\n", { mode: 0o644 });
  chmodSync(badPermsFile, 0o644);
  const linkFile = join(home, "link.key");
  symlinkSync(secretFile, linkFile);
  const ha = await startFakeHa({ token: "fake-token", routes: {} });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
    const env = isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile, MY_API_KEY: "CANARY_ENV_SECRET_VALUE_98765" });

    const haAxiRefused = await runCli(["integrations", "flows", "step", "flow1234", "--secret-env", "token=HA_AXI_TOKEN"], env);
    expect(haAxiRefused.code).toBe(2);
    expect(haAxiRefused.stdout).toContain("INVALID_ARGUMENT");

    const missingEnv = await runCli(["integrations", "flows", "step", "flow1234", "--secret-env", "key=UNSET_VAR_XYZ"], env);
    expect(missingEnv.code).toBe(2);
    expect(missingEnv.stdout).toContain("INVALID_ARGUMENT");

    const relativeFile = await runCli(["integrations", "flows", "step", "flow1234", "--secret-file", "key=relative.key"], env);
    expect(relativeFile.code).toBe(2);
    expect(relativeFile.stdout).toContain("INVALID_ARGUMENT");

    const insecureFile = await runCli(["integrations", "flows", "step", "flow1234", "--secret-file", `key=${badPermsFile}`], env);
    expect(insecureFile.code).toBe(2);
    expect(insecureFile.stdout).toContain("CONFIG_INSECURE");

    const symlinkRefused = await runCli(["integrations", "flows", "step", "flow1234", "--secret-file", `key=${linkFile}`], env);
    expect(symlinkRefused.code).toBe(2);
    expect(symlinkRefused.stdout).toContain("CONFIG_INSECURE");

    const argvSecret = await runCli(["integrations", "flows", "step", "flow1234", "--password", "nope"], env);
    expect(argvSecret.code).toBe(2);
    expect(argvSecret.stdout).toContain("INVALID_ARGUMENT");

    const dupField = await runCli(["integrations", "flows", "step", "flow1234", "--stdin", "--secret-env", "host=MY_API_KEY"], env, '{"host":"x"}');
    expect(dupField.code).toBe(2);
    expect(dupField.stdout).toContain("INVALID_ARGUMENT");

    for (const badField of ["__proto__.x", "a.constructor", "prototype", "a..b", ".a"]) {
      const bad = await runCli(["integrations", "flows", "step", "flow1234", "--secret-env", `${badField}=MY_API_KEY`], env);
      expect(bad.code).toBe(2);
      expect(bad.stdout).toContain("INVALID_ARGUMENT");
    }
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

const commands: readonly (readonly string[])[] = [
  ["integrations", "flows", "start", "example"],
  ["integrations", "options", "start", "entry_1"],
  ["integrations", "subentries", "start", "entry_1", "sensor"],
  ["integrations", "flows", "step", "flow_1"],
  ["integrations", "flows", "resume", "flow_1"],
  ["integrations", "flows", "abort", "flow_1"],
  ["integrations", "flows", "ignore", "flow_1", "--title", "Dev"],
];

async function withGatedHa(run: (gated: { readonly ha: FakeHa; readonly home: string; readonly env: NodeJS.ProcessEnv; readonly starts: () => number }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "int-gates-"));
  let startCount = 0;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      "POST /api/config/config_entries/flow": {
        handle: () => {
          startCount += 1;
          return { json: { type: "form", flow_id: `flow_${String(startCount)}`, handler: "example", step_id: "user", data_schema: [] } };
        },
      },
      "POST /api/config/config_entries/flow/drop_flow": {
        reset: true,
        next: { json: { type: "abort", flow_id: "drop_flow", handler: "example", reason: "done" } },
      },
    },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
    await run({ ha, home, env: isolatedEnv(home, { HA_AXI_TOKEN: "fake-token", NODE_EXTRA_CA_CERTS: ha.caFile }), starts: () => startCount });
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}

it.each(commands.map((command) => ({ name: command.slice(1, 3).join(" "), cmd: command })))("enforces the D1 write gates on $name", async ({ cmd }) => {
  await withGatedHa(async ({ ha, env: rwEnv }) => {
    const roEnv = { ...rwEnv, HA_AXI_READ_ONLY: "true" };
    const preview = await runCli(cmd, roEnv);
    expect(preview.code, preview.stdout).toBe(0);
    const token = previewSchema.parse(decode(preview.stdout)).confirm;

    const noConfirm = await runCli([...cmd, "--execute"], rwEnv);
    expect(noConfirm.code, noConfirm.stdout).toBe(4);
    expect(noConfirm.stdout).toContain("CONFIRMATION_REQUIRED");

    const roExec = await runCli([...cmd, "--execute", "--confirm", token], roEnv);
    expect(roExec.code, roExec.stdout).toBe(4);
    expect(roExec.stdout).toContain("WRITE_DISABLED");
    expect(ha.requests).toHaveLength(0);
  });
}, 20000);

it("refuses a confirmed flow write when the profile disallows writes or lacks the grant", async () => {
  await withGatedHa(async ({ ha, home, env: rwEnv }) => {
    writeProfile(home, ha.origin, { allowWrites: false, operations: ["integrations.flow"] });
    const p1 = previewSchema.parse(decode((await runCli(["integrations", "flows", "start", "example"], rwEnv)).stdout)).confirm;
    const noAllow = await runCli(["integrations", "flows", "start", "example", "--execute", "--confirm", p1], rwEnv);
    expect(noAllow.code).toBe(4);
    expect(noAllow.stdout).toContain("WRITE_DISABLED");

    writeProfile(home, ha.origin, { allowWrites: true, operations: ["states.set"] });
    const noGrant = await runCli(["integrations", "flows", "start", "example", "--execute", "--confirm", p1], rwEnv);
    expect(noGrant.code).toBe(4);
    expect(noGrant.stdout).toContain("WRITE_DISABLED");
    expect(ha.requests).toHaveLength(0);
  });
}, 20000);

it("expires flow confirmations via virtualClock", async () => {
  await withGatedHa(async ({ home, env: rwEnv }) => {
    const clockBefore = virtualClock(mkdtempSync(join(home, "clk1-")), 1_700_000_000_000);
    const clockAfter = virtualClock(mkdtempSync(join(home, "clk2-")), 1_700_000_301_000);
    const pClock = await spawnCli(["integrations", "flows", "start", "example"], { ...rwEnv, ...clockBefore.env });
    expect(pClock.code).toBe(0);
    const token = previewSchema.parse(decode(pClock.stdout)).confirm;
    const expired = await spawnCli(["integrations", "flows", "start", "example", "--execute", "--confirm", token], { ...rwEnv, ...clockAfter.env });
    expect(expired.code).toBe(4);
    expect(expired.stdout).toContain("CONFIRMATION_EXPIRED");
  });
}, 20000);

it("replays a flow write by request ID without sending it twice", async () => {
  await withGatedHa(async ({ env: rwEnv, starts }) => {
    const reqPreview = previewSchema.parse(decode((await runCli(["integrations", "flows", "start", "example"], rwEnv)).stdout)).confirm;
    const first = await runCli(["integrations", "flows", "start", "example", "--execute", "--confirm", reqPreview, "--request-id", "req-flow-1"], rwEnv);
    expect(first.code, first.stdout).toBe(0);
    const replayed = await runCli(["integrations", "flows", "start", "example", "--execute", "--confirm", reqPreview, "--request-id", "req-flow-1"], rwEnv);
    expect(replayed.code, replayed.stdout).toBe(0);
    expect(decode(replayed.stdout)).toMatchObject({ replayed: true });
    expect(starts()).toBe(1);
  });
}, 20000);

it("reports an unknown outcome when the connection drops during a flow write", async () => {
  await withGatedHa(async ({ env: rwEnv }) => {
    const dropPreview = previewSchema.parse(decode((await runCli(["integrations", "flows", "step", "drop_flow"], rwEnv)).stdout)).confirm;
    const dropped = await runCli(["integrations", "flows", "step", "drop_flow", "--execute", "--confirm", dropPreview, "--request-id", "req-drop-1"], rwEnv);
    expect(dropped.code).toBe(7);
    expect(dropped.stdout).toContain("UNKNOWN_OUTCOME");
    expect(dropped.stdout).toContain("integrations list");
    expect(dropped.stdout).toContain("integrations flows resume");
  });
}, 20000);

it("runs concurrent flow writes from separate processes", async () => {
  await withGatedHa(async ({ env: rwEnv }) => {
    const [pA, pB] = await Promise.all([
      spawnCli(["integrations", "flows", "start", "example"], rwEnv),
      spawnCli(["integrations", "flows", "start", "example"], rwEnv),
    ]);
    const tA = previewSchema.parse(decode(pA.stdout)).confirm;
    const tB = previewSchema.parse(decode(pB.stdout)).confirm;
    const [rA, rB] = await Promise.all([
      spawnCli(["integrations", "flows", "start", "example", "--execute", "--confirm", tA], rwEnv),
      spawnCli(["integrations", "flows", "start", "example", "--execute", "--confirm", tB], rwEnv),
    ]);
    expect(rA.code, rA.stdout).toBe(0);
    expect(rB.code, rB.stdout).toBe(0);
    const idA = z.object({ details: z.object({ flowId: z.string() }) }).parse(decode(rA.stdout)).details.flowId;
    const idB = z.object({ details: z.object({ flowId: z.string() }) }).parse(decode(rB.stdout)).details.flowId;
    expect(idA).not.toBe(idB);
  });
}, 20000);

it("redacts echoed short PINs from HA validation errors and writes.log while preserving confirmation tokens and flow IDs", async () => {
  const home = mkdtempSync(join(tmpdir(), "int-short-pin-"));
  const shortPin = "4829";
  const flowId = `flow${shortPin}`;
  let stepCalls = 0;
  const ha = await startFakeHa({
    token: "fake-token",
    routes: {
      [`POST /api/config/config_entries/flow/${flowId}`]: {
        handle: () => {
          stepCalls += 1;
          if (stepCalls === 1) {
            return { status: 400, json: { errors: { pin: `Invalid PIN ${shortPin}` } } };
          }
          return {
            json: {
              type: "form",
              flow_id: flowId,
              handler: "example",
              step_id: "pin",
              data_schema: [{ name: "pin", type: "string", required: true }],
              errors: { pin: `Rejected PIN ${shortPin}` },
            },
          };
        },
      },
    },
  });
  try {
    writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
    const clock = virtualClock(mkdtempSync(join(home, "clk-")), 1_700_004_829_000);
    const env = isolatedEnv(home, {
      HA_AXI_TOKEN: "fake-token",
      NODE_EXTRA_CA_CERTS: ha.caFile,
      MY_SHORT_PIN: shortPin,
      ...clock.env,
    });

    const args = ["integrations", "flows", "step", flowId, "--secret-env", "pin=MY_SHORT_PIN"];
    const preview = await spawnCli(args, env);
    expect(preview.code, preview.stdout).toBe(0);
    const parsedPreview = previewSchema.parse(decode(preview.stdout));
    expect(parsedPreview.confirm.startsWith("1700004829.")).toBe(true);
    expect(preview.stdout).toContain(flowId);
    expect(preview.stdout).toContain("[SECRET env:MY_SHORT_PIN]");

    const failed = await spawnCli([...args, "--execute", "--confirm", parsedPreview.confirm], env);
    expect(failed.code, failed.stdout).toBe(2);
    expect(failed.stdout).toContain("[REDACTED]");
    expect(failed.stdout).not.toContain(shortPin);
    expect(failed.stderr).not.toContain(shortPin);

    const logLineSchema = z.record(z.string(), z.unknown());
    const logLines = readFileSync(writeLog(home), "utf8").trim().split("\n").map((line) => logLineSchema.parse(JSON.parse(line)));
    const intent = logLines.find((entry) => entry["kind"] === "intent");
    const outcome = logLines.find((entry) => entry["kind"] === "outcome");
    expect(intent?.["target"]).toBe(`config flow ${flowId}`);
    expect(intent?.["digest"]).toBe(parsedPreview.confirm);
    expect(outcome?.["outcome"]).toBe("failed");
    expect(typeof outcome?.["message"]).toBe("string");
    expect(String(outcome?.["message"])).toContain("[REDACTED]");
    expect(String(outcome?.["message"])).not.toContain(shortPin);

    const formStep = await spawnCli([...args, "--execute", "--confirm", parsedPreview.confirm], env);
    expect(formStep.code, formStep.stdout).toBe(0);
    const decodedForm = z.object({
      details: z.object({
        flowId: z.string(),
        errors: z.object({ pin: z.string() }),
      }),
    }).parse(decode(formStep.stdout));
    expect(decodedForm.details.flowId).toBe(flowId);
    expect(decodedForm.details.errors.pin).toContain("[REDACTED]");
    expect(decodedForm.details.errors.pin).not.toContain(shortPin);
  } finally {
    await ha.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
