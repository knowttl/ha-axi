import { z } from "zod";
import {
  verifyStoredConfigByteIdentical,
  verifyStoredConfigIdsFromBackup,
  type BackupStoredConfigSnapshot,
} from "./backup-config.ts";
import {
  CommissioningError,
  defaultDisposableDeviceId,
  type CommissioningCase,
  type CommissioningConfig,
} from "./harness.ts";
import {
  HELPER_TYPES,
  areaCreateSchema,
  assertAllStoredConfigsHaveIds,
  assertDashboardOwned,
  assertEventHasNoListeners,
  assertHelperOwned,
  assertHelperUpdateReadback,
  assertNotificationOwned,
  assertRegistryOwned,
  assertRestResourceOwned,
  axiDashboardGetSchema,
  axiExecuteVerified,
  axiExpectError,
  axiPreview,
  canonicalDashboardId,
  cleanupHelperByExactNames,
  cleanupRegistryByExactName,
  cleanupRestResourceIfOwned,
  combineCaseErrors,
  dashboardPrefixTarget,
  decodeAxiOutput,
  expectAbsentRest,
  expectDashboardAbsent,
  expectEntityAbsent,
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
  slugifyObjectId,
  toError,
  waitForAbsent,
} from "./probes.ts";

function requireBackupFiles(files: ReadonlyMap<string, string> | undefined, caseId: string): ReadonlyMap<string, string> {
  if (files === undefined) {
    throw new CommissioningError("INVALID_CONFIG", `Refused ${caseId}: harness pre-write backup files are unavailable`);
  }
  return files;
}

export function buildS8WriteCases(config: CommissioningConfig, runId: string): readonly CommissioningCase[] {
  const selectedDisposableDevice = defaultDisposableDeviceId(config);
  const deviceUpdateConfig = {
    probeId: "P-017D",
    ...(selectedDisposableDevice === undefined ? {} : { deviceId: selectedDisposableDevice }),
  };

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

  return [
    {
      id: "AC-011",
      writes: true,
      targets: [restResourceTarget(`state:${probeSensor}`, `/api/states/${probeSensor}`)],
      run: async (client, context) => {
        const attemptSensor = `${probeSensor}_${makeAttemptNonce()}`;
        const path = `/api/states/${attemptSensor}`;
        const attemptMarker = makeAttemptMarker(runId);
        const isOwned = (record: Readonly<Record<string, unknown>>): boolean => {
          const attrs = z.record(z.string(), z.unknown()).safeParse(record["attributes"]);
          return attrs.success && attrs.data["probe_attempt"] === attemptMarker;
        };
        await expectAbsentRest(client, path, "AC-011", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        let foreignPresent = false;
        try {
          await expectOkRest(client, "POST", path, "AC-011", {
            state: "ok",
            attributes: { probe: runId, probe_attempt: attemptMarker },
          });
          await assertRestResourceOwned(client, path, isOwned, "AC-011", "readback");
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            const cleaned = await cleanupRestResourceIfOwned(client, path, isOwned, "AC-011", {
              retryTransient404: primaryError !== undefined,
            });
            foreignPresent = cleaned.foreignPresent;
            if (foreignPresent) {
              cleanupError = new CommissioningError(
                "UNEXPECTED_STATE_CHANGE",
                `AC-011 cleanup unresolved: foreign object at ${path} is missing or has wrong ownership marker`,
              );
            }
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (!foreignPresent && cleanupError === undefined) {
          try {
            await waitForAbsent(
              async () => {
                await expectAbsentRest(client, path, "AC-011", "after delete");
              },
              "AC-011",
              { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs },
            );
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-011", primaryError, cleanupError, verifyError);
      },
    },
    {
      id: "AC-028",
      writes: true,
      run: async (client) => {
        const eventType = `ha_axi_probe_${runId}`;
        await assertEventHasNoListeners(client, eventType, "AC-028");
        await expectOkRest(client, "POST", `/api/events/${eventType}`, "AC-028", { probe: runId });
      },
    },
    {
      id: "AC-029",
      writes: true,
      yamlBacked: true,
      targets: [restResourceTarget(`script:${probeScript}`, `/api/config/script/config/${probeScript}`)],
      run: async (client, context) => {
        const backupFiles = requireBackupFiles(context.backupFiles, "AC-029");
        const backupSnapshot: BackupStoredConfigSnapshot = await verifyStoredConfigIdsFromBackup(
          client,
          backupFiles,
          "script",
          "AC-029",
          context.pythonBin,
        );
        const attemptScript = `${probeScript}_${makeAttemptNonce()}`;
        const path = `/api/config/script/config/${attemptScript}`;
        const attemptMarker = makeAttemptMarker(runId);
        const isOwned = (record: Readonly<Record<string, unknown>>): boolean => record["description"] === attemptMarker;
        await expectAbsentRest(client, path, "AC-029", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        let foreignPresent = false;
        try {
          await expectOkRest(client, "POST", path, "AC-029", { alias: attemptScript, description: attemptMarker, sequence: [] });
          await assertRestResourceOwned(client, path, isOwned, "AC-029", "update");
          await expectOkRest(client, "POST", path, "AC-029", {
            alias: `${attemptScript} updated`,
            description: attemptMarker,
            sequence: [],
          });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            const cleaned = await cleanupRestResourceIfOwned(client, path, isOwned, "AC-029", {
              retryTransient404: primaryError !== undefined,
            });
            foreignPresent = cleaned.foreignPresent;
            if (foreignPresent) {
              cleanupError = new CommissioningError(
                "UNEXPECTED_STATE_CHANGE",
                `AC-029 cleanup unresolved: foreign object at ${path} is missing or has wrong ownership marker`,
              );
            }
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (!foreignPresent && cleanupError === undefined) {
          try {
            await waitForAbsent(
              async () => {
                await expectAbsentRest(client, path, "AC-029", "after delete");
                await expectEntityAbsent(client, [`script.${attemptScript}`], "AC-029", "after delete", {
                  domain: "script",
                  platform: "script",
                  uniqueIds: [attemptScript],
                });
              },
              "AC-029",
              { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs },
            );
            await verifyStoredConfigByteIdentical(client, backupSnapshot, "AC-029", "after delete", context.pythonBin);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-029", primaryError, cleanupError, verifyError);
      },
    },
    {
      id: "AC-013",
      writes: true,
      yamlBacked: true,
      targets: [restResourceTarget(`automation:${probeAutomation}`, `/api/config/automation/config/${probeAutomation}`)],
      run: async (client, context) => {
        const backupFiles = requireBackupFiles(context.backupFiles, "AC-013");
        const backupSnapshot: BackupStoredConfigSnapshot = await verifyStoredConfigIdsFromBackup(
          client,
          backupFiles,
          "automation",
          "AC-013",
          context.pythonBin,
        );
        await assertAllStoredConfigsHaveIds(client, "automation", "AC-013");
        const attemptAutomation = `${probeAutomation}_${makeAttemptNonce()}`;
        const path = `/api/config/automation/config/${attemptAutomation}`;
        const attemptMarker = makeAttemptMarker(runId);
        const isOwned = (record: Readonly<Record<string, unknown>>): boolean => record["description"] === attemptMarker;
        await expectAbsentRest(client, path, "AC-013", "before create");
        const initialBody = JSON.stringify({
          alias: attemptAutomation,
          description: attemptMarker,
          triggers: [],
          conditions: [],
          actions: [],
        });
        const updatedBody = JSON.stringify({
          alias: `${attemptAutomation} updated`,
          description: attemptMarker,
          triggers: [],
          conditions: [],
          actions: [],
        });
        const staleUpdateBody = JSON.stringify({
          alias: `${attemptAutomation} stale`,
          description: attemptMarker,
          triggers: [],
          conditions: [],
          actions: [],
        });

        const createConfirm = await axiPreview(client, ["automations", "create", attemptAutomation, "--stdin"], "AC-013", initialBody);

        let deleted = false;
        let foreignPresent = false;
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        try {
          await axiExecuteVerified(client, ["automations", "create", attemptAutomation, "--stdin"], createConfirm, "AC-013", initialBody);
          await axiExpectError(client, ["automations", "create", attemptAutomation, "--stdin"], "ALREADY_EXISTS", "AC-013", initialBody);

          await assertRestResourceOwned(client, path, isOwned, "AC-013", "update preview");
          const staleConfirm = await axiPreview(client, ["automations", "update", attemptAutomation, "--stdin"], "AC-013", staleUpdateBody);
          const updateConfirm = await axiPreview(client, ["automations", "update", attemptAutomation, "--stdin"], "AC-013", updatedBody);
          await assertRestResourceOwned(client, path, isOwned, "AC-013", "update execute");
          await axiExecuteVerified(client, ["automations", "update", attemptAutomation, "--stdin"], updateConfirm, "AC-013", updatedBody);
          await axiExpectError(
            client,
            ["automations", "update", attemptAutomation, "--stdin", "--execute", "--confirm", staleConfirm],
            "CONFIRMATION_MISMATCH",
            "AC-013",
            staleUpdateBody,
          );

          await assertRestResourceOwned(client, path, isOwned, "AC-013", "delete preview");
          const deleteConfirm = await axiPreview(client, ["automations", "delete", attemptAutomation], "AC-013");
          await assertRestResourceOwned(client, path, isOwned, "AC-013", "delete execute");
          await axiExecuteVerified(client, ["automations", "delete", attemptAutomation], deleteConfirm, "AC-013");
          deleted = true;
          await axiExpectError(client, ["automations", "get", attemptAutomation], "NOT_FOUND", "AC-013");
        } catch (error) {
          primaryError = toError(error);
        } finally {
          if (!deleted) {
            try {
              const cleaned = await cleanupRestResourceIfOwned(client, path, isOwned, "AC-013", {
                retryTransient404: primaryError !== undefined,
              });
              foreignPresent = cleaned.foreignPresent;
              if (foreignPresent) {
                cleanupError = new CommissioningError(
                  "UNEXPECTED_STATE_CHANGE",
                  `AC-013 cleanup unresolved: foreign object at ${path} is missing or has wrong ownership marker`,
                );
              }
            } catch (error) {
              cleanupError = toError(error);
            }
          }
        }
        if (!foreignPresent && cleanupError === undefined) {
          try {
            await waitForAbsent(
              async () => {
                await expectAbsentRest(client, path, "AC-013", "after delete");
                await expectEntityAbsent(
                  client,
                  [`automation.${slugifyObjectId(attemptAutomation)}`, `automation.${slugifyObjectId(`${attemptAutomation} updated`)}`],
                  "AC-013",
                  "after delete",
                  { domain: "automation", platform: "automation", uniqueIds: [attemptAutomation] },
                  { domain: "automation", id: attemptAutomation },
                );
              },
              "AC-013",
              { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs },
            );
            await verifyStoredConfigByteIdentical(client, backupSnapshot, "AC-013", "after delete", context.pythonBin);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-013", primaryError, cleanupError, verifyError);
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
        let verifyError: Error | undefined;
        let createdId: string | undefined;
        try {
          const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: attemptLabel }));
          createdId = created.label_id;
          await assertRegistryOwned(client, "label", created.label_id, attemptLabel, "AC-017", "update");
          await client.ws("config/label_registry/update", { label_id: created.label_id, description: "probe" });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            await cleanupRegistryByExactName(client, "label", attemptLabel, createdId);
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (cleanupError === undefined) {
          try {
            await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-017", "after delete", createdId);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-017", primaryError, cleanupError, verifyError);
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
        let verifyError: Error | undefined;
        let floorId: string | undefined;
        let areaId: string | undefined;
        try {
          const floor = floorCreateSchema.parse(await client.ws("config/floor_registry/create", { name: attemptFloor }));
          floorId = floor.floor_id;
          await assertRegistryOwned(client, "floor", floor.floor_id, attemptFloor, "AC-018", "update");
          await client.ws("config/floor_registry/update", { floor_id: floor.floor_id, level: 9 });
          const area = areaCreateSchema.parse(await client.ws("config/area_registry/create", { name: attemptArea, floor_id: floor.floor_id }));
          areaId = area.area_id;
          await assertRegistryOwned(client, "area", area.area_id, attemptArea, "AC-018", "update");
          await client.ws("config/area_registry/update", { area_id: area.area_id, icon: "mdi:flask" });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            await cleanupRegistryByExactName(client, "area", attemptArea, areaId);
          } catch (error) {
            cleanupError = toError(error);
          }
          try {
            await cleanupRegistryByExactName(client, "floor", attemptFloor, floorId);
          } catch (error) {
            if (cleanupError === undefined) cleanupError = toError(error);
          }
        }
        if (cleanupError === undefined) {
          try {
            await expectRegistryNameAbsent(client, "area", attemptArea, "AC-018", "after delete", areaId);
            await expectRegistryNameAbsent(client, "floor", attemptFloor, "AC-018", "after delete", floorId);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-018", primaryError, cleanupError, verifyError);

        await runEntityRegistryProbe(client, probeHelperP017e, probeLabelP017e, {
          waitMs: context.postCleanupWaitMs,
          pollMs: context.postCleanupPollMs,
        });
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
      run: async (client, context) => {
        const attemptNonce = makeAttemptNonce();
        const attemptHelperName = `${probeHelperAc010}_${attemptNonce}`;
        const attemptNotificationId = `${probeNotificationAc010}_${attemptNonce}`;
        const attemptMarker = makeAttemptMarker(runId);
        await expectHelperIdentitiesAbsent(client, "input_boolean", [probeHelperAc010, attemptHelperName], "AC-010", "before create");
        const existingNotifications = await client.readNotifications();
        if (
          existingNotifications.some(
            (entry) => entry["notification_id"] === probeNotificationAc010 || entry["notification_id"] === attemptNotificationId,
          )
        ) {
          throw new CommissioningError("UNEXPECTED_STATE_CHANGE", `AC-010 probe notification ${probeNotificationAc010} already exists before creation`);
        }

        let helperId: string | undefined;
        let resolvedEntityId: string | undefined;
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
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
              notification_id: attemptNotificationId,
              title: "Probe",
              message: attemptMarker,
            });
            await assertNotificationOwned(client, attemptNotificationId, attemptMarker, "AC-010", "dismiss");
            await expectOkRest(client, "POST", "/api/services/persistent_notification/dismiss", "AC-010", {
              notification_id: attemptNotificationId,
            });
          } catch (error) {
            notifPrimaryError = toError(error);
          } finally {
            try {
              const afterNotifs = await client.readNotifications();
              const matchingNotif = afterNotifs.find((entry) => entry["notification_id"] === attemptNotificationId);
              if (matchingNotif !== undefined) {
                if (matchingNotif["message"] !== attemptMarker) {
                  notifCleanupError = new CommissioningError(
                    "UNEXPECTED_STATE_CHANGE",
                    `AC-010 cleanup unresolved: foreign notification ${attemptNotificationId} is missing or has wrong ownership marker`,
                  );
                } else {
                  await expectOkRest(client, "POST", "/api/services/persistent_notification/dismiss", "AC-010", {
                    notification_id: attemptNotificationId,
                  });
                  const verifiedNotifs = await client.readNotifications();
                  const remaining = verifiedNotifs.find((entry) => entry["notification_id"] === attemptNotificationId);
                  if (remaining !== undefined) {
                    notifCleanupError = new CommissioningError(
                      "UNEXPECTED_STATE_CHANGE",
                      `AC-010 cleanup unresolved: probe notification ${attemptNotificationId} remained present after cleanup dismiss`,
                    );
                  }
                }
              }
            } catch (error) {
              notifCleanupError = toError(error);
            }
          }
          combineCaseErrors("AC-010", notifPrimaryError, notifCleanupError, undefined);
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            cleanedHelperIds = await cleanupHelperByExactNames(client, "input_boolean", [attemptHelperName], helperId);
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        const effectiveHelperId = helperId ?? cleanedHelperIds[0];
        if (cleanupError === undefined) {
          try {
            await waitForAbsent(
              async () => {
                await expectHelperIdentitiesAbsent(client, "input_boolean", [probeHelperAc010, attemptHelperName], "AC-010", "after delete", {
                  ...(effectiveHelperId === undefined ? {} : { id: effectiveHelperId }),
                  extraEntityIds: resolvedEntityId === undefined ? [] : [resolvedEntityId],
                });
              },
              "AC-010",
              { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs },
            );
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-010", primaryError, cleanupError, verifyError);
      },
    },
    {
      id: "AC-020",
      writes: true,
      targets: HELPER_TYPES.map((helper) => {
        const name = `ha_axi_probe_${helper.type}_${runId}`;
        return helperTarget(helper.type, [name, `${name} updated`]);
      }),
      run: async (client, context) => {
        for (const helper of HELPER_TYPES) {
          const baseName = `ha_axi_probe_${helper.type}_${runId}`;
          const baseUpdatedName = `${baseName} updated`;
          const attemptName = `${baseName}_${makeAttemptNonce()}`;
          const attemptUpdatedName = `${attemptName} updated`;
          const allNames = [baseName, baseUpdatedName, attemptName, attemptUpdatedName];
          await expectHelperIdentitiesAbsent(client, helper.type, allNames, "AC-020", "before create");
          const preDomainStates = new Set(
            (await readStates(client, "AC-020"))
              .filter((row) => row.entity_id.startsWith(`${helper.type}.`))
              .map((row) => row.entity_id),
          );
          const createBody = JSON.stringify(helper.create(attemptName));
          const createConfirm = await axiPreview(client, ["helpers", "create", helper.type, "--stdin"], "AC-020", createBody);

          let deleted = false;
          let createdId: string | undefined;
          let resolvedEntityId: string | undefined;
          let postUpdateEntityId: string | undefined;
          let primaryError: Error | undefined;
          let cleanupError: Error | undefined;
          let verifyError: Error | undefined;
          let cleanedIds: readonly string[] = [];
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
            await assertHelperOwned(client, helper.type, createdId, [attemptName], "AC-020", "update preview");
            const updateConfirm = await axiPreview(client, updateArgs, "AC-020", updateBody);
            await assertHelperOwned(client, helper.type, createdId, [attemptName], "AC-020", "update execute");
            await axiExecuteVerified(client, updateArgs, updateConfirm, "AC-020", updateBody);
            await assertHelperUpdateReadback(client, helper.type, createdId, attemptUpdatedName, helper.preserved, "AC-020");
            const postUpdateRows = await client.readRegistry("entity");
            const postUpdateMatch = postUpdateRows.find((row) => row["platform"] === helper.type && row["unique_id"] === createdId);
            if (typeof postUpdateMatch?.["entity_id"] === "string") postUpdateEntityId = postUpdateMatch["entity_id"];

            const deleteArgs = ["helpers", "delete", helper.type, createdId];
            await assertHelperOwned(client, helper.type, createdId, [attemptUpdatedName], "AC-020", "delete preview");
            const deleteConfirm = await axiPreview(client, deleteArgs, "AC-020");
            await assertHelperOwned(client, helper.type, createdId, [attemptUpdatedName], "AC-020", "delete execute");
            await axiExecuteVerified(client, deleteArgs, deleteConfirm, "AC-020");
            deleted = true;
          } catch (error) {
            primaryError = toError(error);
          } finally {
            if (!deleted) {
              try {
                cleanedIds = await cleanupHelperByExactNames(client, helper.type, [attemptName, attemptUpdatedName], createdId);
              } catch (error) {
                cleanupError = toError(error);
              }
            }
          }
          if (cleanupError === undefined) {
            try {
              const effectiveId = createdId ?? cleanedIds[0];
              const observedEntityIds = [resolvedEntityId, postUpdateEntityId].filter((value): value is string => value !== undefined);
              await waitForAbsent(
                async () => {
                  await expectHelperIdentitiesAbsent(client, helper.type, allNames, "AC-020", "after delete", {
                    ...(effectiveId === undefined ? {} : { id: effectiveId }),
                    extraEntityIds: observedEntityIds,
                  });
                  const postDomainStates = (await readStates(client, "AC-020"))
                    .filter((row) => row.entity_id.startsWith(`${helper.type}.`))
                    .map((row) => row.entity_id)
                    .filter((entityId) => !preDomainStates.has(entityId));
                  if (postDomainStates.length > 0) {
                    throw new CommissioningError(
                      "UNEXPECTED_STATE_CHANGE",
                      `AC-020 orphan runtime ${helper.type} entities remained present after delete: ${postDomainStates.join(", ")}`,
                    );
                  }
                },
                "AC-020",
                { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs },
              );
            } catch (error) {
              verifyError = toError(error);
            }
          }
          combineCaseErrors("AC-020", primaryError, cleanupError, verifyError);
        }
      },
    },
    {
      id: "AC-022",
      writes: true,
      targets: [dashboardPrefixTarget(runId, probeDashboardUrlPath)],
      run: async (client) => {
        const attemptDashboardUrlPath = makeProbeDashboardUrlPath(runId);
        await expectDashboardAbsent(client, probeDashboardUrlPath, "AC-022", "before create");
        await expectDashboardAbsent(client, attemptDashboardUrlPath, "AC-022", "before create");
        const attemptMarker = makeAttemptMarker(runId);
        const createBody = JSON.stringify({
          url_path: attemptDashboardUrlPath,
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
        let foreignPresent = false;
        let createdId = canonicalDashboardId(attemptDashboardUrlPath);
        let createdUrlPath = attemptDashboardUrlPath;
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        try {
          const createdOut = await axiExecuteVerified(client, ["dashboards", "create", "--stdin"], createConfirm, "AC-022", createBody);
          if (typeof createdOut.details?.["dashboard_id"] === "string") createdId = createdOut.details["dashboard_id"];
          if (typeof createdOut.details?.["url_path"] === "string") createdUrlPath = createdOut.details["url_path"];

          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "update preview", createdId, createdUrlPath);
          const updateConfirm = await axiPreview(client, ["dashboards", "update", "--url-path", createdUrlPath, "--stdin"], "AC-022", updateBody);
          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "update execute", createdId, createdUrlPath);
          await axiExecuteVerified(client, ["dashboards", "update", "--url-path", createdUrlPath, "--stdin"], updateConfirm, "AC-022", updateBody);

          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save views preview", createdId, createdUrlPath);
          const saveViewsConfirm = await axiPreview(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], "AC-022", viewsBody);
          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save views execute", createdId, createdUrlPath);
          await axiExecuteVerified(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], saveViewsConfirm, "AC-022", viewsBody);

          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save strategy preview", createdId, createdUrlPath);
          const saveStrategyConfirm = await axiPreview(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], "AC-022", strategyBody);
          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save strategy execute", createdId, createdUrlPath);
          await axiExecuteVerified(client, ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"], saveStrategyConfirm, "AC-022", strategyBody);

          await axiExpectError(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin"],
            "STRATEGY_OVERWRITE_REFUSED",
            "AC-022",
            replacedViewsBody,
          );

          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save swap strategy preview", createdId, createdUrlPath);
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
          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save swap strategy execute", createdId, createdUrlPath);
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

          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save replace views preview", createdId, createdUrlPath);
          const replaceConfirm = await axiPreview(
            client,
            ["dashboards", "save", "--url-path", createdUrlPath, "--stdin", "--replace-strategy"],
            "AC-022",
            replacedViewsBody,
          );
          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "save replace views execute", createdId, createdUrlPath);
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

          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "delete preview", createdId, createdUrlPath);
          const deleteConfirm = await axiPreview(client, ["dashboards", "delete", "--url-path", createdUrlPath], "AC-022");
          await assertDashboardOwned(client, attemptDashboardUrlPath, attemptMarker, "AC-022", "delete execute", createdId, createdUrlPath);
          await axiExecuteVerified(client, ["dashboards", "delete", "--url-path", createdUrlPath], deleteConfirm, "AC-022");
          deleted = true;
        } catch (error) {
          primaryError = toError(error);
        } finally {
          if (!deleted) {
            try {
              const rows = recordArraySchema.parse(await client.ws("lovelace/dashboards/list"));
              const matched = rows.find((row) => matchesDashboardRow(row, attemptDashboardUrlPath, createdId, createdUrlPath));
              if (matched !== undefined) {
                const owned = typeof matched["title"] === "string" && matched["title"].includes(attemptMarker);
                if (owned) {
                  const targetId = typeof matched["id"] === "string" ? matched["id"] : undefined;
                  if (targetId !== undefined) {
                    await client.ws("lovelace/dashboards/delete", { dashboard_id: targetId });
                  }
                } else {
                  foreignPresent = true;
                  cleanupError = new CommissioningError(
                    "UNEXPECTED_STATE_CHANGE",
                    `AC-022 cleanup unresolved: foreign dashboard ${createdUrlPath} is missing or has wrong ownership marker`,
                  );
                }
              }
            } catch (error) {
              cleanupError = toError(error);
            }
          }
        }
        if (!foreignPresent && cleanupError === undefined) {
          try {
            await expectDashboardAbsent(client, attemptDashboardUrlPath, "AC-022", "after delete", createdId, createdUrlPath);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-022", primaryError, cleanupError, verifyError);
      },
    },
    {
      id: "AC-030",
      writes: true,
      yamlBacked: true,
      targets: [restResourceTarget(`scene:${probeScene}`, `/api/config/scene/config/${probeScene}`)],
      run: async (client, context) => {
        const backupFiles = requireBackupFiles(context.backupFiles, "AC-030");
        const backupSnapshot: BackupStoredConfigSnapshot = await verifyStoredConfigIdsFromBackup(
          client,
          backupFiles,
          "scene",
          "AC-030",
          context.pythonBin,
        );
        await assertAllStoredConfigsHaveIds(client, "scene", "AC-030");
        const attemptScene = `${probeScene}_${makeAttemptNonce()}`;
        const path = `/api/config/scene/config/${attemptScene}`;
        const attemptMarker = makeAttemptMarker(runId);
        const isOwned = (record: Readonly<Record<string, unknown>>): boolean =>
          typeof record["name"] === "string" && record["name"].includes(attemptMarker);
        await expectAbsentRest(client, path, "AC-030", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        let foreignPresent = false;
        try {
          await expectOkRest(client, "POST", path, "AC-030", { name: `${attemptScene} ${attemptMarker}`, entities: {} });
          await assertRestResourceOwned(client, path, isOwned, "AC-030", "update");
          await expectOkRest(client, "POST", path, "AC-030", { name: `${attemptScene} updated ${attemptMarker}`, entities: {} });
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            const cleaned = await cleanupRestResourceIfOwned(client, path, isOwned, "AC-030", {
              retryTransient404: primaryError !== undefined,
            });
            foreignPresent = cleaned.foreignPresent;
            if (foreignPresent) {
              cleanupError = new CommissioningError(
                "UNEXPECTED_STATE_CHANGE",
                `AC-030 cleanup unresolved: foreign object at ${path} is missing or has wrong ownership marker`,
              );
            }
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (!foreignPresent && cleanupError === undefined) {
          try {
            await waitForAbsent(
              async () => {
                await expectAbsentRest(client, path, "AC-030", "after delete");
                await expectEntityAbsent(
                  client,
                  [`scene.${slugifyObjectId(attemptScene)}`, `scene.${slugifyObjectId(`${attemptScene} updated`)}`],
                  "AC-030",
                  "after delete",
                  { domain: "scene", platform: "homeassistant", uniqueIds: [attemptScene] },
                  { domain: "scene", id: attemptScene },
                );
              },
              "AC-030",
              { waitMs: context.postCleanupWaitMs, pollMs: context.postCleanupPollMs },
            );
            await verifyStoredConfigByteIdentical(client, backupSnapshot, "AC-030", "after delete", context.pythonBin);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-030", primaryError, cleanupError, verifyError);
      },
    },
    {
      id: "AC-024",
      writes: true,
      run: async (client) => {
        const eventType = `ha_axi_probe_raw_${runId}`;
        await assertEventHasNoListeners(client, eventType, "AC-024");
        await axiExpectError(
          client,
          ["api", "POST", `/api/events/${eventType}`, "--stdin"],
          "WRITE_DISABLED",
          "AC-024",
          JSON.stringify({ probe: runId }),
          { readOnly: true },
        );
        await expectOkRest(client, "POST", `/api/events/${eventType}`, "AC-024", { probe: runId });
      },
    },
    {
      id: "AC-025W",
      writes: true,
      targets: [registryNameTarget("label", probeLabelRaw)],
      run: async (client) => {
        const attemptLabel = `${probeLabelRaw}_${makeAttemptNonce()}`;
        await expectRegistryNameAbsent(client, "label", probeLabelRaw, "AC-025W", "before create");
        await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-025W", "before create");
        let primaryError: Error | undefined;
        let cleanupError: Error | undefined;
        let verifyError: Error | undefined;
        let createdId: string | undefined;
        try {
          await axiExpectError(
            client,
            ["ws", "config/label_registry/create", "--stdin"],
            "WRITE_DISABLED",
            "AC-025W",
            JSON.stringify({ name: attemptLabel }),
            { readOnly: true },
          );
          await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-025W", "after read-only refusal");
          const created = labelCreateSchema.parse(await client.ws("config/label_registry/create", { name: attemptLabel }));
          createdId = created.label_id;
        } catch (error) {
          primaryError = toError(error);
        } finally {
          try {
            await cleanupRegistryByExactName(client, "label", attemptLabel, createdId);
          } catch (error) {
            cleanupError = toError(error);
          }
        }
        if (cleanupError === undefined) {
          try {
            await expectRegistryNameAbsent(client, "label", attemptLabel, "AC-025W", "after delete", createdId);
          } catch (error) {
            verifyError = toError(error);
          }
        }
        combineCaseErrors("AC-025W", primaryError, cleanupError, verifyError);
      },
    },
  ];
}
