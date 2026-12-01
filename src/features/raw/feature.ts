import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "raw",
  commands: [
    {
      name: "api",
      effect: "passthrough",
      summary: "Send a REST request under /api/; writes pass through unless HA_AXI_READ_ONLY=true, deferred v2 families are refused",
    },
    {
      name: "ws",
      effect: "passthrough",
      summary: "Send a WebSocket command; writes pass through unless HA_AXI_READ_ONLY=true, deferred v2 families are refused",
    },
  ],
} satisfies FeatureDefinition;
