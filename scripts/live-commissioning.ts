import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  CommissioningError,
  assertValidRunId,
  commissioningConfigSchema,
  defaultDisposableDeviceId,
  resolveConfiguredToken,
  runCommissioning,
  type CommissioningCase,
  type CommissioningConfig,
} from "./commissioning/harness.ts";
import { verifyStoredConfigIdsFromBackup } from "./commissioning/backup-config.ts";
import {
  HELPER_TYPES,
  areaCreateSchema,
  assertAllStoredConfigsHaveIds,
  assertHelperUpdateReadback,
  axiDashboardGetSchema,
  axiExecuteVerified,
  axiExpectError,
  axiPreview,
  canonicalDashboardId,
  cleanupHelperByExactNames,
  cleanupRegistryByExactName,
  cleanupRestResourceIfOwned,
  dashboardTarget,
  decodeAxiOutput,
  expectAbsentRest,
  expectDashboardAbsent,
  expectHelperIdentitiesAbsent,
  expectOkRest,
  expectRegistryNameAbsent,
  floorCreateSchema,
  helperCreateSchema,
  helperMatches,
  helperTarget,
  labelCreateSchema,
  makeAttemptMarker,
  makeAttemptNonce,
  makeProbeDashboardUrlPath,
  matchesDashboardRow,
  readStates,
  recordArraySchema,
  registryNameTarget,
  resolveHelperEntityId,
  restResourceTarget,
  runDeviceLabelProbe,
  runEntityRegistryProbe,
  toError,
  traceRecordSchema,
} from "./commissioning/probes.ts";

export function buildS8Cases(config: CommissioningConfig): readonly CommissioningCase[] {
  const runId = assertValidRunId(config.runId);
  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const selectedDisposableDevice = defaultDisposableDeviceId(config);
  const deviceUpdateConfig = {
    probeId: "P-017D",
    ...(selectedDisposableDevice === undefined ? {} : { deviceId: selectedDisposableDevice }),
  };

  const readCases: readonly CommissioningCase[] = [
    {
      id: "AC-001",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/", "AC-001");
        await expectOkRest(client, "GET", "/api/config", "AC-001");
      },
    },
    {
      id: "AC-002",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "POST", "/api/config/core/check_config", "AC-002");
      },
    },
    {
      id: "AC-003",
      writes: false,
      run: async (client) => {
        await client.ws("system_log/list");
      },
    },
    {
      id: "AC-004",
      writes: false,
      run: async (client) => {
        await client.ws("repairs/list_issues");
        await client.ws("config_entries/get");
      },
    },
    {
      id: "AC-005",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "POST", "/api/template", "AC-005", { template: "{{ 1 + 1 }}" });
      },
    },
    {
      id: "AC-006",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", `/api/history/period/${encodeURIComponent(oneHourAgo)}?filter_entity_id=sun.sun`, "AC-006");
      },
    },
    {
      id: "AC-031",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", `/api/logbook/${encodeURIComponent(oneHourAgo)}?entity=sun.sun`, "AC-031");
      },
    },
    {
      id: "AC-007",
      writes: false,
      run: async (client) => {
        await readStates(client, "AC-007");
        await axiExpectError(client, ["states", "get", `sensor.ha_axi_missing_${runId}`], "NOT_FOUND", "AC-007", undefined, { readOnly: true });
      },
    },
    {
      id: "AC-009",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/services", "AC-009");
      },
    },
    {
      id: "AC-012",
      writes: false,
      run: async (client) => {
        const states = await readStates(client, "AC-012");
        const firstAutomation = states.find((row) => row.entity_id.startsWith("automation.") && typeof row.attributes?.["id"] === "string");
        const automationId = typeof firstAutomation?.attributes?.["id"] === "string" ? firstAutomation.attributes["id"] : undefined;
        if (automationId !== undefined) {
          await expectOkRest(client, "GET", `/api/config/automation/config/${encodeURIComponent(automationId)}`, "AC-012");
          const traces = z.array(traceRecordSchema).safeParse(await client.ws("trace/list", { domain: "automation", item_id: automationId }));
          const firstTrace = traces.success ? traces.data[0] : undefined;
          if (firstTrace !== undefined) {
            await client.ws("trace/get", { domain: "automation", item_id: automationId, run_id: firstTrace.run_id });
          }
        }
        await expectAbsentRest(client, `/api/config/automation/config/ha_axi_missing_${runId}`, "AC-012", "unknown automation check");
      },
    },
    {
      id: "AC-014",
      writes: false,
      run: async (client) => {
        const states = await readStates(client, "AC-014");
        const firstScript = states.find((row) => row.entity_id.startsWith("script."));
        if (firstScript !== undefined) {
          const objectId = firstScript.entity_id.slice("script.".length);
          await expectOkRest(client, "GET", `/api/config/script/config/${encodeURIComponent(objectId)}`, "AC-014");
        }
      },
    },
    {
      id: "AC-015",
      writes: false,
      run: async (client) => {
        await readStates(client, "AC-015");
      },
    },
    {
      id: "AC-016",
      writes: false,
      run: async (client) => {
        await client.readRegistry("entity");
        await client.readRegistry("device");
        await client.readRegistry("area");
        await client.readRegistry("floor");
        await client.readRegistry("label");
      },
    },
    {
      id: "AC-019",
      writes: false,
      run: async (client) => {
        for (const helper of HELPER_TYPES) await client.ws(`${helper.type}/list`);
      },
    },
    {
      id: "AC-021",
      writes: false,
      run: async (client) => {
        await client.ws("lovelace/dashboards/list");
        await client.ws("lovelace/resources");
      },
    },
    {
      id: "AC-023",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/", "AC-023");
      },
    },
    {
      id: "AC-025",
      writes: false,
      run: async (client) => {
        await client.ws("get_config");
      },
    },
    {
      id: "AC-027",
      writes: false,
      run: async (client) => {
        await expectOkRest(client, "GET", "/api/config", "AC-027");
        await readStates(client, "AC-027");
        await client.ws("repairs/list_issues");
        await client.ws("system_log/list");
      },
    },
  ];

  const probeSensor = `sensor.ha_axi_probe_${runId}`;
  const probeScript = `ha_axi_probe_${runId}`;
  const probeAutomation = `ha_axi_probe_${runId}`;
  const probeScene = `ha_axi_probe_${runId}`;
  const probeLabelAc017 = `ha_axi_probe_label_${runId}`;
  const probeFloor = `ha_axi_probe_floor_${runId}`;
  const probeArea = `ha_axi_probe_area_${runId}`;
  const probeHelperP017e = `ha_axi_probe_p017e_${runId}`;
  const probeLabelP017e = `ha_axi_probe_p017e_label_${runId}`;
  const probeLabelP017d = `ha_axi_probe_p017d_${runId}`;
  const probeHelperAc010 = `ha_axi_probe_flag_${runId}`;
  const probeNotificationAc010 = `ha_axi_probe_${runId}`;
  const probeDashboardUrlPath = makeProbeDashboardUrlPath(runId);
  const probeLabelRaw = `ha_axi_probe_raw_${runId}`;

  const writeCases: readonly CommissioningCase[] = [
    {
      id: "AC-011",
      writes: true,
      targets: [restResourceTarget(`state:${probeSensor}`, `/api/states/${probeSensor}`)],
      run: async (client) => {
        const path = `/api/states/${probeSensor}`;
        const attemptMarker = makeAttemptMarker(runId);
        await expectAbsentRest(client, path, "AC-011", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let cleanedOwned = false;
        try {
          await expectOkRest(client, "POST", path, "AC-011", {
            state: "ok",
            attributes: { probe: runId, probe_attempt: attemptMarker },
          });
          await expectOkRest(client, "GET", path, "AC-011");
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            const cleaned = await cleanupRestResourceIfOwned(
              client,
              path,
              (record) => {
                const attrs = z.record(z.string(), z.unknown()).safeParse(record["attributes"]);
                return attrs.success && attrs.data["probe_attempt"] === attemptMarker;
              },
              "AC-011",
            );
            cleanedOwned = cleaned.owned;
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (cleanedOwned || primaryError === undefined) {
          await expectAbsentRest(client, path, "AC-011", "after delete");
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
      },
    },
    {
      id: "AC-028",
      writes: true,
      run: async (client) => {
        await expectOkRest(client, "POST", `/api/events/ha_axi_probe_${runId}`, "AC-028", { probe: runId });
      },
    },
    {
      id: "AC-029",
      writes: true,
      targets: [restResourceTarget(`script:${probeScript}`, `/api/config/script/config/${probeScript}`)],
      run: async (client) => {
        const path = `/api/config/script/config/${probeScript}`;
        const attemptMarker = makeAttemptMarker(runId);
        await expectAbsentRest(client, path, "AC-029", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let cleanedOwned = false;
        try {
          await expectOkRest(client, "POST", path, "AC-029", { alias: probeScript, description: attemptMarker, sequence: [] });
          await expectOkRest(client, "GET", path, "AC-029");
          await expectOkRest(client, "POST", path, "AC-029", {
            alias: `${probeScript} updated`,
            description: attemptMarker,
            sequence: [],
          });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            const cleaned = await cleanupRestResourceIfOwned(
              client,
              path,
              (record) => record["description"] === attemptMarker,
              "AC-029",
            );
            cleanedOwned = cleaned.owned;
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (cleanedOwned || primaryError === undefined) {
          await expectAbsentRest(client, path, "AC-029", "after delete");
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
      },
    },
    {
      id: "AC-013",
      writes: true,
      targets: [restResourceTarget(`automation:${probeAutomation}`, `/api/config/automation/config/${probeAutomation}`)],
      run: async (client) => {
        const path = `/api/config/automation/config/${probeAutomation}`;
        await verifyStoredConfigIdsFromBackup(client, config, "automation", "AC-013");
        await assertAllStoredConfigsHaveIds(client, "automation", "AC-013");
        await expectAbsentRest(client, path, "AC-013", "before create");
        const attemptMarker = makeAttemptMarker(runId);
        const initialBody = JSON.stringify({
          alias: probeAutomation,
          description: attemptMarker,
          triggers: [],
          conditions: [],
          actions: [],
        });
        const updatedBody = JSON.stringify({
          alias: `${probeAutomation} updated`,
          description: attemptMarker,
          triggers: [],
          conditions: [],
          actions: [],
        });
        const staleUpdateBody = JSON.stringify({
          alias: `${probeAutomation} stale`,
          description: attemptMarker,
          triggers: [],
          conditions: [],
          actions: [],
        });

        const createConfirm = await axiPreview(client, ["automations", "create", probeAutomation, "--stdin"], "AC-013", initialBody);

        let deleted = false;
        let cleanedOwned = false;
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        try {
          await axiExecuteVerified(client, ["automations", "create", probeAutomation, "--stdin"], createConfirm, "AC-013", initialBody);
          await axiExpectError(client, ["automations", "create", probeAutomation, "--stdin"], "ALREADY_EXISTS", "AC-013", initialBody);

          const staleConfirm = await axiPreview(client, ["automations", "update", probeAutomation, "--stdin"], "AC-013", staleUpdateBody);
          const updateConfirm = await axiPreview(client, ["automations", "update", probeAutomation, "--stdin"], "AC-013", updatedBody);
          await axiExecuteVerified(client, ["automations", "update", probeAutomation, "--stdin"], updateConfirm, "AC-013", updatedBody);
          await axiExpectError(
            client,
            ["automations", "update", probeAutomation, "--stdin", "--execute", "--confirm", staleConfirm],
            "CONFIRMATION_MISMATCH",
            "AC-013",
            staleUpdateBody,
          );

          const deleteConfirm = await axiPreview(client, ["automations", "delete", probeAutomation], "AC-013");
          await axiExecuteVerified(client, ["automations", "delete", probeAutomation], deleteConfirm, "AC-013");
          deleted = true;
          await axiExpectError(client, ["automations", "get", probeAutomation], "NOT_FOUND", "AC-013");
        } catch (error) {
          primaryError = toError(error);
        } finally {
          if (!deleted) {
            try {
              const cleaned = await cleanupRestResourceIfOwned(
                client,
                path,
                (record) => record["description"] === attemptMarker,
                "AC-013",
              );
              cleanedOwned = cleaned.owned;
            } catch (error) {
              cleanupError = toError(error);
            }
          }
        }
        if (cleanedOwned || primaryError === undefined) {
          await expectAbsentRest(client, path, "AC-013", "after delete");
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
      },
    },
    {
      id: "AC-017",
      writes: true,
      targets: [registryNameTarget("label", probeLabelAc017)],
      run: async (client) => {
        const attemptLabel = `${probeLabelAc017}_${makeAttemptNonce()}`;
        await expectRegistryNameAbsent(client, "label", probeLabelAc017, "AC-017", "before create");
        await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-017", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let createdId: string | undefined;
        try {
          const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: attemptLabel }));
          createdId = created.label_id;
          await client.ws("config/label_registry/update", { label_id: created.label_id, description: "probe" });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            await cleanupRegistryByExactName(client, "label", attemptLabel);
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
        await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-017", "after delete", createdId);
      },
    },
    {
      id: "AC-018",
      writes: true,
      deviceRegistryUpdate: deviceUpdateConfig,
      targets: [
        registryNameTarget("floor", probeFloor),
        registryNameTarget("area", probeArea),
        helperTarget("input_boolean", [probeHelperP017e]),
        { kind: "entity", id: `input_boolean.${probeHelperP017e}` },
        { kind: "entity", id: `input_boolean.${probeHelperP017e}_renamed` },
        registryNameTarget("label", probeLabelP017e),
        registryNameTarget("label", probeLabelP017d),
      ],
      run: async (client, context) => {
        const attemptNonce = makeAttemptNonce();
        const attemptFloor = `${probeFloor}_${attemptNonce}`;
        const attemptArea = `${probeArea}_${attemptNonce}`;
        await expectRegistryNameAbsent(client, "floor", probeFloor, "AC-018", "before create");
        await expectRegistryNameAbsent(client, "floor", attemptFloor, "AC-018", "before create");
        await expectRegistryNameAbsent(client, "area", probeArea, "AC-018", "before create");
        await expectRegistryNameAbsent(client, "area", attemptArea, "AC-018", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let floorId: string | undefined;
        let areaId: string | undefined;
        try {
          const floor = floorCreateSchema.parse(await client.ws("config/floor_registry/create", { name: attemptFloor }));
          floorId = floor.floor_id;
          await client.ws("config/floor_registry/update", { floor_id: floor.floor_id, level: 9 });
          const area = areaCreateSchema.parse(await client.ws("config/area_registry/create", { name: attemptArea, floor_id: floor.floor_id }));
          areaId = area.area_id;
          await client.ws("config/area_registry/update", { area_id: area.area_id, icon: "mdi:flask" });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            await cleanupRegistryByExactName(client, "area", attemptArea);
          } catch (error) {
            cleanupError = toError(error);
          }
          try {
            await cleanupRegistryByExactName(client, "floor", attemptFloor);
          } catch (error) {
            if (cleanupError === undefined) cleanupError = toError(error);
          }
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
        await expectRegistryNameAbsent(client, "area", attemptArea, "AC-018", "after delete", areaId);
        await expectRegistryNameAbsent(client, "floor", attemptFloor, "AC-018", "after delete", floorId);

        await runEntityRegistryProbe(client, probeHelperP017e, probeLabelP017e);
        await runDeviceLabelProbe(client, context.disposableDeviceId, probeLabelP017d);
      },
    },
    {
      id: "P-017D",
      writes: true,
      deviceRegistryUpdate: deviceUpdateConfig,
      targets: [registryNameTarget("label", probeLabelP017d)],
      run: async (client, context) => {
        await runDeviceLabelProbe(client, context.disposableDeviceId, probeLabelP017d);
      },
    },
    {
      id: "AC-010",
      writes: true,
      targets: [helperTarget("input_boolean", [probeHelperAc010])],
      run: async (client) => {
        const attemptNonce = makeAttemptNonce();
        const attemptHelperName = `${probeHelperAc010}_${attemptNonce}`;
        const attemptMarker = makeAttemptMarker(runId);
        await expectHelperIdentitiesAbsent(client, "input_boolean", [probeHelperAc010, attemptHelperName], "AC-010", "before create");
        const existingNotifications = await client.readNotifications();
        if (existingNotifications.some((entry) => entry["notification_id"] === probeNotificationAc010)) {
          throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `AC-010 probe notification ${probeNotificationAc010} already exists before creation`);
        }

        let helperId: string | undefined;
        let resolvedEntityId: string | undefined;
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let cleanedHelperIds: readonly string[] = [];
        try {
          const helper = helperCreateSchema.parse(await client.ws("input_boolean/create", { name: attemptHelperName }));
          helperId = helper.id;
          resolvedEntityId = await resolveHelperEntityId(client, "input_boolean", helper.id, "AC-010");

          const statesBefore = await readStates(client, "AC-010");
          const beforeState = statesBefore.find((row) => row.entity_id === resolvedEntityId)?.state;
          if (beforeState !== "on" && beforeState !== "off") {
            throw new CommissioningError(
              "UPSTREAM_ERROR",
              `AC-010 expected ${resolvedEntityId} initial state on/off before toggle, got ${beforeState ?? "(missing)"}`,
            );
          }
          const expectedAfter = beforeState === "off" ? "on" : "off";
          await expectOkRest(client, "POST", "/api/services/input_boolean/toggle", "AC-010", { entity_id: resolvedEntityId });
          const statesAfter = await readStates(client, "AC-010");
          const afterState = statesAfter.find((row) => row.entity_id === resolvedEntityId)?.state;
          if (afterState !== expectedAfter) {
            throw new CommissioningError(
              "UPSTREAM_ERROR",
              `AC-010 input_boolean.toggle on ${resolvedEntityId} did not change state from ${beforeState} to ${expectedAfter} (got ${afterState ?? "(missing)"})`,
            );
          }

          let notifPrimaryError: Error | undefined;
          let notifCleanupError: Error | undefined;
          try {
            await expectOkRest(client, "POST", "/api/services/persistent_notification/create", "AC-010", {
              notification_id: probeNotificationAc010,
              title: "Probe",
              message: attemptMarker,
            });
            await expectOkRest(client, "POST", "/api/services/persistent_notification/dismiss", "AC-010", {
              notification_id: probeNotificationAc010,
            });
          } catch (error) {
            notifPrimaryError = toError(error);
          } finally {
            try {
              const afterNotifs = await client.readNotifications();
              const ownedNotif = afterNotifs.find(
                (entry) => entry["notification_id"] === probeNotificationAc010 && entry["message"] === attemptMarker,
              );
              if (ownedNotif !== undefined) {
                await expectOkRest(client, "POST", "/api/services/persistent_notification/dismiss", "AC-010", {
                  notification_id: probeNotificationAc010,
                });
                const verifiedNotifs = await client.readNotifications();
                if (verifiedNotifs.some((entry) => entry["notification_id"] === probeNotificationAc010 && entry["message"] === attemptMarker)) {
                  notifCleanupError = new CommissioningError(
                    "UNEXPECTED_STATE_CHANGE",
                    `AC-010 probe notification ${probeNotificationAc010} remained present after cleanup dismiss`,
                  );
                }
              }
            } catch (error) {
              notifCleanupError = toError(error);
            }
          }
          if (notifPrimaryError !== undefined) throw notifPrimaryError;
          if (notifCleanupError !== undefined) throw notifCleanupError;
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            cleanedHelperIds = await cleanupHelperByExactNames(client, "input_boolean", [attemptHelperName]);
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        const effectiveHelperId = helperId ?? cleanedHelperIds[0];
        if (cleanedHelperIds.length > 0 || primaryError === undefined) {
          await expectHelperIdentitiesAbsent(client, "input_boolean", [probeHelperAc010, attemptHelperName], "AC-010", "after delete", {
            ...(effectiveHelperId === undefined ? {} : { id: effectiveHelperId }),
            extraEntityIds: resolvedEntityId === undefined ? [] : [resolvedEntityId],
          });
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
      },
    },
    {
      id: "AC-020",
      writes: true,
      targets: HELPER_TYPES.map((helper) => {
        const name = `ha_axi_probe_${helper.type}_${runId}`;
        return helperTarget(helper.type, [name, `${name} updated`]);
      }),
      run: async (client) => {
        for (const helper of HELPER_TYPES) {
          const baseName = `ha_axi_probe_${helper.type}_${runId}`;
          const baseUpdatedName = `${baseName} updated`;
          const attemptName = `${baseName}_${makeAttemptNonce()}`;
          const attemptUpdatedName = `${attemptName} updated`;
          const allNames = [baseName, baseUpdatedName, attemptName, attemptUpdatedName];
          await expectHelperIdentitiesAbsent(client, helper.type, allNames, "AC-020", "before create");
          const createBody = JSON.stringify(helper.create(attemptName));
          const createConfirm = await axiPreview(client, ["helpers", "create", helper.type, "--stdin"], "AC-020", createBody);

          let deleted = false;
          let createdId: string | undefined;
          let resolvedEntityId: string | undefined;
          let postUpdateEntityId: string | undefined;
          let primaryError: Error | undefined;
          let cleanupError: Error | undefined;
          try {
            const createdOut = await axiExecuteVerified(client, ["helpers", "create", helper.type, "--stdin"], createConfirm, "AC-020", createBody);
            const detailId = createdOut.details?.["id"];
            if (typeof detailId === "string" && detailId.length > 0) {
              createdId = detailId;
            } else {
              const rows = recordArraySchema.parse(await client.ws(`${helper.type}/list`));
              const found = rows.find((row) => helperMatches(row, [attemptName]));
              if (typeof found?.["id"] === "string") createdId = found["id"];
            }
            if (createdId === undefined) {
              throw new CommissioningError("UPSTREAM_ERROR", `AC-020 could not determine created ${helper.type} id for ${attemptName}`);
            }
            resolvedEntityId = await resolveHelperEntityId(client, helper.type, createdId, "AC-020");

            const updateBody = JSON.stringify({ name: attemptUpdatedName });
            const updateArgs = ["helpers", "update", helper.type, createdId, "--stdin", "--clear-icon"];
            const updateConfirm = await axiPreview(client, updateArgs, "AC-020", updateBody);
            await axiExecuteVerified(client, updateArgs, updateConfirm, "AC-020", updateBody);
            await assertHelperUpdateReadback(client, helper.type, createdId, attemptUpdatedName, helper.preserved, "AC-020");
            const postUpdateRows = await client.readRegistry("entity");
            const postUpdateMatch = postUpdateRows.find((row) => row["platform"] === helper.type && row["unique_id"] === createdId);
            if (typeof postUpdateMatch?.["entity_id"] === "string") postUpdateEntityId = postUpdateMatch["entity_id"];

            const deleteArgs = ["helpers", "delete", helper.type, createdId];
            const deleteConfirm = await axiPreview(client, deleteArgs, "AC-020");
            await axiExecuteVerified(client, deleteArgs, deleteConfirm, "AC-020");
            deleted = true;
          } catch (error) {
            primaryError = toError(error);
          } finally {
            if (!deleted) {
              try {
                await cleanupHelperByExactNames(client, helper.type, [attemptName, attemptUpdatedName]);
              } catch (error) {
                cleanupError = toError(error);
              }
            }
          }
          if (primaryError !== undefined) throw primaryError;
          if (cleanupError !== undefined) throw cleanupError;
          const observedEntityIds = [resolvedEntityId, postUpdateEntityId].filter((value): value is string => value !== undefined);
          await expectHelperIdentitiesAbsent(client, helper.type, allNames, "AC-020", "after delete", {
            ...(createdId === undefined ? {} : { id: createdId }),
            extraEntityIds: observedEntityIds,
          });
        }
      },
    },
    {
      id: "AC-022",
      writes: true,
      targets: [dashboardTarget(probeDashboardUrlPath)],
      run: async (client) => {
        await expectDashboardAbsent(client, probeDashboardUrlPath, "AC-022", "before create");
        const attemptMarker = makeAttemptMarker(runId);
        const createBody = JSON.stringify({
          url_path: probeDashboardUrlPath,
          title: `Probe ${runId} ${attemptMarker}`,
          require_admin: true,
          show_in_sidebar: false,
        });
        const updateBody = JSON.stringify({ title: `Probe ${runId} updated ${attemptMarker}` });
        const viewsBody = JSON.stringify({ views: [{ title: "Probe", cards: [] }] });
        const strategyBody = JSON.stringify({ strategy: { type: "original-states" } });
        const nextStrategyBody = JSON.stringify({ strategy: { type: "map" } });
        const replacedViewsBody = JSON.stringify({ views: [{ title: "Probe replaced", cards: [] }] });

        const createConfirm = await axiPreview(client, ["dashboards", "create", "--stdin"], "AC-022", createBody);

        let deleted = false;
        let createdId = canonicalDashboardId(probeDashboardUrlPath);
        let createdUrlPath = probeDashboardUrlPath;
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        try {
          const createdOut = await axiExecuteVerified(client, ["dashboards", "create", "--stdin"], createConfirm, "AC-022", createBody);
          if (typeof createdOut.details?.["dashboard_id"] === "string") createdId = createdOut.details["dashboard_id"];
          if (typeof createdOut.details?.["url_path"] === "string") createdUrlPath = createdOut.details["url_path"];

          const updateConfirm = await axiPreview(client, ["dashboards", "update", "--url-path", createdUrlPath, "--stdin"], "AC-022", updateBody);
          await axiExecuteVerified(client, ["dashboards", "update", "--url-path", createdUrlPath, "--stdin"], updateConfirm, "AC-022", updateBody);

          const saveViewsConfirm = await axiPreview(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], "AC-022", viewsBody);
          await axiExecuteVerified(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], saveViewsConfirm, "AC-022", viewsBody);

          const saveStrategyConfirm = await axiPreview(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], "AC-022", strategyBody);
          await axiExecuteVerified(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], saveStrategyConfirm, "AC-022", strategyBody);

          await axiExpectError(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"],
            "STRATEGY_OVERWRITE_REFUSED",
            "AC-022",
            replacedViewsBody,
          );

          const staleConfirm = await axiPreview(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy"],
            "AC-022",
            replacedViewsBody,
          );
          const swapStrategyConfirm = await axiPreview(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy"],
            "AC-022",
            nextStrategyBody,
          );
          await axiExecuteVerified(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy"],
            swapStrategyConfirm,
            "AC-022",
            nextStrategyBody,
          );
          await axiExpectError(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy", "--execute", "--confirm", staleConfirm],
            "CONFIRMATION_MISMATCH",
            "AC-022",
            replacedViewsBody,
          );

          const replaceConfirm = await axiPreview(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy"],
            "AC-022",
            replacedViewsBody,
          );
          await axiExecuteVerified(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy"],
            replaceConfirm,
            "AC-022",
            replacedViewsBody,
          );

          const getResult = await client.runAxi(["dashboards", "get", "--url-path", createdUrlPath]);
          if (getResult.code !== 0) {
            throw new CommissioningError("UPSTREAM_ERROR", `AC-022 dashboards get failed: ${getResult.stdout.trim()} ${getResult.stderr.trim()}`);
          }
          const parsedGet = axiDashboardGetSchema.safeParse(decodeAxiOutput(getResult.stdout, "AC-022", "dashboards get"));
          if (!parsedGet.success || parsedGet.data.kind !== "views") {
            throw new CommissioningError("UPSTREAM_ERROR", "AC-022 dashboards get did not read back views config after replacement");
          }

          const deleteConfirm = await axiPreview(client, ["dashboards", "delete", "--url-path", createdUrlPath], "AC-022");
          await axiExecuteVerified(client, ["dashboards", "delete", "--url-path", createdUrlPath], deleteConfirm, "AC-022");
          deleted = true;
        } catch (error) {
          primaryError = toError(error);
        } finally {
          if (!deleted) {
            try {
              const rows = recordArraySchema.parse(await client.ws("lovelace/dashboards/list"));
              const owned = rows.find(
                (row) =>
                  matchesDashboardRow(row, probeDashboardUrlPath, createdId, createdUrlPath) &&
                  typeof row["title"] === "string" &&
                  row["title"].includes(attemptMarker),
              );
              const targetId = typeof owned?.["id"] === "string" ? owned["id"] : undefined;
              if (targetId !== undefined) {
                await client.ws("lovelace/dashboards/delete", { dashboard_id: targetId });
              }
            } catch (error) {
              cleanupError = toError(error);
            }
          }
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
        await expectDashboardAbsent(client, probeDashboardUrlPath, "AC-022", "after delete", createdId, createdUrlPath);
      },
    },
    {
      id: "AC-030",
      writes: true,
      targets: [restResourceTarget(`scene:${probeScene}`, `/api/config/scene/config/${probeScene}`)],
      run: async (client) => {
        const path = `/api/config/scene/config/${probeScene}`;
        await verifyStoredConfigIdsFromBackup(client, config, "scene", "AC-030");
        await assertAllStoredConfigsHaveIds(client, "scene", "AC-030");
        await expectAbsentRest(client, path, "AC-030", "before create");
        const attemptMarker = makeAttemptMarker(runId);
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let cleanedOwned = false;
        try {
          await expectOkRest(client, "POST", path, "AC-030", { name: `${probeScene} ${attemptMarker}`, entities: {} });
          await expectOkRest(client, "GET", path, "AC-030");
          await expectOkRest(client, "POST", path, "AC-030", { name: `${probeScene} updated ${attemptMarker}`, entities: {} });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            const cleaned = await cleanupRestResourceIfOwned(
              client,
              path,
              (record) => typeof record["name"] === "string" && record["name"].includes(attemptMarker),
              "AC-030",
            );
            cleanedOwned = cleaned.owned;
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (cleanedOwned || primaryError === undefined) {
          await expectAbsentRest(client, path, "AC-030", "after delete");
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
      },
    },
    {
      id: "AC-024",
      writes: true,
      run: async (client) => {
        await axiExpectError(
          client,
          ["api", "POST", `/api/events/ha_axi_probe_raw_${runId}`, "--stdin"],
          "WRITE_DISABLED",
          "AC-024",
          JSON.stringify({ probe: runId }),
          { readOnly: true },
        );
        await expectOkRest(client, "POST", `/api/events/ha_axi_probe_raw_${runId}`, "AC-024", { probe: runId });
      },
    },
    {
      id: "AC-025W",
      writes: true,
      targets: [registryNameTarget("label", probeLabelRaw)],
      run: async (client) => {
        const attemptLabel = `${probeLabelRaw}_${makeAttemptNonce()}`;
        await axiExpectError(
          client,
          ["ws", "config/label_registry/create", "--stdin"],
          "WRITE_DISABLED",
          "AC-025W",
          JSON.stringify({ name: attemptLabel }),
          { readOnly: true },
        );
        await expectRegistryNameAbsent(client, "label", probeLabelRaw, "AC-025W", "before create");
        await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-025W", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let createdId: string | undefined;
        try {
          const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: attemptLabel }));
          createdId = created.label_id;
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            await cleanupRegistryByExactName(client, "label", attemptLabel);
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (primaryError !== undefined) throw primaryError;
        if (cleanupError !== undefined) throw cleanupError;
        await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-025W", "after delete", createdId);
      },
    },
  ];

  const wantAll = config.cases === undefined;
  if (wantAll) {
    return config.allowWrites ? [...readCases, ...writeCases.filter((item) => item.id !== "P-017D")] : readCases;
  }
  return [...readCases, ...writeCases];
}

function parseCliArgs(argv: readonly string[]): { readonly configPath: string; readonly cases?: readonly string[] } {
  let configPath: string | undefined;
  let cases: readonly string[] | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") {
      configPath = argv[i + 1];
      i += 1;
    } else if (arg === "--cases") {
      const raw = argv[i + 1] ?? "";
      cases = raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
      i += 1;
    } else {
      throw new CommissioningError("INVALID_CONFIG", `Unknown argument: ${arg ?? ""}`);
    }
  }
  if (configPath === undefined || configPath.trim().length === 0) {
    throw new CommissioningError("INVALID_CONFIG", "Pass --config <path> with a live commissioning configuration JSON file");
  }
  return cases === undefined ? { configPath } : { configPath, cases };
}

export async function runLiveCommissioningCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const args = parseCliArgs(argv);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(args.configPath, "utf8"));
    } catch {
      throw new CommissioningError("INVALID_CONFIG", `Could not read JSON config from ${args.configPath}`);
    }
    const parsed = commissioningConfigSchema.safeParse(rawJson);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new CommissioningError("INVALID_CONFIG", `Invalid commissioning config: ${issue?.message ?? "schema mismatch"}`);
    }
    const config: CommissioningConfig = args.cases === undefined ? parsed.data : { ...parsed.data, cases: [...args.cases] };
    const token = resolveConfiguredToken(config, env);
    const cases = buildS8Cases(config);
    const summary = await runCommissioning({ config, token, cases });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CommissioningError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`UPSTREAM_ERROR: ${message}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  process.exitCode = await runLiveCommissioningCli(process.argv.slice(2));
}
