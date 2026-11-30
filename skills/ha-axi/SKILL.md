---
name: ha-axi
description: Manage a Home Assistant OS instance from the command line through the ha-axi AXI CLI. Use when an agent needs to inspect or administer Home Assistant core, states, actions, automations, scripts, scenes, registries, helpers or dashboards.
---

# ha-axi

`ha-axi` is an Agent eXperience Interface (AXI) CLI for Home Assistant OS core administration.
Output is TOON by default; errors are printed to stdout in the same structured format with a non-zero exit code.

## Commands

- `ha-axi help` (or `ha-axi --help`): list every command with its effect (`read`, `write` or `passthrough`).
- `ha-axi --version`: print the installed version.

More command groups arrive unit by unit; `ha-axi --help` is always the authoritative list.

## Safety model

- Dedicated write commands preview by default and execute only with `--execute --confirm <digest>` and an exact write grant.
- The raw `api` and `ws` fallbacks pass writes through like reads; only an operator-set `HA_AXI_READ_ONLY=true` refuses them.
- Supervisor, backups, HACS, integration config flows and YAML file edits are out of scope in v1.
