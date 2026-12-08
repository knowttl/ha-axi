# ha-axi v2.0: Integration Config Flows

## Summary

**Status: Approved. Owner decisions D1 to D3 are resolved (see Owner decisions); ready for `/plan`.**

This design brings Home Assistant integration config flows (adding and reconfiguring integrations, options flows, subentries flows, discovery-started flows, and entry lifecycle management) into `ha-axi` v2.0. Every API contract is verified directly against Home Assistant Core `2026.11.3` source code (`home-assistant/core` tag `2026.11.3`), matching HAOS `18.2`. An independent three-reviewer engineering panel and fresh builder check audited the draft and surfaced 15 concrete findings, all folded into this design.

| Metric | Value | Notes |
|---|---|---|
| Target HA Core version | `2026.11.3` (HAOS `18.2`) | Verified against primary source on GitHub |
| New feature module | `src/features/integrations/` | Migrates `integrations list` from `diagnostics` |
| Dedicated commands | 5 reads, 11 writes (16 total) | Covers config, options, subentries, discovery, lifecycle |
| New write grants | 3 (`integrations.flow`, `integrations.manage`, `integrations.delete`) | Enforced by `TYPE-005` registry and Artium inventory |
| Step types covered | All 8 `FlowResultType` values | `form`, `menu`, `external`, `external_done`, `progress`, `progress_done`, `abort`, `create_entry` |
| Engineering panel findings | 15 must-fix / should-fix items | 100% resolved in this document |
| Owner decisions | 3 resolved | Write-gate policy, entry metadata scope, v2.0 bundle scope |

### Owner decisions

1. **D1 (Write-gate policy):** every mutating flow command uses preview, `--execute` and `--confirm`, and the raw fallbacks unlock flow routes in v2.
2. **D2 (Entry lifecycle scope):** `integrations reload`, `disable`, `enable` and `remove`, plus `subentries delete`. `integrations update` is not in v2.0.
3. **D3 (v2.0 scope boundary):** v2.0 ships integration config flows and entry lifecycle; backups get their own v2.1 design.

## Recommendation

Ship **Integration Config Flows and Entry Lifecycle** as `ha-axi` v2.0 in four end-to-end build stages, keeping backups (`backup/*`) as the next focused v2.1 design and leaving Supervisor, HACS, user/auth management, and YAML file edits deferred.

### Concrete planned changes

1. **Dedicated `integrations` feature (`src/features/integrations/`):**
   - Split cleanly across `feature.ts`, `commands.ts`, `flows.ts`, `schema.ts`, and `lifecycle.ts` (staying well under the `TYPE-007` 1,000-line limit and `TYPE-006` no-comments gate).
   - Migrate `integrations list` from `src/features/diagnostics/` into `src/features/integrations/`, keeping its existing 4-column TOON output (`domain`, `title`, `state`, `entryId`) plus optional `--domain <domain>`.
   - Add 4 new read commands: `integrations get <entry_id>`, `integrations handlers [--type <type>] [--search <query>] [--all]`, `integrations flows list`, and `integrations subentries list <entry_id>`.
   - Add 11 dedicated write commands covering config flows (`flows start|resume|step|abort|ignore`), options flows (`options start`), subentries flows (`subentries start|delete`), and entry lifecycle (`reload`, `disable`, `enable`, `remove`, plus optional `update` if approved in D2).
   - Do not add a `--show-advanced` flag: verified in HA Core `2026.11.3` (`homeassistant/data_entry_flow.py:707-718`) that `show_advanced_options` is deprecated, unconditionally returns `True`, and is ignored by all flow index views.

2. **Secret-safe flow field injection (`src/core/credentials/config.ts`):**
   - Add `resolveFlowSecret(ref, host, files, redactor)` in `src/core/credentials/config.ts` so `src/features/integrations/` never reads `process.env` directly (preserving `TYPE-009` boundary enforcement in `scripts/checks/boundaries.ts:59-71`).
   - Accept secrets only via `--secret-env <field>=<VAR>` (blocking `HA_AXI_*` env names to prevent token exfiltration) and `--secret-file <field>=<path>` (validated via `filePathProblem` and `PrivateFiles.read(..., "secret", true)`). Never accept secret values in argv.
   - Allow UTF-8, spaces, and multiline PEM keys in flow secrets (unlike `resolveToken`, which enforces ASCII-only tokens), stripping at most one trailing `\r?\n` on `--secret-file`.
   - Structurally mask secret-bound fields in previews as `[SECRET env:VAR]` or `[SECRET file:/path]`, and register resolved values in `Redactor` only when `value.length >= 8` so short device PINs (for example `"1234"`) cannot corrupt confirmation digests, `flow_id`, or `writes.log` JSONL records.
   - Update the Artium hosted contract (`docs/design/design.md`, `artium-inventory.json`) so Artium confines `--secret-file` to per-call `TMPDIR` and allowlists or blocks `--secret-env`.

3. **Write coordinator extensions (`src/core/writes/coordinator.ts`):**
   - Add optional `onError?: (response: RestResponse) => AxiError | undefined` to REST `WritePlan` so HTTP `400` flow validation errors (`{"errors": {...}}`) map to `INVALID_ARGUMENT` (exit `2`) with field errors, `DependencyError` maps to `UPSTREAM_ERROR` (exit `6`), and `reload` HTTP `403` `OperationNotAllowed` emits a reload-specific diagnostic instead of an admin-token hint.
   - Add optional `help?: readonly string[]` to `Readback` so `verify()` can emit next-step commands, OAuth handoff instructions, and undo commands (`integrations remove <entry_id>`, `integrations subentries delete <entry_id> <subentry_id>`).
   - Add optional `preview?: Output` to `WritePlan` for stateless flow steps (`flows step`, `flows resume`, `flows abort`) so previews never call `GET .../flow/{flow_id}` (which calls `async_configure` and can mutate `progress` or `external_done` flows).
   - Serialize REST JSON bodies with `canonicalJson` so formatting differences in `--payload-file` do not cause spurious `CONFIRMATION_MISMATCH` errors.
   - Preserve OAuth `state=` JWTs on stdout for `type: "external"` `url` fields only (via a narrow typed exemption that still scrubs registered secrets and secret query keys), so human browser handoff URLs are never mangled by global JWT redaction while `writes.log` remains completely free of URLs and secrets.

4. **Raw fallback updates (`src/features/raw/classify.ts` and `src/core/transport/ws.ts`):**
   - Remove `/api/config/config_entries/flow`, `/api/config/config_entries/options/flow`, and `/api/config/config_entries/subentries/flow` from `DEFERRED_PREFIXES`, and remove `config_entries/flow/` from `WS_DEFERRED_PREFIXES`. Update the refusal messages in `classify.ts:60,81`.
   - Add `/api/config/config_entries/entry` and `/api/config/config_entries/flow_handlers` to `$`-anchored `READ_GETS` in `classify.ts:24`, keeping `GET .../flow/{flow_id}` (and options/subentries variants) classified as writes because `GET` calls `async_configure`.
   - Add `config_entries/get_single`, `config_entries/flow/progress`, and `config_entries/subentries/list` to `WS_READS` in `src/core/transport/ws.ts:7-35`.

5. **Registry, tests, and disposable-container probe plan:**
   - Add `integrations.flow`, `integrations.manage`, and `integrations.delete` to `grantIdSchema` in `src/core/registry/types.ts`, regenerating `src/generated/registry.ts`, `artium-inventory.json`, and `axi-credential.schema.json` in every stage that changes `feature.ts` or `types.ts`.
   - Extend `FakeHa` (`test/support/fake-ha.ts`) so `WsReply.frames` receives `(id, message)` for stateful WS fixtures, and add deterministic offline tests covering all 8 `FlowResultType` states, discovery flows, secret safety, write gates, and `virtualClock` confirmation expiry.
   - Add an opt-in disposable-container live probe (`scripts/probe-config-flows.ts` + synthetic `ha_axi_probe` custom component) against `ghcr.io/home-assistant/home-assistant:2026.11.3` bound strictly to `127.0.0.1` with zero contact with the owner's Home Assistant.

## Options considered

### 1. Write-gate policy for multi-step config flows

| Option | What it does | Pros | Cons |
|---|---|---|---|
| **A. Dedicated preview + `--execute --confirm` on every mutating flow command, plus unlock raw fallbacks (recommended)** | Every mutating flow command (`start`, `resume`, `step`, `abort`, `ignore`, `reload`, `remove`, `disable`, `enable`, `subentries delete`) uses `runWrite` with grants and `writes.log`. Raw `api`/`ws` unlock flow routes under the existing passthrough policy. | Matches every other dedicated command in `ha-axi` and Artium's `confirmedWrites` contract. Safe against single-step `create_entry` mutations (which can happen on `start`, `resume`, or any `step`). Honors the AXI raw passthrough preference. | A 2-step flow takes 6 CLI calls (preview + execute per step). Mitigated by printing the exact next-step command in `help`. |
| **B. Grants and journal on flow steps, no `--confirm` on intermediate steps** | `flows start`, `flows resume`, and `flows step` require `integrations.flow` and journal to `writes.log`, but skip preview/`--confirm`. Only `remove` and `subentries delete` require `--confirm`. | Cuts CLI calls in half for multi-step flows. | Unsafe: Home Assistant can create an entry or send outbound credentials on `start`, `resume`, or any `step` without warning. Breaks Artium's `confirmedWrites` invariant for dedicated writes. |
| **C. Keep config flows blocked on raw `api` and `ws` even in v2** | Dedicated `integrations` commands ship in v2, but `classify.ts` keeps refusing `/api/config/config_entries/flow*` and `config_entries/flow/*` on raw fallbacks. | Forces all flow traffic through typed commands. | Contradicts the v1 design (`docs/design/design.md:34`, deferred-family refusal is a scope boundary, not a write gate) and the AXI raw passthrough preference. Blocks agents from debugging edge-case custom integration flows. |

### 2. Entry lifecycle scope alongside config flows

| Option | What it does | Pros | Cons |
|---|---|---|---|
| **A. Include `get`, `reload`, `remove`, `disable`, `enable`, and `subentries list/delete` (recommended)** | Ships full integration lifecycle management alongside config, options, and subentries flows. `integrations update` (title and polling/new-entity prefs) can be included or deferred. | Complete day-2 integration administration: agents can add, configure, test-reload, temporarily disable, and cleanly undo/remove entries and subentries. `remove` and `subentries delete` are required for the undo story anyway. | Adds 3 small commands (`reload`, `disable`, `enable`) beyond bare create/remove. |
| **B. Minimal flow + `remove` + `reload` only** | Ships config/options/subentries flows, `get`, `reload`, and `remove`, omitting `disable`/`enable` and `update`. | Slightly smaller command surface and test matrix. | Leaves agents unable to pause a misbehaving integration without deleting its credentials and entity history. |
| **C. Flows only (no `remove` or `reload`)** | Ships only `flow`, `options`, and `subentries` stepping commands. | Smallest diff. | Breaks the undo story: an integration added by mistake cannot be removed through dedicated commands. |

### 3. Whether to bring other v2-deferred families into v2.0

| Option | What it does | Pros | Cons |
|---|---|---|---|
| **A. Ship Integration Config Flows alone in v2.0; queue Backups as v2.1 (recommended)** | Keeps v2.0 focused on integration config flows and entry lifecycle. Supervisor, Backups, HACS, User/Auth, and YAML edits remain deferred until their own designs. | Keeps PRs small, reviewable, and fast to verify in a Core-only disposable container (Backups and Supervisor behave differently on HAOS vs Core containers). | Backups wait one follow-up design cycle before `ha-axi` can trigger pre-write backups natively. |
| **B. Bundle Backups (`backup/*`) with Integration Config Flows in v2.0** | Designs and ships both integration config flows and backup create/list/download/delete in one release. | Lets future live commissioning runs take pre-write backups through `ha-axi` instead of a direct WebSocket call. | Doubles design, security (backup encryption keys and restore risk), and testing scope; mixes two unrelated Home Assistant domains. |
| **C. Bundle Supervisor / HACS / Auth in v2.0** | Brings multiple deferred families in together. | Broad v2 scope on paper. | Supervisor is HAOS-only (cannot run in a Core container), HACS is an unofficial third-party API, and Auth is high-risk user management. Unacceptable review and verification blast radius. |

## Owner decisions (resolved)

- D1: full preview and confirm on every flow step, and unlock the raw fallback routes for flows.
- D2: include reload, disable, enable and remove, plus subentry delete. Entry metadata update (title and preferences) is not in v2.0.
- D3: v2.0 ships integration config flows and entry lifecycle only. Backups get their own design as v2.1.

## Home Assistant Core 2026.11.3 API Contract

Every endpoint, status code, WebSocket command, and result shape below was verified directly against `home-assistant/core` tag `2026.11.3` on 2026-12-07:

- `homeassistant/components/config/config_entries.py` (880 lines)
- `homeassistant/helpers/data_entry_flow.py` (143 lines)
- `homeassistant/data_entry_flow.py` (1,126 lines)
- `homeassistant/config_entries.py` (4,479 lines)

### REST endpoints

| Route | Method | HA View & Citation | Request Body / Query | Success Response | Error Responses |
|---|---|---|---|---|---|
| `/api/config/config_entries/entry` | `GET` | `ConfigManagerEntryIndexView` (`components/config/config_entries.py:80-99`) | Optional `?domain=`, `?type=` | `200` JSON array of `ConfigEntry.as_json_fragment` | `401` |
| `/api/config/config_entries/entry/{entry_id}` | `DELETE` | `ConfigManagerEntryResourceView` (`:101-130`) | None (admin required; shielded from disconnect) | `200` `{"require_restart": bool}` | `401`, `403`, `404` (`Invalid entry specified`) |
| `/api/config/config_entries/entry/{entry_id}/reload` | `POST` | `ConfigManagerEntryResourceReloadView` (`:132-155`) | None (admin required) | `200` `{"require_restart": bool}` | `401`, `403` (`Entry cannot be reloaded` on `OperationNotAllowed` or non-admin), `404` |
| `/api/config/config_entries/flow_handlers` | `GET` | `ConfigManagerAvailableFlowView` (`:262-275`) | Optional `?type=` | `200` JSON array of domain strings (~1,500+ unfiltered) | `401` |
| `/api/config/config_entries/flow` | `POST` | `ConfigManagerFlowIndexView` (`:172-230`) | `{"handler": "<domain>"}` or `{"handler": "<domain>", "entry_id": "<entry_id>"}` (reconfigure). `GET` returns `405`. | `200` `FlowResult` JSON | `400` (`UnknownStep` JSON or `DependencyError` plain text `Failed dependencies ...`), `404` (`UnknownHandler`) |
| `/api/config/config_entries/flow/{flow_id}` | `GET` | `ConfigManagerFlowResourceView` (`:232-260`, `helpers/data_entry_flow.py:109-118`) | None. Calls `async_configure(flow_id, None)` which **advances** `progress` and `external_done` steps. | `200` `FlowResult` JSON | `404` (`Invalid flow specified`) |
| `/api/config/config_entries/flow/{flow_id}` | `POST` | `ConfigManagerFlowResourceView` (`:248-252`, `helpers/data_entry_flow.py:120-134`) | JSON object (`allow_empty=True`) | `200` `FlowResult` JSON | `400` `{"errors": {<field>: string \| string[]}}` (`InvalidData`), `404` (`Invalid flow specified`) |
| `/api/config/config_entries/flow/{flow_id}` | `DELETE` | `FlowManagerResourceView.delete` (`helpers/data_entry_flow.py:136-143`) | None | `200` `{"message": "Flow aborted"}` | `404` (`Invalid flow specified`) |
| `/api/config/config_entries/options/flow` | `POST` | `OptionManagerFlowIndexView` (`:277-295`) | `{"handler": "<entry_id>"}` (admin + `POLICY_EDIT`) | `200` `FlowResult` JSON | `400`, `404` |
| `/api/config/config_entries/options/flow/{flow_id}` | `GET\|POST\|DELETE` | `OptionManagerFlowResourceView` (`:297-318`) | Same as config flow resource view | `200` `FlowResult` / abort JSON | `400`, `404` |
| `/api/config/config_entries/subentries/flow` | `POST` | `SubentryManagerFlowIndexView` (`:320-358`) | `{"handler": ["<entry_id>", "<subentry_type>"]}` + optional `"subentry_id"` (reconfigure) | `200` `FlowResult` JSON | `400`, `404` |
| `/api/config/config_entries/subentries/flow/{flow_id}` | `GET\|POST\|DELETE` | `SubentryManagerFlowResourceView` (`:360-381`) | Same as config flow resource view | `200` `FlowResult` / abort JSON | `400`, `404` |

### WebSocket commands (`components/config/config_entries.py:64-75, 383-880`)

| WS Command | Auth | Request Payload | Result Shape | Notable Behavior |
|---|---|---|---|---|
| `config_entries/get` | User | Optional `domain`, `type_filter` | Array of `ConfigEntry.as_json_fragment` | Already in v1 (`integrations list`) |
| `config_entries/get_single` | Admin | `{"entry_id": "<id>"}` | `{"config_entry": <fragment>}` | `not_found` if missing. Fragment includes `supports_options`, `supports_reconfigure`, `supported_subentry_types` (`Record<string, {supports_reconfigure: boolean}>`), `disabled_by`, `reason`, `num_subentries`. |
| `config_entries/flow/progress` | Admin | `{}` | Array of `{flow_id, handler, context, step_id?}` | Lists only non-`user`, non-`reconfigure` flows (discovery, reauth). Has **no** top-level `title`; uses `context.title_placeholders` and `context.unique_id`. |
| `config_entries/ignore_flow` | Admin | `{"flow_id": "<id>", "title": "<title>"}` | `null` | Errors with `not_found` or `no_unique_id` when `context.unique_id` is absent. |
| `config_entries/disable` | Admin | `{"entry_id": "<id>", "disabled_by": "user" \| null}` | `{"require_restart": bool}` | `OperationNotAllowed` returns `{"require_restart": true}` with `success: true`. |
| `config_entries/update` | Admin | `{"entry_id": "<id>", title?, pref_disable_new_entities?, pref_disable_polling?}` | `{"config_entry": <fragment>, "require_restart": bool}` | Auto-reloads if `pref_disable_polling` changed while loaded. |
| `config_entries/subentries/list` | Admin | `{"entry_id": "<id>"}` | Array of `{subentry_id, subentry_type, title, unique_id}` | `not_found` if parent entry is missing. |
| `config_entries/subentries/delete` | Admin | `{"entry_id": "<id>", "subentry_id": "<id>"}` | `null` | `not_found` if entry or subentry is missing. |

### `FlowResultType` states (`homeassistant/data_entry_flow.py:29-39, 361-475, 758-963`)

1. **`form`**: Interactive input step. Contains `step_id`, `data_schema` (serialized by `probatio.to_field_list` + `add_visible_conditions_to_serialized_schema`, `helpers/data_entry_flow.py:53-60`; may be `null` or `[]` for confirmation-only forms, and may contain nested `expandable` / `section` items with nested `schema` lists), optional `errors` (`Record<string, string>`), `description_placeholders`, `last_step`, and `preview`.
2. **`menu`**: Branch choice step. Contains `step_id`, `menu_options` (either `string[]` such as `group`, or `Record<string, string>` mapping `step_id` to label), optional `sort`, and a generated `data_schema` expecting `{"next_step_id": "<option>"}`.
3. **`external`**: Out-of-band browser/OAuth step. Contains `step_id`, `url`, and optional `description_placeholders`. Note: HA's `AbstractOAuth2FlowHandler` encodes `state` as an HS256 JWT (`?state=eyJ...`).
4. **`external_done`**: Transient completion marker after the external callback completes (`async_external_step_done`). Polling `GET .../flow/{flow_id}` advances past it to `next_step_id`.
5. **`progress`**: Background async task running (`progress_action`, `step_id`, optional `description_placeholders`). Polling `GET .../flow/{flow_id}` returns `progress` while running or advances automatically once done.
6. **`progress_done`**: Unwrapped automatically inside `FlowManager.async_configure` (`while not result or result["type"] is FlowResultType.SHOW_PROGRESS_DONE`, `data_entry_flow.py:378-383`) except for deprecated flows without a `progress_task`; `ha-axi` handles it defensively by surfacing a `flows resume` hint.
7. **`abort`**: Terminal stop (`reason`, optional `description_placeholders`, `translation_domain`). Note: successful `reconfigure` flows (both config and subentry) terminate with `type: "abort", reason: "reconfigure_successful"`, not `create_entry`.
8. **`create_entry`**: Terminal creation. On config flows (`components/config/config_entries.py:165-169`), HA strips `data` and `context`, attaches `result` (`ConfigEntry.as_json_fragment`), and may attach `next_flow: [flow_type, flow_id]` (`config_entries.py:331`). On options and subentries flows (`helpers/data_entry_flow.py:37-43`), HA strips `data` and `context` and includes **no** `result` key (only `flow_id`, `handler`, `title`, `description`).

## Command Surface, AXI Ergonomics, and Secret Handling

### Command inventory (`src/features/integrations/`)

All commands accept `--profile <name>` and `--config <path>`. All write commands accept `--execute --confirm <digest>` and optional `--request-id <id>`. Resource identifiers (`<flow_id>`, `<entry_id>`, `<subentry_id>`, `<subentry_type>`, `--type`) are validated against `/^[A-Za-z0-9_-]{1,128}$/` before credentials are resolved (preventing REST path traversal/injection); `<domain>` uses existing `isDomain` (`src/core/output/command.ts:77`).

| Command | Effect | Grant ID | Upstream Call | Output & Contextual `help` |
|---|---|---|---|---|
| `integrations list [--domain <domain>]` | `read` | (none) | `WS config_entries/get` | `count`, `loaded`, `integrations[N]{domain,title,state,entryId}` or `0 results: no integration config entries` |
| `integrations get <entry_id>` | `read` | (none) | `WS config_entries/get_single` (+ `subentries/list` if `num_subentries > 0`) | Entry metadata, `supports_options`, `supports_reconfigure`, `supported_subentry_types`, `disabled_by`, `reason`, `subentries` summary, next-step hints |
| `integrations handlers [--type <type>] [--search <q>] [--all]` | `read` | (none) | `GET /api/config/config_entries/flow_handlers` | Capped at 100 by default with `count`, `total`, `handlers`, and `help` hint for `--search` / `--all` (AXI §2/§3) |
| `integrations flows list` | `read` | (none) | `WS config_entries/flow/progress` | `flows[N]{flowId,handler,source,stepId,ignorable}` + compact `placeholders`; `help` with `flows resume` and (when `ignorable`) `flows ignore` |
| `integrations subentries list <entry_id>` | `read` | (none) | `WS config_entries/subentries/list` | `subentries[N]{subentryId,subentryType,title,uniqueId}` or `0 results: no subentries for <entry_id>` |
| `integrations flows start <domain> [--reconfigure <entry_id>]` | `write` | `integrations.flow` | `POST /api/config/config_entries/flow` | Formatted `FlowResult` + exact next-step command |
| `integrations options start <entry_id>` | `write` | `integrations.flow` | `POST /api/config/config_entries/options/flow` | Formatted `FlowResult` + exact next-step command carrying `--kind options` |
| `integrations subentries start <entry_id> <subentry_type> [--reconfigure <subentry_id>]` | `write` | `integrations.flow` | `POST /api/config/config_entries/subentries/flow` | Formatted `FlowResult` + exact next-step command carrying `--kind subentries --entry-id <entry_id>` |
| `integrations flows resume <flow_id> [--kind config\|options\|subentries] [--entry-id <entry_id>]` | `write` | `integrations.flow` | `GET .../flow/{flow_id}` | Formatted `FlowResult` + exact next-step or undo command |
| `integrations flows step <flow_id> [--kind config\|options\|subentries] [--entry-id <entry_id>] [--menu-option <id> \| (--payload-file <path> \| --stdin)] [--secret-env <field>=<VAR>]... [--secret-file <field>=<path>]...` | `write` | `integrations.flow` | `POST .../flow/{flow_id}` | Formatted `FlowResult`; empty body `{}` allowed for confirmation-only forms; `--menu-option` mutually exclusive with payload/secret flags |
| `integrations flows abort <flow_id> [--kind config\|options\|subentries]` | `write` | `integrations.flow` | `DELETE .../flow/{flow_id}` | `aborted: true`, `flowId`, `kind` |
| `integrations flows ignore <flow_id> --title <title>` | `write` | `integrations.flow` | `WS config_entries/ignore_flow` | `ignored: true`, `flowId`, `title` |
| `integrations reload <entry_id>` | `write` | `integrations.manage` | `POST /api/config/config_entries/entry/{entry_id}/reload` | `entryId`, `state`, `requireRestart` |
| `integrations disable <entry_id>` / `integrations enable <entry_id>` | `write` | `integrations.manage` | `WS config_entries/disable` | Idempotent no-op (exit `0`) when already in target state; otherwise `entryId`, `disabledBy`, `requireRestart` |
| `integrations remove <entry_id>` | `write` | `integrations.delete` | `DELETE /api/config/config_entries/entry/{entry_id}` | `removed: true`, `entryId`, `requireRestart`; verified `not_found` via `get_single` |
| `integrations subentries delete <entry_id> <subentry_id>` | `write` | `integrations.delete` | `WS config_entries/subentries/delete` | `deleted: true`, `entryId`, `subentryId`; verified absent via `subentries/list` |

### Non-interactive multi-step walkthrough

1. **Form schema rendering:** `data_schema` is normalized into a compact TOON table `fields[N]{name,type,required,secret,default,visible}`. Nested `section` (`expandable`) schemas are flattened recursively with dotted names (for example `auth.api_key`) and a `nested: true` note indicating nested JSON object structure. A field is flagged `secret: true` if its selector is `text` with `type: "password"` OR its name matches `SECRET_KEY` (`src/core/credentials/redact.ts:8`). Non-trivial selector constraints (enum options, numeric min/max/step) and `description_placeholders` / `last_step` are included only when present.
2. **Menu rendering:** `menu_options` (whether `string[]` or `Record<string, string>`) is rendered as `options[N]{stepId,label}` (omitting HA's redundant `next_step_id` `data_schema`), with `help` suggesting `ha-axi integrations flows step <flow_id> --menu-option <stepId> ...`.
3. **External / OAuth steps:** When `type: "external"` is returned, `ha-axi` outputs `type: external`, `flowId`, `stepId`, `url` (with OAuth `state=` JWT preserved on stdout while registered secrets and secret query keys stay scrubbed), and explicit `help` lines instructing the agent to hand the URL to a human, then run `ha-axi integrations flows resume <flow_id> ...` (or `flows abort` to cancel). `ha-axi` never launches a browser or automates OAuth.
4. **Progress steps:** When `type: "progress"` is returned, `ha-axi` outputs `type: progress`, `flowId`, `stepId`, `progressAction`, and `help` pointing to `ha-axi integrations flows resume <flow_id> ...`.
5. **Chained flows (`next_flow`):** When `create_entry` includes `next_flow: [flowType, nextFlowId]`, `ha-axi` maps `config_flow -> config`, `options_flow -> options`, `config_subentries_flow -> subentries` and emits the exact `flows resume <nextFlowId> --kind <kind>` command in `help`.
6. **Reconfigure completion:** When `type: "abort"` has `reason: "reconfigure_successful"`, `ha-axi` reports `completed: true` (exit `0`) and emits `integrations get <entry_id>` (or `subentries list <entry_id>`) in `help`.

### Secret handling in flow fields

- **Boundary-safe resolution:** `resolveFlowSecret(ref, host, files, redactor)` lives in `src/core/credentials/config.ts` (the sole `ENV_OWNER` allowed to read `host.env` under `scripts/checks/boundaries.ts:17,59-71`).
- **Binding syntax:** `--secret-env <field>=<VAR>` and `--secret-file <field>=<path>` (repeatable). `<field>` supports top-level keys and dotted section paths (rejecting `__proto__`, `constructor`, `prototype`, empty segments, and duplicate keys across payload/`--secret-env`/`--secret-file` with `INVALID_ARGUMENT`).
- **Exfiltration guard:** `<VAR>` must match `/^[A-Za-z_][A-Za-z0-9_]*$/` and MUST NOT start with `HA_AXI_` (blocking exfiltration of `HA_AXI_TOKEN` or runtime flags into third-party integration fields). `--secret-file` validates absolute paths via `filePathProblem` and reads through `PrivateFiles.read(path, "secret", true)` (enforcing `0600`, no symlinks, and Windows DACL).
- **Redaction without digest corruption:** Secret-bound fields appear in preview output only as `[SECRET env:VAR]` or `[SECRET file:/path]`. Resolved values are passed to `redactor.register(value)` only when `value.length >= 8`, preventing short PINs (like `"1234"`) from corrupting `--confirm` digests, `flow_id`, or `writes.log`. Values are merged into the canonicalized JSON body (`canonicalJson`) in memory for digest hashing and dispatch, and are never echoed to stdout or `writes.log`.
- **Hosted Artium contract:** Artium's host adapter enforces the same per-call `TMPDIR` confinement on `--secret-file` as on `--payload-file` and allowlists or blocks `--secret-env`.

## Safety, Write Lifecycle, Journal, and Undo

### Write lifecycle and error mapping

Every dedicated write command runs through `runWrite` (`src/core/writes/coordinator.ts`) with:
- Pre-credential validation of all flags, IDs, and JSON/secret bindings.
- Preview (allowed under `HA_AXI_READ_ONLY=true`) returning `confirm` (`<issuedAtEpoch>.<sha256>`, 300s TTL) and `expiresAt` with zero mutating requests. `flows step`, `flows resume`, and `flows abort` use stateless local previews and **never** call `GET .../flow/{flow_id}` during preview.
- Execution gated on `HA_AXI_READ_ONLY !== true`, `writes.allowWrites === true`, exact `grantId`, valid `--confirm`, and pre-dispatch fsynced `intent` in `writes.log`.

| Upstream Error | HTTP / WS Source | Mapped `AxiError` Code | Exit Code | Behavior |
|---|---|---|---|---|
| Flow schema validation failure | `POST .../flow/{id}` HTTP `400` `{"errors": {...}}` | `INVALID_ARGUMENT` | `2` | Prints field errors (supports both `string` and `base: string[]`); flow stays open |
| Unknown step on flow start | `POST .../flow` HTTP `400` JSON `message` | `INVALID_ARGUMENT` | `2` | Prints redacted message |
| Failed integration dependencies | `POST .../flow` HTTP `400` `text/plain` `Failed dependencies ...` | `UPSTREAM_ERROR` | `6` | Prints redacted dependency list |
| Unknown handler / flow / entry | HTTP `404` or WS `not_found` | `NOT_FOUND` | `5` | Actionable hint to re-check `handlers`, `flows list`, or `integrations list` |
| Entry cannot be reloaded | `POST .../reload` HTTP `403` `Entry cannot be reloaded` | `NOT_EDITABLE` | `5` | Explains entry state is non-recoverable or does not support unload; suggests HA restart |
| Non-admin token | HTTP `403` (other) or WS `unauthorized` | `FORBIDDEN` | `3` | Admin-token hint |
| Flow has no `unique_id` on ignore | WS `config_entries/ignore_flow` error `no_unique_id` | `NOT_EDITABLE` | `5` | Explains discovered flow cannot be ignored without a `unique_id` |
| Inline form errors | `POST .../flow/{id}` HTTP `200` `type: "form"` with `errors` | (none, exit `0`) | `0` | Returns `outcome: executed_verified`, `step.errors`, and exact retry `flows step` command in `help` |

### Readback, journal, and undo story

- **Config flow `create_entry`:** Readback calls `WS config_entries/get_single` for `result.entry_id` -> `executed_verified`, printing the exact undo command `ha-axi integrations remove <entry_id>` in `help`.
- **Subentry flow `create_entry`:** When `--entry-id <entry_id>` is passed (automatically carried forward in `help` hints from `subentries start`), `before()` snapshots existing `subentry_id`s via `WS config_entries/subentries/list`. After `create_entry`, readback diffs the list; if exactly one new `subentry_id` appears -> `executed_verified` with undo command `ha-axi integrations subentries delete <entry_id> <subentry_id>`. If `--entry-id` was omitted or concurrent changes added multiple subentries -> `executed_unverified` with `integrations subentries list <handler[0]>` in `help`.
- **Options flow `create_entry`:** Readback calls `WS config_entries/get_single` on `handler` (`entry_id`) -> `executed_unverified` (HA does not expose `entry.options` over the API to verify field values), with `help` noting that undo is re-running `ha-axi integrations options start <entry_id>`.
- **Entry `remove` and `subentries delete`:** Verified absent via `get_single` (`not_found`) and `subentries/list` -> `executed_verified` (or `READBACK_MISMATCH`, exit `6`, if still present).
- **`--request-id` replay and `UNKNOWN_OUTCOME` (exit `7`):** Preserves existing single-dispatch semantics. Because `flow_id` is ephemeral and `replay()` returns journal metadata, `UNKNOWN_OUTCOME` guidance instructs the agent to run read-only `integrations list` / `integrations get` / `integrations subentries list` first to check whether the entry was created, and only then run `integrations flows resume <flow_id>` if needed.

## Verification Plan: Offline Fakes and Disposable Container Probes

### Offline fakes (`test/support/fake-ha.ts` and Vitest suite)

All offline tests run under `pnpm run check` with `test/support/network-guard.ts` blocking non-loopback connections, using `virtualClock`, `gate`/`until`, and `next`/`handle` (zero real timers or `delayMs`). Extend `FakeHa`'s `WsReply.frames` signature backwards-compatibly to `(id: number, message: Record<string, unknown>) => readonly unknown[]` so WS mocks can branch on `entry_id`, `flow_id`, `subentry_id`, and `domain`. Keep synthetic v2 flow fixtures in `test/support/` separate from evidence-pack fixtures in `test/fixtures/`.

Split tests across 4 files to stay under `TYPE-007` (1,000 lines):
1. `test/integrations-reads.test.ts`: `list` (`--domain`, empty state), `get` (with/without subentries, `not_found`), `handlers` (default 100 cap, `--search`, `--all`, `--type`), `flows list` (discovery/reauth, `ignorable` true/false, empty state), `subentries list`.
2. `test/integrations-flows.test.ts`: All 8 `FlowResultType` states (`form` single/multi-step/empty/nested `section`/conditional `visible`/HTTP 400 `errors`/HTTP 200 inline `errors`; `menu` list & dict options + `--menu-option`; `external` OAuth `state=` JWT preservation + `external_done` via `flows resume`; `progress` -> `progress_done` -> `create_entry`; `abort` + `reconfigure_successful` + explicit `flows abort` DELETE + 404; `create_entry` config with `next_flow`, options without `result`, subentry with `--entry-id` diff and without `--entry-id`; discovery `flows resume` and `flows ignore` including `no_unique_id`).
3. `test/integrations-lifecycle.test.ts`: `reload` (success, `require_restart: true`, HTTP 403 `OperationNotAllowed` -> `NOT_EDITABLE`), `disable`/`enable` (idempotent no-op, state change, `require_restart`), `remove` (verified `not_found`, `READBACK_MISMATCH`), `subentries delete`, plus raw fallback unlocking and `GET .../flow/{id}` write classification in `test/raw-api.test.ts` and `test/raw-ws.test.ts`.
4. `test/integrations-secrets.test.ts`: `--secret-env` (valid, missing, `HA_AXI_*` refused, dotted section path), `--secret-file` (valid, trailing newline strip, UTF-8/PEM, insecure permissions -> `CONFIG_INSECURE`, relative path refused), argv secret refusal, duplicate key refusal, short PIN (`"1234"`) not corrupting `--confirm` or `writes.log`, digest mismatch when secret value changes between preview and execute, `HA_AXI_READ_ONLY=true`, grant checks, `virtualClock` confirmation expiry, and `--request-id` replay/`UNKNOWN_OUTCOME`.

### Disposable Home Assistant container live probe plan (not run in this task)

No Home Assistant container or real instance is started in this task. When approved for Stage 4 execution, `scripts/probe-config-flows.ts` (adhering to `TYPE-006`, `TYPE-007`, `typecheck`, and `lint`) will execute against an isolated disposable container only, with zero contact with the owner's Home Assistant:

1. **Isolated container launch:**
   - Image: `ghcr.io/home-assistant/home-assistant:2026.11.3`.
   - Port binding: `-p 127.0.0.1:0:8123` (ephemeral loopback port, never `0.0.0.0`).
   - Minimal mounted `/config/configuration.yaml` without `default_config:` (disabling `ssdp`, `zeroconf`, `dhcp`, and `cloud` so the container never scans or discovers the host's LAN). Loads only `config:`, `local_todo:`, `group:`, `workday:`, and `ha_axi_probe:`.
   - Isolated temp `HA_AXI_CONFIG` (with `allowInsecureHttp: true` for `http://127.0.0.1:<port>` and `integrations.*` grants) and isolated temp `HA_AXI_WRITE_LOG`; never touches `~/.config/ha-axi/` or `~/.local/state/ha-axi/`.
   - Deterministic `try/finally` + `SIGINT`/`SIGTERM` trap running `docker rm -f <container>` and deleting temp config/token directories.
2. **Automated 3-step onboarding bootstrap:**
   - Poll `GET /api/onboarding` until ready (bounded timeout).
   - `POST /api/onboarding/users` to create throwaway admin user and obtain `auth_code`.
   - `POST /auth/token` to exchange `auth_code` for short-lived access token, then WS `auth/long_lived_access_token` to mint a throwaway LLAT written to a `0600` temp file, and complete remaining onboarding steps (`core_config`, `analytics`, `integration`).
3. **Built-in zero-hardware probes (real HA integrations):**
   - `local_todo`: `flows start` -> single-step `form` -> `create_entry` -> `integrations get` -> `reload` -> duplicate `flows start` + `step` (`abort: already_configured`) -> `remove` (verified absent).
   - `group`: `flows start` -> `menu` (`--menu-option`) -> `form` -> `create_entry` -> `options start` -> `flows step` -> `remove`.
   - `workday`: multi-step `form` -> `create_entry` -> `options start` -> `disable` -> `enable` -> `remove`.
4. **Synthetic custom component probe (`/config/custom_components/ha_axi_probe/`):**
   - Deterministically tests `external` (loopback HTTP callback completing `external_done` -> `flows resume`), `progress` (short asyncio task -> `flows resume`), `subentries` (add + reconfigure + `subentries list` + `subentries delete`), `TextSelector(type="password")` field with `--secret-env`/`--secret-file`, `reconfigure` (`abort: reconfigure_successful`), `next_flow` chaining, and discovery-started flows (`flows list` + `flows resume` + `flows ignore`, both with and without `unique_id`).
5. **Evidence record:** Save sanitized probe summary to `docs/commissioning/v2-config-flows-disposable.md`.

## Build Stages

**Live environment:** Isolated disposable Docker container `ghcr.io/home-assistant/home-assistant:2026.11.3` on `127.0.0.1` (zero contact with the owner's Home Assistant).
**Verification command:** `pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check` (and `pnpm run registry:generate` in every stage that edits `feature.ts` or `src/core/registry/types.ts`).
**When a check fails:** Stop, diagnose root cause, fix the code or design, and re-run the full gate; never skip or relax a check.

| Stage | What runs end to end | Files touched | Live check | Offline checks |
|---|---|---|---|---|
| **Stage 1: Feature migration, reads & raw unlocking** | `integrations` feature folder with `list`, `get`, `handlers`, `flows list`, `subentries list`; raw fallback unlocking (`classify.ts`, `ws.ts`); updated `--help` and registry | `src/features/integrations/{feature,commands}.ts`, `src/features/diagnostics/*`, `src/features/raw/classify.ts`, `src/core/transport/ws.ts`, `src/cli.ts`, `src/generated/registry.ts`, `artium-inventory.json`, `test/{cli,raw-api,raw-ws,integrations-reads}.test.ts`, `test/support/fake-ha.ts` | Read-only smoke against disposable container (or deferred to Stage 4) | `pnpm run check` + `integrations-reads.test.ts` |
| **Stage 2: Flow engine & secret injection** | `resolveFlowSecret` in `credentials/config.ts`; `WritePlan` (`onError`, `preview`, `Readback.help`, `canonicalJson`) in `coordinator.ts`; `flows start/resume/step/abort/ignore`, `options start`, `subentries start`, schema formatter, OAuth `state=` JWT preservation | `src/core/credentials/config.ts`, `src/core/writes/coordinator.ts`, `src/core/registry/types.ts`, `src/features/integrations/{flows,schema}.ts`, generated registry/inventory/schema, `test/{integrations-flows,integrations-secrets}.test.ts` | End-to-end flow walkthrough on disposable container in Stage 4 | `pnpm run check` + all 8 `FlowResultType` fakes + secret & write-gate matrix |
| **Stage 3: Entry lifecycle, docs & Artium contract** | `reload`, `disable`, `enable`, `remove`, `subentries delete`, undo hints, `SKILL.md`, `docs/design/design.md` (including Artium `--secret-file`/`--secret-env` contract), regenerated inventory/schema | `src/features/integrations/lifecycle.ts`, `skills/ha-axi/SKILL.md`, `docs/design/design.md`, generated artifacts, `test/integrations-lifecycle.test.ts` | Full lifecycle + undo on disposable container in Stage 4 | `pnpm run check` + `pnpm run check:artium` (when `ARTIUM_AXI_REPO` is set) |
| **Stage 4: Disposable-container live probe** | `scripts/probe-config-flows.ts` + synthetic `ha_axi_probe` component run against `ghcr.io/home-assistant/home-assistant:2026.11.3` on loopback; sanitized record in `docs/commissioning/` | `scripts/probe-config-flows.ts`, `docs/commissioning/v2-config-flows-disposable.md` | Full live probe run passing with clean container teardown | `pnpm run check` (ensuring probe script passes `TYPE-006`, `TYPE-007`, `typecheck`, `lint`) |

## Engineering Panel Review and Builder Check

An independent 3-reviewer panel audited the draft design against `home-assistant/core@2026.11.3` and the `ha-axi` codebase before finalizing this report. All findings were folded into the design above:

| Reviewer | Key Findings Surfaced | How Resolved in This Design |
|---|---|---|
| **Security & Write-Safety Reviewer** | (1) `Redactor` JWT pattern mangles HA OAuth `state=eyJ...` URLs; (2) `--secret-env` could exfiltrate `HA_AXI_TOKEN` and `--secret-file` lacked Artium `TMPDIR` contract; (3) `Redactor.register` with short PINs (`"1234"`) corrupts `--confirm` and `writes.log`; (4) `coordinator.ts` could not map HTTP 400 validation errors; (5) preview must never call `GET .../flow/{id}`. | Narrow stdout-only exemption for `external.url` `state=` JWT; block `HA_AXI_*` on `--secret-env` and document Artium `TMPDIR` confinement; minimum length 8 for `Redactor.register` + structural `[SECRET ...]` masking; `WritePlan.onError`, `WritePlan.preview`, `Readback.help`, `canonicalJson`; stateless local previews for `step`/`resume`/`abort`. |
| **HA Protocol & AXI Ergonomics Reviewer** | (1) `--show-advanced` is deprecated and ignored in HA Core `2026.11.3`; (2) `subentries` `create_entry` readback lacked `entry_id` on `flows step`; (3) `WS config_entries/flow/progress` has no `title` field; (4) `menu_options` can be `list \| dict` and `data_schema` can contain nested `section` (`expandable`) fields; (5) `integrations handlers` returns ~1,500+ domains; (6) reconfigure ends in `abort: reconfigure_successful`; (7) plural `flows` naming consistency. | Removed `--show-advanced`; added `--entry-id` carried forward in `help` hints; rendered `context.title_placeholders` + derived `ignorable`; supported `list \| dict` menus and recursive `section` flattening + dotted secret paths; capped `handlers` at 100 with `--search`/`--all`; handled `reconfigure_successful` and `next_flow`; standardized on plural `integrations flows ...`. |
| **Fresh Builder & Testability Reviewer** | (1) `TYPE-009` forbids `process.env` outside `src/core/credentials/`; (2) `resolveToken` rejects spaces/UTF-8/PEM keys; (3) path-interpolated IDs needed explicit validation; (4) `FakeHa` `WsReply.frames` lacked incoming message payload; (5) `WS_READS` is in `src/core/transport/ws.ts`, `test/cli.test.ts`/`raw-*.test.ts` need updates, and `registry:generate` must run in every stage; (6) disposable container needed no `default_config:`, explicit 3-step onboarding LLAT bootstrap, and signal-trapped cleanup. | Added `resolveFlowSecret` in `src/core/credentials/config.ts`; specified ID regex `/^[A-Za-z0-9_-]{1,128}$/`; extended `FakeHa` `WsReply.frames` to `(id, message)`; corrected file paths, test updates, and per-stage `registry:generate`; hardened disposable container isolation, onboarding, and cleanup. |

## Left to the Builder and Out of Scope

### Left to the builder
- Internal helper decomposition inside `src/features/integrations/` (provided every file stays under 1,000 lines, has zero comments per `TYPE-006`, and passes `check:boundaries` and `check:layout`).
- Exact TOON table column widths and truncation thresholds for long `description_placeholders` values (keep default output compact per AXI §2/§3).
- Exact implementation of the synthetic `ha_axi_probe` custom component mounted into the disposable container in Stage 4 (must be self-contained, zero external network calls, MIT-clean).

### Out of scope
- **Supervisor add-ons and OS management (`hassio/*`, `supervisor/*`):** HAOS-only, separate API surface and blast radius.
- **Backups (`backup/*`):** Recommended as a separate v2.1 design (Decision D3).
- **HACS (`hacs/*`):** Unofficial third-party custom integration API.
- **User and auth management (`auth/*`, `config/auth/*`, `config/auth_provider/*`):** High-risk security domain orthogonal to integrations.
- **Direct `/config/*.yaml` edits:** Not exposed by Home Assistant Core REST or WebSocket APIs.
- **Browser automation or OAuth login scraping:** `ha-axi` surfaces `type: "external"` URLs for human handoff and never automates login flows.
- **Live testing on the owner's production Home Assistant:** Strictly excluded without separate explicit owner approval.