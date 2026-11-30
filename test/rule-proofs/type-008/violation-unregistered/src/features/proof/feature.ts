import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "proof",
  commands: [{ name: "proof list", effect: "read", summary: "Rule-proof read command" }],
} satisfies FeatureDefinition;
