import type { Registry } from "../core/registry/types.ts";

export const registry: Registry = {
  "features": [
    {
      "name": "actions",
      "commands": [
        {
          "name": "actions list",
          "effect": "read",
          "summary": "List actions (services) with name, description, fields and target schema, optionally for one --domain"
        },
        {
          "name": "actions call",
          "effect": "write",
          "grantId": "actions.call",
          "summary": "Call any action with an optional target and data, reading back targeted entities. Home Assistant decides which actions the account may call"
        },
        {
          "name": "events fire",
          "effect": "write",
          "grantId": "events.fire",
          "summary": "Fire an event with optional event data. Home Assistant decides whether the account may fire it and only acknowledges it"
        }
      ]
    },
    {
      "name": "automations",
      "commands": [
        {
          "name": "automations list",
          "effect": "read",
          "summary": "List automations with entity ID, config ID, name, state and last trigger time from the state machine"
        },
        {
          "name": "automations get",
          "effect": "read",
          "summary": "Show one UI automation's stored config; YAML-only automations return NOT_EDITABLE"
        },
        {
          "name": "automations traces",
          "effect": "read",
          "summary": "List one automation's stored execution traces with run ID, start, execution result, last step and error"
        },
        {
          "name": "automations trace-get",
          "effect": "read",
          "summary": "Show one automation run's trigger, result and steps"
        },
        {
          "name": "automations create",
          "effect": "write",
          "grantId": "automations.write",
          "summary": "Create a UI automation under a new config ID, with readback; an existing ID returns ALREADY_EXISTS"
        },
        {
          "name": "automations update",
          "effect": "write",
          "grantId": "automations.write",
          "summary": "Replace a UI automation's config, with a before and after preview and readback"
        },
        {
          "name": "automations delete",
          "effect": "write",
          "grantId": "automations.delete",
          "summary": "Delete a UI automation and confirm it is gone"
        }
      ]
    },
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
          "effect": "local-write",
          "hosted": "blocked",
          "summary": "Create or replace a local profile in config.json; sends no Home Assistant request"
        },
        {
          "name": "profile remove",
          "effect": "local-write",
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
      "name": "dashboards",
      "commands": [
        {
          "name": "dashboards list",
          "effect": "read",
          "summary": "List Lovelace dashboards with their ID, URL path, title and mode"
        },
        {
          "name": "dashboards get",
          "effect": "read",
          "summary": "Show a dashboard config as views or strategy, for the default overview or one --url-path"
        },
        {
          "name": "dashboards resources",
          "effect": "read",
          "summary": "List the Lovelace resources with their ID, type and URL"
        },
        {
          "name": "dashboards create",
          "effect": "write",
          "grantId": "dashboards.write",
          "summary": "Create a storage dashboard from a JSON payload and report its generated ID, with readback"
        },
        {
          "name": "dashboards update",
          "effect": "write",
          "grantId": "dashboards.write",
          "summary": "Change a dashboard's title, icon, sidebar or admin-only metadata by --url-path, with readback"
        },
        {
          "name": "dashboards save",
          "effect": "write",
          "grantId": "dashboards.write",
          "summary": "Save a views or strategy config to a dashboard, refusing to replace a strategy without --replace-strategy, with readback"
        },
        {
          "name": "dashboards delete",
          "effect": "write",
          "grantId": "dashboards.delete",
          "summary": "Delete a storage dashboard by --url-path and confirm it is gone from the dashboard list"
        }
      ]
    },
    {
      "name": "diagnostics",
      "commands": [
        {
          "name": "logs list",
          "effect": "read",
          "summary": "List system log entries at or above an optional --level, with source file and occurrence count"
        },
        {
          "name": "repairs list",
          "effect": "read",
          "summary": "List repair issues with domain, severity and whether each is fixable or ignored"
        },
        {
          "name": "template render",
          "effect": "read",
          "summary": "Render a Jinja2 template and print the text result (read-only POST)"
        },
        {
          "name": "history get",
          "effect": "read",
          "summary": "Show an entity's state timeline since a duration ago"
        },
        {
          "name": "logbook list",
          "effect": "read",
          "summary": "List logbook entries since a duration ago, optionally for one entity"
        }
      ]
    },
    {
      "name": "helpers",
      "commands": [
        {
          "name": "helpers list",
          "effect": "read",
          "summary": "List helpers of all nine types (input_boolean, input_number, input_text, input_select, input_datetime, input_button, counter, timer, schedule) with type, ID, name and icon, optionally for one --type"
        },
        {
          "name": "helpers create",
          "effect": "write",
          "grantId": "helpers.create",
          "summary": "Create a helper of one type from a JSON payload and report its generated ID, with readback"
        },
        {
          "name": "helpers update",
          "effect": "write",
          "grantId": "helpers.update",
          "summary": "Change a helper by reading it, merging the payload over it and sending the whole record, with --clear-<field> to drop a field and readback"
        },
        {
          "name": "helpers delete",
          "effect": "write",
          "grantId": "helpers.delete",
          "summary": "Delete a helper and confirm it is gone from the helper list"
        }
      ]
    },
    {
      "name": "integrations",
      "commands": [
        {
          "name": "integrations list",
          "effect": "read",
          "summary": "List integration config entries with domain, title and load state"
        },
        {
          "name": "integrations get",
          "effect": "read",
          "summary": "Show an integration entry and its capabilities"
        },
        {
          "name": "integrations handlers",
          "effect": "read",
          "summary": "List available integration flow handlers"
        },
        {
          "name": "integrations flows list",
          "effect": "read",
          "summary": "List discovery and reauthentication flows"
        },
        {
          "name": "integrations subentries list",
          "effect": "read",
          "summary": "List an integration entry's subentries"
        },
        {
          "name": "integrations reload",
          "effect": "write",
          "grantId": "integrations.manage",
          "summary": "Reload an integration entry"
        },
        {
          "name": "integrations disable",
          "effect": "write",
          "grantId": "integrations.manage",
          "summary": "Disable an integration entry"
        },
        {
          "name": "integrations enable",
          "effect": "write",
          "grantId": "integrations.manage",
          "summary": "Enable an integration entry"
        },
        {
          "name": "integrations remove",
          "effect": "write",
          "grantId": "integrations.delete",
          "summary": "Remove an integration entry"
        },
        {
          "name": "integrations subentries delete",
          "effect": "write",
          "grantId": "integrations.delete",
          "summary": "Delete an integration subentry"
        },
        {
          "name": "integrations flows start",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Start an integration config or reconfigure flow"
        },
        {
          "name": "integrations options start",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Start an integration options flow"
        },
        {
          "name": "integrations subentries start",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Start an integration subentry flow"
        },
        {
          "name": "integrations flows resume",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Resume or poll an active integration flow"
        },
        {
          "name": "integrations flows step",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Submit a form or menu choice to an active flow"
        },
        {
          "name": "integrations flows abort",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Abort an active integration flow"
        },
        {
          "name": "integrations flows ignore",
          "effect": "write",
          "grantId": "integrations.flow",
          "summary": "Ignore a discovered integration flow"
        }
      ]
    },
    {
      "name": "raw",
      "commands": [
        {
          "name": "api",
          "effect": "write",
          "callEffects": {
            "selector": "HTTP method, path and body",
            "read": [
              {
                "method": "GET",
                "pathPattern": "^\\/api\\/(?:|config|states(?:\\/[^/]+)?|services|history\\/period\\/[^/]+|logbook\\/[^/]+|calendars(?:\\/[^/]+)?|config\\/config_entries\\/(?:entry|flow_handlers))$",
                "body": false
              },
              {
                "method": "POST",
                "paths": [
                  "/api/config/core/check_config",
                  "/api/template"
                ]
              }
            ],
            "otherwise": "write"
          },
          "summary": "Send a REST request under /api/. Reads are the listed GET and POST routes. Every other call is a write that passes through unless HA_AXI_READ_ONLY=true. Supervisor routes outside a checked list, ingress and backup downloads are refused because they may return a credential"
        },
        {
          "name": "ws",
          "effect": "write",
          "callEffects": {
            "selector": "WebSocket command type",
            "read": [
              {
                "types": [
                  "config/auth/list",
                  "backup/config/info",
                  "config_entries/get_single",
                  "config_entries/flow/progress",
                  "config_entries/subentries/list",
                  "get_config",
                  "get_states",
                  "get_services",
                  "system_log/list",
                  "repairs/list_issues",
                  "config_entries/get",
                  "trace/list",
                  "trace/get",
                  "automation/config",
                  "lovelace/dashboards/list",
                  "lovelace/config",
                  "lovelace/resources",
                  "config/entity_registry/list",
                  "config/device_registry/list",
                  "config/area_registry/list",
                  "config/floor_registry/list",
                  "config/label_registry/list",
                  "input_boolean/list",
                  "input_number/list",
                  "input_text/list",
                  "input_select/list",
                  "input_datetime/list",
                  "input_button/list",
                  "counter/list",
                  "timer/list",
                  "schedule/list",
                  "search/related"
                ]
              }
            ],
            "otherwise": "write"
          },
          "summary": "Send a WebSocket command. Reads are the listed command types. Every other command is a write that passes through unless HA_AXI_READ_ONLY=true. Commands that can return a credential are refused"
        }
      ]
    },
    {
      "name": "registries",
      "commands": [
        {
          "name": "registries entities list",
          "effect": "read",
          "summary": "List entity registry entries with entity ID, name, area, labels and status; filter by domain, area, device or label"
        },
        {
          "name": "registries entities update",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Change an entity's area, labels, name, icon, disabled or hidden state or entity ID, with hazard warnings and readback"
        },
        {
          "name": "registries devices list",
          "effect": "read",
          "summary": "List device registry entries with ID, name, area, manufacturer and model; filter by area, label or manufacturer"
        },
        {
          "name": "registries devices update",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Change a device's area, labels, name or disabled state, with hazard warnings and readback"
        },
        {
          "name": "registries areas list",
          "effect": "read",
          "summary": "List areas with ID, name, floor and labels; filter by floor or label"
        },
        {
          "name": "registries areas create",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Create an area and report its generated area ID, with readback"
        },
        {
          "name": "registries areas update",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Change an area's fields, with a before and after preview and readback"
        },
        {
          "name": "registries areas delete",
          "effect": "write",
          "grantId": "registries.delete",
          "summary": "Delete an area and confirm it is gone from the area list"
        },
        {
          "name": "registries floors list",
          "effect": "read",
          "summary": "List floors with ID, name and level"
        },
        {
          "name": "registries floors create",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Create a floor and report its generated floor ID, with readback"
        },
        {
          "name": "registries floors update",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Change a floor's fields, with a before and after preview and readback"
        },
        {
          "name": "registries floors delete",
          "effect": "write",
          "grantId": "registries.delete",
          "summary": "Delete a floor and confirm it is gone from the floor list"
        },
        {
          "name": "registries labels list",
          "effect": "read",
          "summary": "List labels with ID, name, color and description"
        },
        {
          "name": "registries labels create",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Create a label and report its generated label ID, with readback"
        },
        {
          "name": "registries labels update",
          "effect": "write",
          "grantId": "registries.write",
          "summary": "Change a label's fields, with a before and after preview and readback"
        },
        {
          "name": "registries labels delete",
          "effect": "write",
          "grantId": "registries.delete",
          "summary": "Delete a label and confirm it is gone from the label list"
        }
      ]
    },
    {
      "name": "states",
      "commands": [
        {
          "name": "states list",
          "effect": "read",
          "summary": "List entity states with entity ID, state, friendly name and last change, optionally for one --domain"
        },
        {
          "name": "states get",
          "effect": "read",
          "summary": "Show one entity's state, attributes and last change"
        },
        {
          "name": "states set",
          "effect": "write",
          "grantId": "states.set",
          "summary": "Set an entity's state and attributes in Home Assistant's state machine, with readback"
        }
      ]
    },
    {
      "name": "stored-configs",
      "commands": [
        {
          "name": "scripts list",
          "effect": "read",
          "summary": "List scripts with entity ID, config ID, name, state and last trigger time from the state machine"
        },
        {
          "name": "scripts get",
          "effect": "read",
          "summary": "Show one UI script's stored config; YAML-only scripts return NOT_EDITABLE"
        },
        {
          "name": "scripts create",
          "effect": "write",
          "grantId": "scripts.write",
          "summary": "Create a UI script under a new object ID, with readback; an existing ID returns ALREADY_EXISTS"
        },
        {
          "name": "scripts update",
          "effect": "write",
          "grantId": "scripts.write",
          "summary": "Replace a UI script's config, with a before and after preview and readback"
        },
        {
          "name": "scripts delete",
          "effect": "write",
          "grantId": "scripts.delete",
          "summary": "Delete a UI script and confirm it is gone"
        },
        {
          "name": "scenes list",
          "effect": "read",
          "summary": "List scenes with entity ID, config ID, name and state from the state machine; no scenes prints 0 results"
        },
        {
          "name": "scenes get",
          "effect": "read",
          "summary": "Show one UI scene's stored config; YAML-only scenes return NOT_EDITABLE"
        },
        {
          "name": "scenes create",
          "effect": "write",
          "grantId": "scenes.write",
          "summary": "Create a UI scene under a new config ID, with readback; an existing ID returns ALREADY_EXISTS"
        },
        {
          "name": "scenes update",
          "effect": "write",
          "grantId": "scenes.write",
          "summary": "Replace a UI scene's config, with a before and after preview and readback"
        },
        {
          "name": "scenes delete",
          "effect": "write",
          "grantId": "scenes.delete",
          "summary": "Delete a UI scene and confirm it is gone"
        }
      ]
    }
  ]
};
