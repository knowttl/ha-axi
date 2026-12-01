import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "actions",
  commands: [
    { name: "actions list", effect: "read", summary: "List actions (services) with name, description, fields and target schema, optionally for one --domain" },
    {
      name: "actions call",
      effect: "write",
      grantId: "actions.call",
      summary: "Call an action with an optional target and data, reading back targeted entities; hassio actions, restart and stop are refused",
    },
    { name: "events fire", effect: "write", grantId: "events.fire", summary: "Fire a custom event with optional event data; Home Assistant only acknowledges it" },
  ],
} satisfies FeatureDefinition;
