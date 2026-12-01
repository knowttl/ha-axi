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
        },
        {
          "name": "auth status",
          "effect": "read",
          "summary": "Show the selected profile, origin and token source without contacting Home Assistant"
        },
        {
          "name": "profile list",
          "effect": "read",
          "summary": "List the profiles in config.json"
        },
        {
          "name": "profile set",
          "effect": "read",
          "hosted": "blocked",
          "summary": "Create or replace a local profile in config.json; sends no Home Assistant request"
        },
        {
          "name": "profile remove",
          "effect": "read",
          "hosted": "blocked",
          "summary": "Remove a local profile from config.json; sends no Home Assistant request"
        },
        {
          "name": "config path",
          "effect": "read",
          "summary": "Print the config.json and writes.log paths"
        },
        {
          "name": "doctor",
          "effect": "read",
          "summary": "Check the profile and credentials with one bounded GET /api/config"
        },
        {
          "name": "status",
          "effect": "read",
          "summary": "Show the Home Assistant version, state, location and component count"
        },
        {
          "name": "config check",
          "effect": "read",
          "summary": "Validate the Home Assistant configuration (read-only POST)"
        },
        {
          "name": "writes status",
          "effect": "read",
          "summary": "Show one writes.log entry and its outcome, with reconciliation guidance when the outcome is unknown"
        },
        {
          "name": "writes pending",
          "effect": "read",
          "summary": "List journaled writes whose outcome is pending or unknown"
        }
      ]
    },
    {
      "name": "raw",
      "commands": [
        {
          "name": "api",
          "effect": "passthrough",
          "summary": "Send a REST request under /api/; writes pass through unless HA_AXI_READ_ONLY=true, deferred v2 families are refused"
        },
        {
          "name": "ws",
          "effect": "passthrough",
          "summary": "Send a WebSocket command; writes pass through unless HA_AXI_READ_ONLY=true, deferred v2 families are refused"
        }
      ]
    }
  ]
};
