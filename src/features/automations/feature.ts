import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "automations",
  commands: [
    { name: "automations list", effect: "read", summary: "List automations with entity ID, config ID, name, state and last trigger time from the state machine" },
    { name: "automations get", effect: "read", summary: "Show one UI automation's stored config; YAML-only automations return NOT_EDITABLE" },
    { name: "automations traces", effect: "read", summary: "List one automation's stored execution traces with run ID, start, execution result, last step and error" },
    { name: "automations trace-get", effect: "read", summary: "Show one automation run's trigger, result and steps" },
    { name: "automations create", effect: "write", grantId: "automations.write", summary: "Create a UI automation under a new config ID, with readback; an existing ID returns ALREADY_EXISTS" },
    { name: "automations update", effect: "write", grantId: "automations.write", summary: "Replace a UI automation's config, with a before and after preview and readback" },
    { name: "automations delete", effect: "write", grantId: "automations.delete", summary: "Delete a UI automation and confirm it is gone" },
  ],
} satisfies FeatureDefinition;
