import type { Registry } from "../core/registry/types.ts";

export const registry: Registry = {
  "features": [
    {
      "name": "core",
      "commands": [
        {
          "name": "help",
          "effect": "read",
          "summary": "List every ha-axi command with its effect"
        }
      ]
    }
  ]
};
