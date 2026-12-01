import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "baseline",
  commands: [
    { name: "baseline list", effect: "read", summary: "List synthetic baseline entries" },
    { name: "baseline show", effect: "read", summary: "Show a synthetic baseline entry" },
  ],
} satisfies FeatureDefinition;
