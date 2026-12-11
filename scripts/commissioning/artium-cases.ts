import { readFileSync } from "node:fs";
import { decode } from "@toon-format/toon";
import { z } from "zod";
import type { ArtiumDispatcher, ArtiumTarget } from "./artium.ts";
import { CommissioningError, type CommissioningCase, type CommissioningConfig, type LiveClient } from "./harness.ts";
import {
  axiExecuteVerified,
  axiPreview,
  combineCaseErrors,
  decodeAxiOutput,
  expectAbsentRest,
  expectRegistryNameAbsent,
  labelCreateSchema,
  parseAxiErrorCode,
  registryNameTarget,
  restResourceTarget,
  toError,
  waitForAbsent,
} from "./probes.ts";

const packageVersion = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;
const toolsSchema = z.object({ tools: z.array(z.object({ name: z.string(), status: z.string(), version: z.string() }).loose()) });
const wsConfigSchema = z.object({ success: z.literal(true), result: z.object({ version: z.string() }).loose() });
const configSchema = z.object({ version: z.string() }).loose();
const stateSchema = z.object({ state: z.string() }).loose();

type Refusal = { readonly id: string; readonly target: ArtiumTarget; readonly expected: string };

function refusals(config: CommissioningConfig): readonly Refusal[] {
  const artium = config.artium;
  if (artium === undefined) return [];
  return [
    ...(artium.readOnlyInstance === undefined ? [] : [{ id: "ART-RO-INSTANCE", target: { instance: artium.readOnlyInstance }, expected: "FLAG_BLOCKED" }]),
    ...(artium.readOnlyCredentialFile === undefined ? [] : [{ id: "ART-RO-TOKEN", target: { session: "readOnlyToken" as const }, expected: "DELEGATED_SCOPE_DENIED" }]),
    ...(artium.readGrantCredentialFile === undefined ? [] : [{ id: "ART-READ-GRANT", target: { session: "readGrant" as const }, expected: "DELEGATED_SCOPE_DENIED" }]),
  ];
}

async function readState(client: LiveClient, path: string): Promise<{ readonly status: number; readonly state?: string }> {
  const response = await client.rest({ method: "GET", path });
  if (response.status !== 200) return { status: response.status };
  const parsed = stateSchema.safeParse(JSON.parse(response.text));
  return parsed.success ? { status: response.status, state: parsed.data.state } : { status: response.status };
}

async function deleteProbeState(client: LiveClient, path: string): Promise<void> {
  if ((await readState(client, path)).status !== 200) return;
  const deleted = await client.rest({ method: "DELETE", path });
  if (deleted.status !== 200) throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `ART-WRITE cleanup of ${path} returned HTTP ${String(deleted.status)}`);
}

export function buildArtiumCases(config: CommissioningConfig, runId: string, artium: ArtiumDispatcher): readonly CommissioningCase[] {
  const expectedVersion = config.artium?.expectedToolVersion ?? packageVersion;
  const credSensor = `sensor.ha_axi_probe_${runId}_cred`;
  const writeSensor = `sensor.ha_axi_probe_${runId}_artium`;

  const refusalCases = refusals(config).map((refusal): CommissioningCase => {
    const label = `ha_axi_probe_${refusal.id.toLowerCase().replaceAll("-", "_")}_${runId}`;
    return {
      id: refusal.id,
      writes: true,
      targets: [registryNameTarget("label", label)],
      run: async (client, context) => {
        await expectRegistryNameAbsent(client, "label", label, refusal.id, "before refused write");
        const result = await artium.run(["ws", "config/label_registry/create", "--stdin"], { input: JSON.stringify({ name: label }) }, refusal.target);
        const code = parseAxiErrorCode(result.stdout);
        const labels = await client.readRegistry("label");
        const leaked = labels.filter((row) => row["name"] === label);
        context.record({ response: { exitCode: result.code, errorCode: code ?? null }, readback: { labelPresent: leaked.length > 0 } });
        let cleanupError: Error | undefined;
        for (const row of leaked) {
          try {
            await client.ws("config/label_registry/delete", { label_id: labelCreateSchema.parse(row).label_id });
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        const refusedError = result.code !== 0 && code === refusal.expected && leaked.length === 0
          ? undefined
          : new CommissioningError(
              "UNEXPECTED_STATE_CHANGE",
              `${refusal.id} expected Artium to refuse the write with ${refusal.expected}, got exit ${String(result.code)} ${code ?? "without an error code"}${leaked.length > 0 ? " and the label was created" : ""}`,
            );
        combineCaseErrors(refusal.id, refusedError, cleanupError, undefined);
      },
    };
  });

  return [
    {
      id: "ART-CRED",
      writes: false,
      targets: [restResourceTarget(`state:${credSensor}`, `/api/states/${credSensor}`)],
      run: async (client, context) => {
        const path = `/api/states/${credSensor}`;
        const doctor = await client.runAxi(["doctor"]);
        if (doctor.code !== 0) {
          throw new CommissioningError("UPSTREAM_ERROR", `ART-CRED hosted doctor exited ${String(doctor.code)}: ${doctor.stdout.trim()}`, undefined, parseAxiErrorCode(doctor.stdout));
        }
        const confirm = await axiPreview(client, ["states", "set", credSensor, "probe", "--stdin"], "ART-CRED", JSON.stringify({ probe: runId }));
        const readback = await readState(client, path);
        context.record({ response: { doctorExitCode: doctor.code, previewConfirmed: confirm.length > 0 }, readback });
        if (readback.status !== 404) {
          throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `ART-CRED hosted preview changed ${credSensor} (HTTP ${String(readback.status)})`);
        }
      },
    },
    {
      id: "ART-RESYNC",
      writes: false,
      run: async (client, context) => {
        const listing = await artium.client(["tools"]);
        const tools = toolsSchema.safeParse(decodeAxiOutput(listing.stdout, "ART-RESYNC", "artium-axi tools"));
        const row = tools.success ? tools.data.tools.find((tool) => tool.name === "ha-axi") : undefined;
        const homeAssistant = configSchema.parse(JSON.parse((await client.rest({ method: "GET", path: "/api/config" })).text));
        context.record({ response: { exitCode: listing.code, tool: row ?? null }, readback: { homeAssistantVersion: homeAssistant.version } });
        if (listing.code !== 0 || row === undefined) {
          throw new CommissioningError("UPSTREAM_ERROR", `ART-RESYNC: Artium lists no ha-axi tool for this credential (exit ${String(listing.code)})`);
        }
        if (row.version !== expectedVersion || row.status !== "ok") {
          throw new CommissioningError("UPSTREAM_ERROR", `ART-RESYNC: Artium pins ha-axi ${row.version} (${row.status}), expected ${expectedVersion} (ok)`);
        }
      },
    },
    {
      id: "ART-READ",
      writes: false,
      run: async (client, context) => {
        const hosted = await client.runAxi(["ws", "get_config"]);
        const response = wsConfigSchema.safeParse(hosted.code === 0 ? decode(hosted.stdout) : undefined);
        const direct = configSchema.parse(await client.ws("get_config"));
        context.record({
          response: { exitCode: hosted.code, version: response.success ? response.data.result.version : null, errorCode: parseAxiErrorCode(hosted.stdout) ?? null },
          readback: { version: direct.version },
        });
        if (!response.success || response.data.result.version !== direct.version) {
          throw new CommissioningError("UPSTREAM_ERROR", `ART-READ: hosted get_config did not match the direct read (exit ${String(hosted.code)})`);
        }
      },
    },
    {
      id: "ART-WRITE",
      writes: true,
      targets: [restResourceTarget(`state:${writeSensor}`, `/api/states/${writeSensor}`)],
      run: async (client, context) => {
        const path = `/api/states/${writeSensor}`;
        const args = ["states", "set", writeSensor, "ok", "--stdin"];
        const input = JSON.stringify({ probe: runId });
        await expectAbsentRest(client, path, "ART-WRITE", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        let written: { readonly status: number; readonly state?: string } | undefined;
        let outcome: string | undefined;
        try {
          const confirm = await axiPreview(client, args, "ART-WRITE", input);
          outcome = (await axiExecuteVerified(client, args, confirm, "ART-WRITE", input)).outcome;
          written = await readState(client, path);
          if (written.state !== "ok") throw new CommissioningError("UPSTREAM_ERROR", `ART-WRITE readback of ${writeSensor} returned ${written.state ?? `HTTP ${String(written.status)}`}`);
        } catch (error) {
          primaryError = toError(error);
        }
        try {
          await deleteProbeState(client, path);
        } catch (error) {
          cleanupError = toError(error);
        }
        if (cleanupError === undefined) {
          try {
            await waitForAbsent(async () => {
              await expectAbsentRest(client, path, "ART-WRITE", "after delete");
            }, "ART-WRITE", { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs });
          } catch (error) {
            verifyError = toError(error);
          }
        }
        context.record({ response: { outcome: outcome ?? null }, readback: { afterWrite: written ?? null, absentAfterCleanup: cleanupError === undefined && verifyError === undefined } });
        combineCaseErrors("ART-WRITE", primaryError, cleanupError, verifyError);
      },
    },
    ...refusalCases,
  ];
}
