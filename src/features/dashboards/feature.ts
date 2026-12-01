import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "dashboards",
  commands: [
    { name: "dashboards list", effect: "read", summary: "List Lovelace dashboards with their ID, URL path, title and mode" },
    { name: "dashboards get", effect: "read", summary: "Show a dashboard config as views or strategy, for the default overview or one --url-path" },
    { name: "dashboards resources", effect: "read", summary: "List the Lovelace resources with their ID, type and URL" },
    { name: "dashboards create", effect: "write", grantId: "dashboards.write", summary: "Create a storage dashboard from a JSON payload and report its generated ID, with readback" },
    { name: "dashboards update", effect: "write", grantId: "dashboards.write", summary: "Change a dashboard's title, icon, sidebar or admin-only metadata by --url-path, with readback" },
    { name: "dashboards save", effect: "write", grantId: "dashboards.write", summary: "Save a views or strategy config to a dashboard, refusing to replace a strategy without --replace-strategy, with readback" },
    { name: "dashboards delete", effect: "write", grantId: "dashboards.delete", summary: "Delete a storage dashboard by --url-path and confirm it is gone from the dashboard list" },
  ],
} satisfies FeatureDefinition;
