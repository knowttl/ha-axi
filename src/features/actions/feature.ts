import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "actions",
  commands: [
    { name: "actions list", effect: "read", summary: "List actions (services) with name, description, fields and target schema, optionally for one --domain" },
    {
      name: "actions call",
      effect: "write",
      grantId: "actions.call",
      summary: "Call any action with an optional target and data, reading back targeted entities. Home Assistant decides which actions the account may call",
    },
    { name: "events fire", effect: "write", grantId: "events.fire", summary: "Fire an event with optional event data. Home Assistant decides whether the account may fire it and only acknowledges it" },
  ],
} satisfies FeatureDefinition;
