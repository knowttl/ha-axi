import type { FeatureDefinition } from "../../core/registry/types.ts";

export const feature = {
  name: "diagnostics",
  commands: [
    { name: "logs list", effect: "read", summary: "List system log entries at or above an optional --level, with source file and occurrence count" },
    { name: "repairs list", effect: "read", summary: "List repair issues with domain, severity and whether each is fixable or ignored" },
    { name: "integrations list", effect: "read", summary: "List integration config entries with domain, title and load state" },
    { name: "template render", effect: "read", summary: "Render a Jinja2 template and print the text result (read-only POST)" },
    { name: "history get", effect: "read", summary: "Show an entity's state timeline since a duration ago" },
    { name: "logbook list", effect: "read", summary: "List logbook entries since a duration ago, optionally for one entity" },
  ],
} satisfies FeatureDefinition;
