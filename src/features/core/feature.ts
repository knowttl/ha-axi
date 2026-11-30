import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "core",
  commands: [{ name: "help", effect: "read", summary: "List every ha-axi command with its effect" }],
} satisfies FeatureDefinition;
