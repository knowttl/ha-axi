import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "stored-configs",
  commands: [
    { name: "scripts list", effect: "read", summary: "List scripts with entity ID, config ID, name, state and last trigger time from the state machine" },
    { name: "scripts get", effect: "read", summary: "Show one UI script's stored config; YAML-only scripts return NOT_EDITABLE" },
    { name: "scripts create", effect: "write", grantId: "scripts.write", summary: "Create a UI script under a new object ID, with readback; an existing ID returns ALREADY_EXISTS" },
    { name: "scripts update", effect: "write", grantId: "scripts.write", summary: "Replace a UI script's config, with a before and after preview and readback" },
    { name: "scripts delete", effect: "write", grantId: "scripts.delete", summary: "Delete a UI script and confirm it is gone" },
    { name: "scenes list", effect: "read", summary: "List scenes with entity ID, config ID, name and state from the state machine; no scenes prints 0 results" },
    { name: "scenes get", effect: "read", summary: "Show one UI scene's stored config; YAML-only scenes return NOT_EDITABLE" },
    { name: "scenes create", effect: "write", grantId: "scenes.write", summary: "Create a UI scene under a new config ID, with readback; an existing ID returns ALREADY_EXISTS" },
    { name: "scenes update", effect: "write", grantId: "scenes.write", summary: "Replace a UI scene's config, with a before and after preview and readback" },
    { name: "scenes delete", effect: "write", grantId: "scenes.delete", summary: "Delete a UI scene and confirm it is gone" },
  ],
} satisfies FeatureDefinition;
