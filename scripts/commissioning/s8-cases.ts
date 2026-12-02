import { z } from "zod";
import { CommissioningError } from "./errors.ts";
import type { CommissioningCase } from "./harness.ts";
import type { TargetSpec } from "./snapshot.ts";

const deviceRecordSchema = z.looseObject({
  id: z.string(),
  labels: z.array(z.string()).optional(),
});
const deviceListSchema = z.array(deviceRecordSchema);
const labelCreateSchema = z.looseObject({
  label_id: z.string(),
});

export function createReachabilityCase(): CommissioningCase {
  return {
    id: "S8-REACHABILITY",
    kind: "read",
    run: async (context) => {
      await context.client.checkReachability();
    },
  };
}

export function createCliReadCase(id: string, args: readonly string[]): CommissioningCase {
  return {
    id,
    kind: "read",
    run: async (context) => {
      const profileArgs = context.config.profile === undefined ? [] : ["--profile", context.config.profile];
      const result = await context.runCli([...args, ...profileArgs]);
      if (result.code !== 0) {
        throw new CommissioningError("CASE_FAILED", `Case ${id} exited with code ${String(result.code)}: ${result.stderr.trim()}`);
      }
    },
  };
}

export function createP017dCase(options: { readonly runId: string; readonly deviceId?: string }): CommissioningCase {
  const touchedObjects: TargetSpec[] = [
    ...(options.deviceId === undefined ? [] : [{ kind: "device", deviceId: options.deviceId } satisfies TargetSpec]),
    { kind: "ws_list", command: "config/label_registry/list", sortBy: "label_id" },
  ];
  return {
    id: "P-017D",
    kind: "device_registry_update",
    ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }),
    touchedObjects,
    run: async (context) => {
      const deviceId = context.assertDisposableDevice(options.deviceId, "P-017D");
      const rawDevices = await context.client.ws("config/device_registry/list");
      const parsedDevices = deviceListSchema.safeParse(rawDevices);
      if (!parsedDevices.success) {
        throw new CommissioningError("CASE_FAILED", "P-017D: config/device_registry/list returned an unexpected shape");
      }
      const device = parsedDevices.data.find((item) => item.id === deviceId);
      if (device === undefined) {
        throw new CommissioningError("CASE_FAILED", `P-017D: disposable device "${deviceId}" was not found in the device registry`);
      }
      const originalLabels = device.labels ?? [];
      const created = await context.client.ws("config/label_registry/create", {
        name: `ha_axi_probe_${options.runId}`,
      });
      const parsedLabel = labelCreateSchema.safeParse(created);
      if (!parsedLabel.success) {
        throw new CommissioningError("CASE_FAILED", "P-017D: config/label_registry/create returned an unexpected shape");
      }
      const labelId = parsedLabel.data.label_id;
      try {
        await context.client.ws("config/device_registry/update", {
          device_id: deviceId,
          labels: [...originalLabels, labelId],
        });
        await context.client.ws("config/device_registry/update", {
          device_id: deviceId,
          labels: originalLabels,
        });
      } finally {
        await context.client.ws("config/label_registry/delete", {
          label_id: labelId,
        });
      }
    },
  };
}

export function buildS8Cases(options: {
  readonly runId: string;
  readonly includeCliReads?: boolean;
  readonly includeP017d?: boolean;
  readonly p017dDeviceId?: string;
}): readonly CommissioningCase[] {
  const cases: CommissioningCase[] = [createReachabilityCase()];
  if (options.includeCliReads === true) {
    cases.push(
      createCliReadCase("AC-001-doctor", ["doctor"]),
      createCliReadCase("AC-001-status", ["status"]),
    );
  }
  if (options.includeP017d === true) {
    cases.push(
      createP017dCase({
        runId: options.runId,
        ...(options.p017dDeviceId === undefined ? {} : { deviceId: options.p017dDeviceId }),
      }),
    );
  }
  return cases;
}
