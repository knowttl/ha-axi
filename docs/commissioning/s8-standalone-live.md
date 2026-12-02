# S8 standalone live commissioning record

This record is separate from the offline `pnpm run check` gate.
It covers the standalone half of `S8` only.
The Artium half (hosted dispatch, `CRED-008` and the inventory re-sync) is still open; see [what remains](#what-remains-for-the-artium-half).

## Run

| Item | Value |
|---|---|
| Run ID | `20261201_c7e4` (every created object carries this suffix, or `20261201_c7e5` for the repo-build comparison) |
| Window | 2026-12-02T00:50Z to 2026-12-02T01:05Z |
| Target | One live Home Assistant instance, Core `2026.11.3`, state `RUNNING`, 210 components |
| Package under test | `@knowttl/ha-axi@0.1.0-alpha.6` installed from npm into a temporary prefix |
| Comparison | The repository build at `0.1.0-alpha.6` (the same version), see [repo build comparison](#repo-build-comparison) |
| Credential | A dedicated administrator Long-Lived Access Token, passed only through a `{"file": ...}` SecretRef and deleted after the run |
| Profile | `allowInsecureHttp` with the instance's RFC 1918 IP origin, and every dedicated write grant |
| Owner approval | Real writes against the live instance for every probe, including the scene config writes and the device registry update, on 2026-12-01 |

The Home Assistant OS and Supervisor versions were not re-read in this run.
The pack's `P-001` record for the same instance lists HAOS `18.2` and Supervisor `2026.11.0`.

## Backup before the first write

| Item | Value |
|---|---|
| Backup ID | `3f263c48` |
| Backup name | `ha-axi S8 pre-commissioning 20261201_c7e4` |
| Created | 2026-12-01T17:50:26-07:00 (2026-12-02T00:50:26Z) |
| Contents | Home Assistant Core configuration, database, 5 add-ons, and the `ssl`, `addons/local`, `share` and `media` folders |
| Size | 32,430,080 bytes on the local backup agent, unencrypted |
| Taken with | A direct authenticated WebSocket `backup/generate` command |

`ha-axi` cannot create backups, because the `backup/*` command family is a v2-deferred family that the raw `ws` fallback refuses, so this one step used a direct authenticated call.
The instance was confirmed first with `ha-axi doctor` and `ha-axi status`.
No write was sent before the backup reported `completed`.

## Result summary

Every case below passed.
No defect was found in `ha-axi`, so this change carries no source change and no new offline test.
Every probe change was cleaned up or restored, and the restore was verified by reading the state back (see [cleanup verification](#cleanup-verification)).

## Read-only replay

| Case | Commands | Result | Notes |
|---|---|---|---|
| `AC-001` | `doctor`, `status` | pass | Version, `RUNNING` and component count reported. The `401` and `1010` mappings stay offline-only, because a live bad-token request would add a failed-login record and risk an IP ban. |
| `AC-002` | `config check` | pass | `result: valid`. The warnings field carried one pre-existing platform error of a custom integration. |
| `AC-003` | `logs list --level warning` | pass | 18 grouped entries with source file and occurrence count. |
| `AC-004` | `repairs list`, `integrations list` | pass | The instance has active repairs, so the explicit zero-results state stays covered offline. Integrations list domain and state. |
| `AC-005` | `template render` | pass | The `text/plain` reply was returned without a JSON parse error. |
| `AC-006` | `history get sun.sun --since 1h` | pass | Timeline rows with timestamps and states. |
| `AC-031` | `logbook list --entity sun.sun --since 1h` | pass | One entry. The empty-window state stays covered offline. |
| `AC-007` | `states list --domain`, `states get` | pass | A missing entity exits `5` with `NOT_FOUND`. |
| `AC-009` | `actions list --domain input_boolean` | pass | Action names, descriptions and target schemas. |
| `AC-012` | `automations list`, `get`, `traces`, `trace-get` | pass | Six UI automations, so the YAML-only `NOT_EDITABLE` branch could not be observed live. An unknown ID returns `NOT_FOUND`. |
| `AC-014` | `scripts list`, `get` | pass | One UI script, so the YAML-only `NOT_EDITABLE` branch could not be observed live. |
| `AC-015` | `scenes list` | pass | The empty list prints `0 results: no scenes`. |
| `AC-016` | `registries entities`, `devices`, `areas`, `floors`, `labels list` | pass | Compact tables with counts and stable IDs. |
| `AC-019` | `helpers list` | pass | The empty collection prints `0 results: no helpers`. Populated collections are covered by `AC-020`. |
| `AC-021` | `dashboards list`, `get`, `resources` | pass | The default overview (`url_path: null`) is a strategy dashboard, and the storage dashboards list as `storage`. |
| `AC-023` | `api GET /api/calendars`, `api GET /api/` | pass | `/api/calendars` returned vendor status `404` with the body, and `/api/` returned `200`. |
| `AC-025` | `ws get_config` | pass | Allowlisted read demultiplexed by `id`. |
| `AC-027` | bare `ha-axi` | pass | Version, 147 entities by domain, repairs and recent warnings. |
| `CRED-008` | Artium HTTPS `doctor` and preview | pending | Artium half. |

## Approved self-cleaning writes

Each case checked the absence of its target before creating it, and every create, update and delete ended `executed_verified` unless noted.

| Case | Probes closed | Result | What was exercised |
|---|---|---|---|
| `AC-011` | `P-010` | pass | `states set` on a new `sensor.ha_axi_probe_<run>`, then raw `api DELETE /api/states/<id>` and a `404` check. |
| `AC-028` | `P-026` | pass | `events fire` with a payload, `executed_unverified` with the acknowledgement message. |
| `AC-029` | `P-024` | pass | `scripts create`, `get`, `update`, `delete`, then `NOT_FOUND`. |
| `AC-013` | none | pass | `automations create`, a repeated create refused with `ALREADY_EXISTS`, `update`, a stale preview refused with `CONFIRMATION_MISMATCH`, `delete`, then `NOT_FOUND`. |
| `AC-017` | none | pass | `registries labels create`, `update`, `delete`. |
| `AC-018` | `P-017`, `P-017E`, `P-017D` | pass | Floor and area create, update and delete. An entity label assignment and removal plus a rename on a temporary `input_boolean`. A device label assignment and removal, see the note below. |
| `AC-010` | none | pass | `actions call` with an entity target (`input_boolean.toggle`, state `off` to `on` verified), non-entity targets (`persistent_notification.create` and `dismiss`, `executed_unverified`), an unchanged-state target with `--return-response` (`weather.get_forecasts`, response data returned). |
| `AC-020` | `P-019B` | pass | All nine helper types: create with an icon, read-modify-write `update` that kept the icon and the omitted fields, `--clear-icon` that removed it, `delete` and an absence check. |
| `AC-022` | `P-021B` | pass | `dashboards create`, metadata `update` of the title, `save` of views, `save` of a strategy, `STRATEGY_OVERWRITE_REFUSED` without `--replace-strategy`, a stale preview refused with `CONFIRMATION_MISMATCH`, `save --replace-strategy` with readback, `delete`. |
| `AC-030` | `P-014`, `P-025` | pass | `scenes create`, `get`, `update`, `delete`, then `NOT_FOUND`, targeting a temporary `input_boolean`. |
| `AC-024`, `AC-025` writes | `P-022W`, `P-023W` | pass | Raw `api POST /api/events/<type>` and raw `ws config/label_registry/create` then `delete`. Under `HA_AXI_READ_ONLY=true` the raw write is refused with `WRITE_DISABLED` before any request. |

Notes on deviations from the pack's replay procedure:

- The procedure describes raw writes passing a preview and `--execute --confirm` gate. The amended design removed that gate and the `api.raw.write` and `ws.raw.write` grants, so raw writes were sent directly and only `HA_AXI_READ_ONLY=true` refuses them.
- The scene probes ran on the live instance with owner approval instead of a disposable container. The instance had no scenes at all, so no unrelated scene could be assigned an ID, and the pre-write backup covers the scene storage.
- The device registry probe (`P-017D`) used the instance's built-in `Sun` service device instead of a disposable test device. Its labels were set to one temporary label and then back to the original empty list. A field-by-field comparison with the pre-probe record found it identical except for the registry's own `modified_at` timestamp, which Home Assistant sets on every update and cannot be restored.
- The unauthenticated reachability check made by the operator before the first `ha-axi` call created Home Assistant's built-in failed-login notification. It was dismissed through `actions call persistent_notification.dismiss`, and the persistent notification list is empty again.

## Write journal

The run wrote 96 journal intents.
91 ended `executed_verified` and 5 ended `executed_unverified`: one `events fire`, three non-entity or response `actions call` writes, and the dismissal of the failed-login notification.
`writes pending` listed no pending or unknown entry afterwards, and the journal contained no token.

## Repo build comparison

The repository build reports `0.1.0-alpha.6`, the same version as the published package.
Twenty-one read commands gave identical output on both builds, except one `last_changed` timestamp on a live entity.
The repo build then completed write cycles for two helper types (`timer`, `input_select`), a label, a script and a synthetic state under run ID `20261201_c7e5`, all `executed_verified`, with the state read back clean afterwards.

## Cleanup verification

After the last probe, these were compared with the pre-write read of the same commands: the entity, device, area, floor and label registries, helpers, dashboards, scripts, scenes, automations and the full entity ID list.
All were identical.
No `ha_axi_probe_*` object remains.
The temporary token file, local profile, route workaround and scratch outputs were removed from the commissioning machine.

## Observations (not defects)

- A plain `http://` origin with a private DNS name (not `.local`, not a single label) is refused by design, so the profile used the instance's RFC 1918 IP.
- `dashboards get --url-path <deleted path>` returns `NOT_FOUND` with the message `has no saved config`, because Home Assistant answers `config_not_found` for both a missing dashboard and one with no saved config.
- `AC-012` and `AC-014` cannot show the YAML-only `NOT_EDITABLE` branch live on an instance whose automations and scripts are all UI-defined, and `AC-004`, `AC-019` and `AC-031` cannot show both their empty and populated states on one instance, so those branches rely on the offline fixtures.

## What remains for the Artium half

- Publish a release and re-sync the `artium-axi` inventory so Artium pins a version with `S2` to `S7`.
- Live `CRED-008`: `doctor` and a preview under `HA_AXI_READ_ONLY=true` through Artium's HTTPS path, which needs an HTTPS origin for the instance because hosted Artium refuses `http://`.
- The Artium dispatch proof for the dedicated writes: execution refused under `HA_AXI_READ_ONLY=true` and on a wrong grant, and authorized execution with the exact grant.
- Re-run the write cycles above through Artium with a new run ID, using the same backup-first and verify-restore procedure.
