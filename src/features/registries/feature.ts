import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "registries",
  commands: [
    { name: "registries entities list", effect: "read", summary: "List entity registry entries with entity ID, name, area, labels and status; filter by domain, area, device or label" },
    { name: "registries entities update", effect: "write", grantId: "registries.write", summary: "Change an entity's area, labels, name, icon, disabled or hidden state or entity ID, with hazard warnings and readback" },
    { name: "registries devices list", effect: "read", summary: "List device registry entries with ID, name, area, manufacturer and model; filter by area, label or manufacturer" },
    { name: "registries devices update", effect: "write", grantId: "registries.write", summary: "Change a device's area, labels, name or disabled state, with hazard warnings and readback" },
    { name: "registries areas list", effect: "read", summary: "List areas with ID, name, floor and labels; filter by floor or label" },
    { name: "registries areas create", effect: "write", grantId: "registries.write", summary: "Create an area and report its generated area ID, with readback" },
    { name: "registries areas update", effect: "write", grantId: "registries.write", summary: "Change an area's fields, with a before and after preview and readback" },
    { name: "registries areas delete", effect: "write", grantId: "registries.delete", summary: "Delete an area and confirm it is gone from the area list" },
    { name: "registries floors list", effect: "read", summary: "List floors with ID, name and level" },
    { name: "registries floors create", effect: "write", grantId: "registries.write", summary: "Create a floor and report its generated floor ID, with readback" },
    { name: "registries floors update", effect: "write", grantId: "registries.write", summary: "Change a floor's fields, with a before and after preview and readback" },
    { name: "registries floors delete", effect: "write", grantId: "registries.delete", summary: "Delete a floor and confirm it is gone from the floor list" },
    { name: "registries labels list", effect: "read", summary: "List labels with ID, name, color and description" },
    { name: "registries labels create", effect: "write", grantId: "registries.write", summary: "Create a label and report its generated label ID, with readback" },
    { name: "registries labels update", effect: "write", grantId: "registries.write", summary: "Change a label's fields, with a before and after preview and readback" },
    { name: "registries labels delete", effect: "write", grantId: "registries.delete", summary: "Delete a label and confirm it is gone from the label list" },
  ],
} satisfies FeatureDefinition;
