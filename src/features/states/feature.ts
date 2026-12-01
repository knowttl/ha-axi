import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "states",
  commands: [
    { name: "states list", effect: "read", summary: "List entity states with entity ID, state, friendly name and last change, optionally for one --domain" },
    { name: "states get", effect: "read", summary: "Show one entity's state, attributes and last change" },
    { name: "states set", effect: "write", grantId: "states.set", summary: "Set an entity's state and attributes in Home Assistant's state machine, with readback" },
  ],
} satisfies FeatureDefinition;
