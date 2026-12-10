import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "integrations",
  commands: [
    { name: "integrations list", effect: "read", summary: "List integration config entries with domain, title and load state" },
    { name: "integrations get", effect: "read", summary: "Show an integration entry and its capabilities" },
    { name: "integrations handlers", effect: "read", summary: "List available integration flow handlers" },
    { name: "integrations flows list", effect: "read", summary: "List discovery and reauthentication flows" },
    { name: "integrations subentries list", effect: "read", summary: "List an integration entry's subentries" },
  ],
} satisfies FeatureDefinition;
