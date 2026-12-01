import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "helpers",
  commands: [
    { name: "helpers list", effect: "read", summary: "List helpers of all nine types (input_boolean, input_number, input_text, input_select, input_datetime, input_button, counter, timer, schedule) with type, ID, name and icon, optionally for one --type" },
    { name: "helpers create", effect: "write", grantId: "helpers.create", summary: "Create a helper of one type from a JSON payload and report its generated ID, with readback" },
    { name: "helpers update", effect: "write", grantId: "helpers.update", summary: "Change a helper by reading it, merging the payload over it and sending the whole record, with --clear-<field> to drop a field and readback" },
    { name: "helpers delete", effect: "write", grantId: "helpers.delete", summary: "Delete a helper and confirm it is gone from the helper list" },
  ],
} satisfies FeatureDefinition;
