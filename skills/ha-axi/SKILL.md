---
name: ha-axi
description: Manage a Home Assistant OS instance from the command line through the ha-axi AXI CLI. Use when an agent needs to inspect or administer Home Assistant core, states, actions, automations, scripts, scenes, registries, helpers, dashboards or integrations.
---

# ha-axi

`ha-axi` is an Agent eXperience Interface (AXI) CLI for Home Assistant OS core administration.
The npm package is `@knowttl/ha-axi` and its command is `ha-axi`.
Output is TOON by default; errors are printed to stdout in the same structured format with a non-zero exit code.

## Commands

- `ha-axi [--profile <name>] [--config <path>]` prints a home summary with the Home Assistant version, state and location, entity counts by domain, the active repair count, and next steps.
  Recent warning rows report the log group's `lastOccurred` time and a `messageSample` from the group.
  It counts warning, error and critical log entries together and shows up to three of the most recent entries.
  The suggested commands that contact Home Assistant retain any explicit profile and config selections.
- `ha-axi help` (or `ha-axi --help`): list every command with its effect (`read`, `write` or `local-write`). `api` and `ws` are `write`, and the inventory's `callEffects` lists the calls that are reads.
- `ha-axi --version`: print the installed version.
- `ha-axi auth status [--profile <name>] [--config <path>]`: show the selected profile, how it was selected, the origin, the token source (`env:<VAR>` or `file:<path>`), file protection, read-only state and write grants. It resolves the token but never prints it.
- `ha-axi profile list [--config <path>]`: list the profiles in `config.json`.
- `ha-axi profile set <name> [--config <path>] --origin <url> (--token-env <VAR> | --token-file <path>) [--allow-insecure-http] [--allow-writes] [--allow-op <grantId>]...`: create or replace a profile; it writes `config.json` atomically with private permissions and never accepts a token value.
  Without `--allow-writes` or `--allow-op` the profile has no `writes` setting and allows every dedicated write. `--allow-writes` alone also allows every grant, and `--allow-op` limits the profile to the grants it names.
- `ha-axi profile remove <name> [--config <path>]`: remove a profile.
- `ha-axi config path [--config <path>]`: print the `config.json` and `writes.log` paths.
- `ha-axi doctor [--profile <name>] [--config <path>]`: check the profile and token with one bounded `GET /api/config`; reports the Home Assistant version, state and component count.
- `ha-axi status [--profile <name>] [--config <path>]`: show the version, state, location, time zone, config source and component count.
- `ha-axi config check [--profile <name>] [--config <path>]`: validate the Home Assistant configuration; this `POST` is read-only and works under `HA_AXI_READ_ONLY=true`.
  A configuration reported as `invalid` is a validation result with exit `0`.
- `ha-axi logs list [--level <level>]`: list system log entries at or above `debug`, `info`, `warning`, `error` or `critical`, with stored entry severity, source file and line, occurrence count, last occurrence and last retained distinct message.
  The filter is case-insensitive.
  Output includes the matched `count` and the unfiltered `total`.
- `ha-axi repairs list`: list repair issues with domain, issue ID, severity, `fixable` and `ignored`, plus the count of active (not ignored) issues.
- `ha-axi integrations list [--domain <domain>]`: list integration config entries with domain, title, state and entry ID, plus the count of `loaded` entries.
- `ha-axi integrations get <entry_id>`: show entry details and subentries.
- `ha-axi integrations handlers [--type <type>] [--search <query>] [--all]`: list available flow handlers, capped at 100 unless `--all` is set.
- `ha-axi integrations flows list`: list discovery and reauthentication flows.
- `ha-axi integrations subentries list <entry_id>`: list an entry's subentries.
- `ha-axi integrations flows start <domain> [--reconfigure <entry_id>]`: start a config or reconfigure flow.
- `ha-axi integrations options start <entry_id>`: start an options flow.
- `ha-axi integrations subentries start <entry_id> <type> [--reconfigure <subentry_id>]`: start a subentry flow.
- `ha-axi integrations flows resume <flow_id> [--kind <config|options|subentries>] [--entry-id <entry_id>]`: continue an external or progress flow.
- `ha-axi integrations flows step <flow_id> [--kind <config|options|subentries>] [--entry-id <entry_id>] [--menu-option <step>] [--payload-file <path> | --stdin] [--secret-env <field>=<VAR>]... [--secret-file <field>=<path>]...`: submit a flow step.
- `ha-axi integrations flows abort <flow_id> [--kind <config|options|subentries>]`: abort a flow.
- `ha-axi integrations flows ignore <flow_id> --title <title>`: ignore a discovery flow with a unique ID.
- `ha-axi integrations reload <entry_id>`, `ha-axi integrations disable <entry_id>`, and `ha-axi integrations enable <entry_id>`: manage an entry with the `integrations.manage` grant.
- `ha-axi integrations remove <entry_id>` and `ha-axi integrations subentries delete <entry_id> <subentry_id>`: remove entries with the `integrations.delete` grant.
  A created entry or subentry prints its undo command; preview that command before executing it.
  Removal requires recreating the entry to undo it.
- Flow writes require `integrations.flow`.
  All integration writes preview first and require `--execute --confirm <digest>`, an enabled write profile and the matching grant; execution is recorded in `writes.log` and `HA_AXI_READ_ONLY=true` blocks it.
  `integrations update` is not part of v2.0 and backups are a separate v2.1 design.
- Flow secrets use `--secret-env` or an absolute private `--secret-file` path, with field names including dotted section paths.
  `HA_AXI_` environment names are refused, secret values are masked in previews, and private files must have secure permissions and no symlink.
  For an OAuth external step, read the protected local handoff file and give its complete URL to a human, then resume or abort the flow; do not automate login.
- Artium must block `--secret-env` and confine `--secret-file` to its per-call private `TMPDIR`.
  The inventory does not express this policy, and integrations writes must not be offered through Artium until its adapter tests prove both restrictions.
- `ha-axi template render <template>`: render a Jinja2 template and print the text `result`; this `POST` is read-only and works under `HA_AXI_READ_ONLY=true`.
  HTTP `400` returns `INVALID_ARGUMENT` with the redacted Home Assistant message, using the response text if there is no JSON string `message`.
  If the HTTP `400` response exceeds 16 MiB, the diagnostic reports the size limit.
  For `AUTH_FAILED` on HTTP `401`, check that the profile references a valid long-lived access token from a Home Assistant administrator account.
  A successful response must be `text/plain` and fit within 16 MiB, or the command returns `INVALID_RESPONSE`.
  Use `--` before a template that begins with a dash, as in `ha-axi template render -- -5`.
  Put any options before `--`.
- `ha-axi history get <entity_id> --since <duration>` shows state rows (`time`, `state`) returned by Home Assistant's minimal history query.
  The timeline starts with the state at the beginning of the window when available, followed by recorded updates that Home Assistant treats as significant.
  For some domains, Home Assistant can include attribute-only updates, so consecutive rows may repeat a state.
- `ha-axi logbook list [--entity <entity_id>] --since <duration>`: list logbook entries (`when`, `name`, `entityId`, `event`) from that long ago until now.
  The `event` field uses the entry's state when present, then its message, with `null` when both are absent.
  Both commands take `--since` as a positive integer without leading zeroes followed by `s`, `m`, `h` or `d`, from 1 second to 365 days.
- Every diagnostics command accepts `--profile <name>` and `--config <path>`.
  An empty list prints `count: 0` and replaces the rows with `0 results: <context>`.
- `ha-axi states list [--domain <domain>]`: list entities sorted by ID with `entity_id`, `state`, `friendly_name` and `last_changed`.
- `ha-axi states get <entity_id>` shows the same fields as `states list` and includes redacted attributes.
  Home Assistant's entity-not-found response returns `NOT_FOUND`, and other HTTP 404 responses return `UPSTREAM_ERROR`.
- `ha-axi actions list [--domain <domain>]`: list actions as `<domain>.<action>` with name, description, field names and target schema.
  `actions list --domain` and the domain part of `actions call` use Home Assistant's domain grammar, the same as `states list --domain`.
  Fields grouped in a service section are listed by their callable names.
- `ha-axi automations list`: list automation entities sorted by entity ID with `entity_id`, config `id`, `name`, `state` and `last_triggered`, read from `GET /api/states`.
  The config `id` comes from the entity's `id` attribute; `null` means a YAML automation without an ID.
- `ha-axi automations get <id>` shows a UI automation's redacted stored config, which uses the plural keys `triggers`, `conditions` and `actions`.
  Automation commands take a config ID containing one or more ASCII letters, digits, `_` or `-`, which keeps it within a single safe REST path segment.
  Values outside that set, including entity IDs such as `automation.porch_light`, return `INVALID_ARGUMENT` before credentials are resolved.
  A stored-config `404 Resource not found` returns `NOT_EDITABLE` when an automation entity in the state list carries the same `id` attribute, and `NOT_FOUND` otherwise.
  The same mapping applies to `automations update` and `automations delete`.
  Other HTTP 404 responses return `UPSTREAM_ERROR`.
- `ha-axi automations traces <id>` lists the automation's stored runs with `run_id`, `start`, `script_execution`, `last_step` and `error`.
- `ha-axi automations trace-get <id> <run_id>` shows one run's state, result, trigger, last step, error, start and finish, plus its `steps` with `path`, `timestamp`, `error` and redacted `result`, sorted by timestamp.
  An unknown run returns `NOT_FOUND`.
- `ha-axi scripts list` and `ha-axi scenes list` list entities sorted by entity ID with `entity_id`, config `id`, `name` and `state` (scripts also show `last_triggered`), read from `GET /api/states`.
  A script's config `id` is the object ID after `script.` in its entity ID.
  A scene's config `id` comes from its `id` attribute, and `null` means a YAML scene without an ID.
  Home Assistant has no scenes until one is stored or defined, so an empty list prints `count: 0` and `0 results: no scenes`.
- `ha-axi scripts get <id>` and `ha-axi scenes get <id>` show the redacted stored config.
  A script config has `alias`, `sequence` and optional keys such as `description`, `mode` and `fields`, and no `id`.
  A scene config has `id`, `name` and `entities`.
  A script ID takes one or more lowercase ASCII letters, digits or `_`, and a scene ID takes letters, digits, `_` or `-`, so each stays within one safe REST path segment.
  Other values return `INVALID_ARGUMENT` before credentials are resolved.
  A stored-config `404 Resource not found` returns `NOT_EDITABLE` when the state list has a script with that object ID or a scene with that `id` attribute, and `NOT_FOUND` otherwise.
  The same mapping applies to `update` and `delete`.
  Other HTTP 404 responses return `UPSTREAM_ERROR`.
- Every `states`, `actions`, `events`, `automations`, `scripts`, `scenes`, `registries`, `helpers`, `dashboards` and `integrations` command accepts `--profile <name>` and `--config <path>`.
  Empty lists use the same `0 results` format as diagnostics.
  The navigation hints from `states list`, `states get` and `actions list` retain any explicit profile and config selections.
- The dedicated write commands below accept `--execute --confirm <digest>` and an optional `--request-id <id>` during execution.
  Their JSON input comes from either `--payload-file <path>` or `--stdin` and must be one JSON object.
  A number that cannot be sent without changing its value returns `INVALID_ARGUMENT` before preview.
  JSON keys and string values must contain well-formed Unicode.
  See the [safety model](#safety-model) for preview and replay.
- `ha-axi states set <entity_id> <state> [--payload-file <path> | --stdin]` (grant `states.set`): post the state to Home Assistant's state machine, with the optional JSON object as the entity's attributes.
  A state longer than 255 characters returns `INVALID_ARGUMENT` before credentials are resolved, matching Home Assistant's limit.
  The preview shows the redacted current and requested state and attributes under `changes`, and warns when an empty or omitted payload will clear existing attributes.
  Home Assistant replaces the entity's attributes with the ones sent, so include every attribute to keep.
  The readback reports `executed_verified` when the state and the complete attribute map match the request, or `READBACK_MISMATCH` when they differ, an unsent attribute remains or the entity is missing.
  Other readback failures report `executed_unverified`.
- `ha-axi actions call <domain.action> [--payload-file <path> | --stdin] [--return-response]` (grant `actions.call`): send `call_service` with the payload's optional `target` and `data` objects (no other keys).
  Preview and execute validate `target` before resolving credentials.
  Its selectors are `entity_id`, `device_id`, `area_id`, `floor_id`, and `label_id`, and `exclude` accepts those same selector keys.
  Selectors take strings or lists of strings, and all except the top-level `entity_id` also accept `null`.
  The top-level `entity_id` accepts comma-separated IDs in a single string or the special values `all` and `none`.
  Excluded entity IDs must already be lowercase and contain no surrounding whitespace.
  Home Assistant receives `data` as `service_data`.
  For readback, `target` overrides `data` by key, including `entity_id` and `exclude`.
  The CLI lowercases entity IDs for reads and trims each ID in a scalar `entity_id` string using Home Assistant's whitespace rules.
  Array entries keep their whitespace, and a byte order mark in a scalar ID is treated as part of the ID during validation.
  An `exclude` key in the effective target skips both the preview snapshot and readback, even if its value is empty.
  In that case, the write target label shows only the service, and an acknowledged call returns `executed_unverified` with a readback note.
  When direct entity IDs remain eligible, the preview shows their current states under `changes`, and the command polls each of them independently until it observes a change or reaches the shared 2-second deadline after the call.
  Readback reports each `before` state and the latest `after` state read within the deadline.
  A confirmed disappearance has `after: null` and `absent: true`.
  An unavailable observation has only `after: null`.
  If a read fails and there is no successful observation for that entity, `details.readback` can report the failure, including when a later poll times out.
  Home Assistant's entity-not-found response counts as a disappearance and verifies a change.
  An observed change to any entity's state or attributes returns `executed_verified`.
  If no change was observed or there are no entity IDs, the command returns `executed_unverified`.
  `--return-response` asks Home Assistant for the action's response data and prints it as `details.response`.
  Any action is sent, including `hassio` actions, `homeassistant.restart` and `homeassistant.stop`, and Home Assistant decides whether the account may call it. Its refusal returns `FORBIDDEN`.
- `ha-axi events fire <event_type> [--payload-file <path> | --stdin]` (grant `events.fire`): post an event with the optional JSON object as event data.
  Event names must be 1 to 64 characters, excluding `.` and `..`, and are encoded as one REST path segment.
  Home Assistant decides whether the account may fire the event, and its refusal returns `FORBIDDEN`.
  An acknowledgement returns `executed_unverified` and shows the Home Assistant message as `details.message`.
- `ha-axi automations create <id> (--payload-file <path> | --stdin)` (grant `automations.write`): store the JSON object as a new UI automation config under `<id>`.
  The payload may omit `id`, and a different `id` returns `INVALID_ARGUMENT`.
  A stored config or an automation entity in the state list with the same config ID returns `ALREADY_EXISTS` during preview or before dispatch on execute.
- `ha-axi automations update <id> (--payload-file <path> | --stdin)` (grant `automations.write`): replace the stored config with the JSON object; Home Assistant keeps no omitted keys.
- Both commands show the redacted stored and requested configs under `changes`, post the requested config with its `id`, and read the stored config back.
  An exact match returns `executed_verified`, and a different or missing config returns `READBACK_MISMATCH`.
- `ha-axi automations delete <id>` (grant `automations.delete`) previews the redacted stored config with `after: null` under `changes`.
  It returns `executed_verified` when Home Assistant answers `404 Resource not found` after the delete, or `READBACK_MISMATCH` when the config is still there.
- `ha-axi scripts create|update <id> (--payload-file <path> | --stdin)` (grant `scripts.write`) and `ha-axi scenes create|update <id> (--payload-file <path> | --stdin)` (grant `scenes.write`) store the JSON object as the UI script or scene config under `<id>`, with the same preview, replacement and readback rules as automations.
  A script payload must not contain `id`, because the ID is the `<id>` argument.
  A scene payload may omit `id`, and a different `id` returns `INVALID_ARGUMENT`.
  A stored config or a state-list entry with the same ID returns `ALREADY_EXISTS` on create.
- `ha-axi scripts delete <id>` (grant `scripts.delete`) and `ha-axi scenes delete <id>` (grant `scenes.delete`) preview the redacted stored config with `after: null` and verify the `404 Resource not found` readback like automations.
- For an update or delete, a change to the still-stored config between preview and execution returns `CONFIRMATION_MISMATCH` before dispatch.
  If an acknowledged automation, script or scene write cannot read back the config because the read request fails, the outcome is `executed_unverified`.
- `ha-axi registries {entities,devices,areas,floors,labels} list` lists a registry sorted by its ID with a `count`, over the WebSocket registry list commands.
  Entities show `entity_id`, `name`, `area_id`, `labels` and `status` (`enabled`, `disabled` or `hidden`), devices show `id`, `name` (the user's name first), `area_id`, `manufacturer` and `model`, areas show `area_id`, `name`, `floor_id` and `labels`, floors show `floor_id`, `name` and `level`, and labels show `label_id`, `name`, `color` and `description`.
  Labels are joined with commas.
  Filters match exactly: entities take `--domain`, `--area`, `--device` and `--label`, devices take `--area`, `--label` and `--manufacturer`, and areas take `--floor` and `--label`.
  An entity's `--area` matches its own area assignment, not an area it inherits from its device, so use `--device` for those.
  Floors and labels take no filters, and a filter a registry lacks returns `INVALID_ARGUMENT`.
  An empty result prints `0 results` with the filters used.
- `ha-axi registries {areas,floors,labels} create (--payload-file <path> | --stdin)` (grant `registries.write`) sends the JSON object to Home Assistant, which generates the ID.
  Areas accept `name` (required), `aliases`, `floor_id`, `icon`, `labels`, `picture`, `temperature_entity_id` and `humidity_entity_id`, floors accept `name` (required), `level`, `icon` and `aliases`, and labels accept `name` (required), `icon`, `color` and `description`.
  Any other key returns `INVALID_ARGUMENT` before credentials are resolved.
  A registry entry whose name differs only by letter case returns `ALREADY_EXISTS` during preview or before dispatch on execute.
  The readback lists the registry again and returns `executed_verified` with the generated ID (`area_id`, `floor_id` or `label_id`) under `details` when the entry has every requested field.
  Otherwise it returns `READBACK_MISMATCH`.
- `ha-axi registries {areas,floors,labels} update <id> (--payload-file <path> | --stdin)`, `ha-axi registries entities update <entity_id> (--payload-file <path> | --stdin)` and `ha-axi registries devices update <device_id> (--payload-file <path> | --stdin)` (grant `registries.write`) change only the fields in the payload, which must contain at least one.
  Areas, floors and labels accept the same fields as `create`.
  Entities accept `area_id`, `labels`, `name`, `icon`, `disabled_by` (`user` or `null`), `hidden_by` (`user` or `null`) and `new_entity_id`, and devices accept `area_id`, `labels`, `name_by_user` and `disabled_by`.
  The preview shows the current and requested values of the changed fields under `changes`.
  It adds `warnings` when an update disables an entity or a device, or renames an entity ID, because automations, scripts, scenes, dashboards and templates keep using the old name or lose the disabled entities.
  An unknown ID returns `NOT_FOUND`, and a change to the changed fields between preview and execution returns `CONFIRMATION_MISMATCH` before dispatch.
  The readback lists the registry again and compares the requested fields, treating `labels` and `aliases` as sets, and finds a renamed entity under its new ID.
- `ha-axi registries {areas,floors,labels} delete <id>` (grant `registries.delete`) previews the stored entry with `after: null` and returns `executed_verified` when the registry list no longer has it, or `READBACK_MISMATCH` when it does.
  Entities and devices have no delete command.
- `ha-axi helpers list [--type <type>]` lists helpers of the nine types (`input_boolean`, `input_number`, `input_text`, `input_select`, `input_datetime`, `input_button`, `counter`, `timer`, `schedule`) in that order, then by ID, with `type`, `id`, `name` and `icon`.
  An unknown `--type` returns `INVALID_ARGUMENT`, and an empty result prints `0 results`.
- `ha-axi helpers create <type> (--payload-file <path> | --stdin)` (grant `helpers.create`) sends the JSON object to Home Assistant, which generates the helper ID from the name.
  Every type requires `name`, `input_number` also requires `min` and `max`, and `input_select` also requires a non-empty `options` list.
  The optional fields are `icon` for every type, plus `initial` (`input_boolean`, `input_number`, `input_text`, `input_select`, `input_datetime`, `counter`), `step` (`input_number`, `counter`), `mode` (`input_number`: `box` or `slider`, `input_text`: `text` or `password`), `unit_of_measurement` (`input_number`), `min`, `max` and `pattern` (`input_text`), `has_date` and `has_time` (`input_datetime`), `minimum`, `maximum` and `restore` (`counter`), `duration` and `restore` (`timer`), and `monday` to `sunday` lists of `{from, to, data}` (`schedule`).
  Any other key returns `INVALID_ARGUMENT` before credentials are resolved.
  The readback lists the type again and returns `executed_verified` with the generated ID under `details` when the helper has every requested field, or `READBACK_MISMATCH` otherwise.
- `ha-axi helpers update <type> <id> [--payload-file <path> | --stdin] [--clear-<field>]...` (grant `helpers.update`) changes only the fields given, because Home Assistant replaces the whole stored helper and drops omitted optional fields.
  The command reads the helper, merges the payload over it, removes each `--clear-<field>` field and sends the whole record, so unrelated fields such as `icon` survive.
  `--clear-<field>` accepts only fields that stay absent when omitted: `icon` for every type, `initial` (`input_boolean`, `input_number`, `input_select`, `input_datetime`), `unit_of_measurement` (`input_number`), `pattern` (`input_text`), and `minimum` and `maximum` (`counter`).
  Fields Home Assistant defaults when omitted (such as `mode`, `step`, `restore`, `duration`, `has_date` and the schedule days) cannot be cleared, so set them to a value instead.
  A field both set and cleared, a call with no field to change, an unknown ID format or an unknown type returns `INVALID_ARGUMENT`, and an unknown helper returns `NOT_FOUND`.
  The preview shows the current and requested values under `changes`, with `null` for a cleared field.
  A change to the helper between preview and execution returns `CONFIRMATION_MISMATCH` before dispatch.
  The readback lists the type again and requires every merged field to match and every cleared field to be absent.
  Fields stored as `null` are dropped instead of being sent back, because Home Assistant rejects `null` for optional helper fields.
- `ha-axi helpers delete <type> <id>` (grant `helpers.delete`) previews the stored helper with `after: null` and returns `executed_verified` when the type's list no longer has it, or `READBACK_MISMATCH` when it does.
- `ha-axi dashboards list` lists the Lovelace dashboards by URL path with `id`, `url_path`, `title` and `mode`.
  The default overview has no URL path and is not listed; omit `--url-path` to address it.
  `--url-path` takes lowercase letters, digits, `-` and `_`; Home Assistant derives the dashboard `id` from it by replacing hyphens with underscores, and the commands map the URL path to the `id` for you.
- `ha-axi dashboards get [--url-path <path>]` shows a dashboard config and its `kind`: `views` (with the view count) or `strategy` (with the strategy type).
  A dashboard with no saved config returns `NOT_FOUND`, and a config with neither or both of `views` and `strategy` returns `INVALID_RESPONSE`.
- `ha-axi dashboards resources` lists the Lovelace resources with `id`, `type` and `url`.
- `ha-axi dashboards create (--payload-file <path> | --stdin)` (grant `dashboards.write`) creates a storage dashboard from `url_path`, `title` and optional `icon`, `show_in_sidebar` and `require_admin`.
  A URL path or generated ID already in use returns `ALREADY_EXISTS`, and any other key returns `INVALID_ARGUMENT` before credentials are resolved.
  The readback lists the dashboards again and returns `executed_verified` with the generated ID under `details`, or `READBACK_MISMATCH` when a requested field differs.
- `ha-axi dashboards update --url-path <path> (--payload-file <path> | --stdin)` (grant `dashboards.write`) changes `title`, `icon`, `show_in_sidebar` or `require_admin`, and the readback lists the dashboards again.
  The preview shows the `dashboard_id` and the current and requested values, and a change between preview and execution returns `CONFIRMATION_MISMATCH` before dispatch.
- `ha-axi dashboards save [--url-path <path>] [--replace-strategy] (--payload-file <path> | --stdin)` (grant `dashboards.write`) saves a config that has either a `views` list or a `strategy` object with a `type`, never both.
  When the dashboard currently uses a strategy, the preview and the execution return `STRATEGY_OVERWRITE_REFUSED` unless `--replace-strategy` is passed, and the preview then warns that the strategy is replaced.
  The preview shows the kind of the current and new config, and a change to the stored config between preview and execution returns `CONFIRMATION_MISMATCH`.
  The readback reads the config again and requires it to equal the saved one.
- `ha-axi dashboards delete --url-path <path>` (grant `dashboards.delete`) previews the dashboard with `after: null` and returns `executed_verified` when the dashboard list no longer has it, or `READBACK_MISMATCH` when it does.
- `ha-axi api <METHOD> <path> [--query <key>=<value>]... [--header <name>:<value>]... [--body-file <path> | --stdin] [--max-bytes <n>] [--timeout <ms>] [--request-id <id>] [--profile <name>] [--config <path>]`: send a raw REST request under `/api/` and print the HTTP status and redacted vendor body; raw writes are recorded in the write journal and print an `entryId`.
- `ha-axi ws <type> [--payload-file <path> | --stdin] [--timeout <ms>] [--request-id <id>] [--profile <name>] [--config <path>]`: send one raw WebSocket command with an optional JSON object payload and print `success` with the redacted `result` or vendor `error`; raw writes are recorded in the write journal and print an `entryId`.
  `hassio` service calls are sent like any other write, and Home Assistant's own permissions decide.
  Supervisor, ingress, backup and HACS routes and commands are sent only when they are on the checked lists in the design, because the rest may create or return a credential.
  Use them in canonical form: percent-encoded paths, and WebSocket types with capitals, whitespace or a backslash, are refused in these families.
  The Supervisor, Core, host and add-on log routes are allowed for administrators. Logs are free text, and the redactor masks only the forms it knows, so a log may show a password that an integration or add-on printed.
  Backup archive downloads, ingress and `auth/*` are always refused, because they hold or mint the account's own credentials.
  Outside hosted runs, `config/auth/*` and `config/auth_provider/homeassistant/*` user and password commands and `backup/config/update` are ordinary writes, and `config/auth/list` is a read.
  `backup/config/info` returns the backup password and `supervisor/api` reaches any Supervisor endpoint, so both need `showSecrets: true`, and `supervisor/api` is always a write.
  Its ingress session, login check, backup download and Core proxy endpoints stay refused.
  Send passwords in `--payload-file` or `--stdin`. They stay hidden in output and are never journaled.
  A hosted run refuses all of these as before, except `backup/config/info` with an explicit `showSecrets: true`.
  A WebSocket `unauthorized` result says nothing changed, except for `call_service` and `execute_script`, whose outcome stays unknown.
  ha-axi sets the envelope `id` and `type`, so leave them out of the payload.
- `ha-axi writes status <entryId>` and `ha-axi writes pending` inspect the local journal. See the [journal command contract](https://github.com/knowttl/ha-axi/blob/main/docs/design/design.md#write-journal-inspection).

Read commands expecting JSON, including `doctor`, `status`, `config check` and the JSON diagnostics reads, return `INVALID_RESPONSE` when a successful upstream response has invalid JSON or an unexpected shape.
State detail and readback responses must contain valid entity IDs, states, attribute objects and `last_changed` timestamps with offsets.
A single-entity response must match the requested ID.
`states list` validates the same fields, while the home summary uses only `entity_id` from each state response.
More command groups arrive unit by unit; `ha-axi --help` is always the authoritative list.

## Credentials

- Profiles live in `$XDG_CONFIG_HOME/ha-axi/config.json` (default `~/.config/ha-axi/config.json`, `%APPDATA%\ha-axi\config.json` on Windows).
  `--config` takes precedence over `HA_AXI_CONFIG` and the default location.
- `config path` resolves `writes.log` separately, using `HA_AXI_WRITE_LOG` when set.
  Its default is `$XDG_STATE_HOME/ha-axi/writes.log` (fallback `~/.local/state/ha-axi/writes.log`, `%LOCALAPPDATA%\ha-axi\writes.log` on Windows).
- Profile changes preserve the permissions of an existing override directory.
  On POSIX, the directory must be owned by the current user and must deny group and other write access.
  On Windows, it must have a protected DACL that grants FullControl only to the current user, SYSTEM and Administrators.
- If a profile change reports an existing temporary file, retry after the active change finishes. If a process was interrupted, remove the temporary file only after confirming that no profile change is running.
- The profile is chosen by `--profile`, then `HA_AXI_PROFILE`, then a complete environment profile (`HA_AXI_ORIGIN` plus `HA_AXI_TOKEN`), then `defaultProfile`, then the only profile.
- The token is a Home Assistant long-lived access token referenced by a SecretRef (`{"env": "NAME"}` or `{"file": "/absolute/path"}`, default `{"env": "HA_AXI_TOKEN"}`); secrets are never accepted as flags or inline values.
- Use a bare `https://` origin without a trailing slash, path, credentials, query or fragment.
  `allowInsecureHttp: true` (or `HA_AXI_ALLOW_INSECURE_HTTP=true` for the environment profile) permits `http://` only for loopback, RFC 1918, link-local, IPv6 ULA, `.local` or single-label LAN hosts.
  `profile set` and `auth status` warn when the option is enabled for the profile.
- Through artium-axi, the host writes one `artium` profile per call that matches the packaged `axi-credential.schema.json`: HTTPS only, no `allowInsecureHttp`, and a token SecretRef the host supplies.
  The packaged `artium-inventory.json` lists `profile set` and `profile remove` under `blockedCommands`, so they are unavailable there.

## Safety model

- A profile without a `writes` setting allows every dedicated write. `writes.allowWrites: false` refuses them all, and `writes.operations` allows only the listed grants, so an empty list refuses all of them.
  `HA_AXI_READ_ONLY=true` always wins. In a hosted run (`HA_AXI_HOSTED=1`) a missing `writes` setting refuses every dedicated write, and `allowWrites: true` needs an `operations` list.
- Secrets that Home Assistant returns, such as webhook IDs, integration passwords and API keys, show as `[REDACTED]` with one `secrets` notice unless the profile sets `showSecrets: true` (`HA_AXI_SHOW_SECRETS=true` for the environment profile).
  Previews and the write journal always hide them. The tool's own token, sessions and access tokens are never shown, and routes that mint or return them are always refused.
  In a hosted run every credential route, every Supervisor, backup, HACS and config flow route, `hassio` actions, `homeassistant.restart` and `homeassistant.stop` are refused. The only exception is `backup/config/info` with an explicit `showSecrets: true`.
- A definite HTTP 401 or 403 to a write means Home Assistant refused it and nothing changed. A write that fails before it reaches Home Assistant is journaled as `not_sent`.

- Follow the [dedicated write lifecycle](https://github.com/knowttl/ha-axi/blob/main/docs/design/design.md#write-lifecycle-preview-confirmation-pre-dispatch-intent-and-crash-recovery) for preview, confirmation, authorization and request-ID replay.
  For an unresolved write, run `ha-axi writes status <entryId>` and check Home Assistant before deciding what to do next.
- Check the [raw fallback contract](https://github.com/knowttl/ha-axi/blob/main/docs/design/design.md#raw-api-fallbacks-passthrough-policy-single-classifier) before calling `api` or `ws` for its write passthrough, read-only setting, supported routes, refused inputs and response limits.
