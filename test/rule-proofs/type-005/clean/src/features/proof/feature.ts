import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "proof",
  commands: [{ name: "proof write", effect: "write", grantId: "states.set", summary: "Rule-proof write command" }],
} satisfies FeatureDefinition;
