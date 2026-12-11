import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "integrations",
  commands: [
    { name: "integrations list", effect: "read", summary: "List integration config entries with domain, title and load state" },
    { name: "integrations get", effect: "read", summary: "Show an integration entry and its capabilities" },
    { name: "integrations handlers", effect: "read", summary: "List available integration flow handlers" },
    { name: "integrations flows list", effect: "read", summary: "List discovery and reauthentication flows" },
    { name: "integrations subentries list", effect: "read", summary: "List an integration entry's subentries" },
    { name: "integrations flows start", effect: "write", grantId: "integrations.flow", summary: "Start an integration config or reconfigure flow" },
    { name: "integrations options start", effect: "write", grantId: "integrations.flow", summary: "Start an integration options flow" },
    { name: "integrations subentries start", effect: "write", grantId: "integrations.flow", summary: "Start an integration subentry flow" },
    { name: "integrations flows resume", effect: "write", grantId: "integrations.flow", summary: "Resume or poll an active integration flow" },
    { name: "integrations flows step", effect: "write", grantId: "integrations.flow", summary: "Submit a form or menu choice to an active flow" },
    { name: "integrations flows abort", effect: "write", grantId: "integrations.flow", summary: "Abort an active integration flow" },
    { name: "integrations flows ignore", effect: "write", grantId: "integrations.flow", summary: "Ignore a discovered integration flow" },
  ],
} satisfies FeatureDefinition;
