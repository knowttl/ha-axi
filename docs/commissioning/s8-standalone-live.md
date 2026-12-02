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

Standalone commissioning did not fully pass.
Every case passed except `P-017D` (the device registry update), which is recorded as failed, and the run broke the stop-on-unexpected-change rule once (see [unexpected change](#unexpected-change-and-the-stop-rule)).
No defect was found in `ha-axi`, so this change carries no source change and no new offline test.
Every created probe object was deleted and verified absent, and every existing object was verified unchanged except for two exceptions that are not exactly restored: the `Sun` device's `modified_at` timestamp, and the failed-login notification, whose prior state was never read (see [cleanup verification](#cleanup-verification)).
The `AC-018` case is failed as a whole because it includes `P-017D`.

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
| `AC-018` | `P-017`, `P-017E` | pass | Floor and area create, update and delete (`P-017`). An entity label assignment and removal plus a rename on a temporary `input_boolean`, then the helper and label deleted (`P-017E`). |
| `AC-018` | `P-017D` | **fail** | The device label assignment and removal on the existing `Sun` service device read back correctly, and its labels were restored to the original empty list. The registry's own `modified_at` timestamp changed and cannot be restored, so the existing object was not restored exactly. The probe stays failed and pending until it is run against a disposable test device. |
| `AC-010` | none | pass | `actions call` with an entity target (`input_boolean.toggle` on the temporary `input_boolean.ha_axi_probe_flag_<run>`, created for the case with `helpers create`, state `off` to `on` verified), non-entity targets (`persistent_notification.create` and `dismiss` of the notification `ha_axi_probe_<run>`, `executed_unverified`), an unchanged-state target with `--return-response` (`weather.get_forecasts`, response data returned, no state change). Cleanup readback: the toggled helper was deleted (`helpers delete`, `executed_verified`), `states get input_boolean.ha_axi_probe_flag_<run>` then returned `NOT_FOUND`, `helpers list` matched the pre-write list, and the persistent notification list held no `ha_axi_probe_<run>` entry. |
| `AC-020` | `P-019B` | pass | All nine helper types: create with an icon, read-modify-write `update` that kept the icon and the omitted fields, `--clear-icon` that removed it, `delete` and an absence check. |
| `AC-022` | `P-021B` | pass | `dashboards create`, metadata `update` of the title, `save` of views, `save` of a strategy, `STRATEGY_OVERWRITE_REFUSED` without `--replace-strategy`, a stale preview refused with `CONFIRMATION_MISMATCH`, `save --replace-strategy` with readback, `delete`. |
| `AC-030` | `P-014`, `P-025` | pass | `scenes create`, `get`, `update`, `delete`, then `NOT_FOUND`, targeting a temporary `input_boolean`. |
| `AC-024`, `AC-025` writes | `P-022W`, `P-023W` | pass | Raw `api POST /api/events/<type>` and raw `ws config/label_registry/create` then `delete`. Under `HA_AXI_READ_ONLY=true` the raw write is refused with `WRITE_DISABLED` before any request. |

Notes on deviations from the pack's replay procedure:

- The procedure describes raw writes passing a preview and `--execute --confirm` gate. The amended design removed that gate and the `api.raw.write` and `ws.raw.write` grants, so raw writes were sent directly and only `HA_AXI_READ_ONLY=true` refuses them.
- The scene probes ran on the live instance with owner approval instead of a disposable container. The instance had no scenes at all, so no unrelated scene could be assigned an ID, and the pre-write backup covers the scene storage.
- The device registry probe (`P-017D`) used the instance's built-in `Sun` service device instead of a disposable test device, and is recorded as failed. Its labels were set to one temporary label and then back to the original empty list, and a field-by-field comparison with the pre-probe record found every field equal except the registry's own `modified_at` timestamp. Home Assistant sets that timestamp on every update, so the existing object cannot be restored exactly. The task required exact restoration and an immediate stop for an unrestorable change. The probe is only restorable on a disposable device, and the run continued past it into the repository build comparison instead of stopping.

## Unexpected change and the stop rule

An unauthenticated reachability check (`GET /api/` without a token, returning `401`) was sent while a local routing problem was being worked around.
It was sent about 20 seconds before the backup completed, and Home Assistant recorded the failed login as a persistent notification with ID `http-login` (created 2026-12-02T00:50:05Z).
This was an unintended live state change, and the run did not stop for it:

- The failed-login warning appeared in the `AC-003` log output, and was not recognised as the run's own side effect at that point.
- The notification itself was identified as the run's own change when the persistent notification list was read during the `AC-010` case.
- The backup, the whole read-only replay and every write case through `AC-010` ran after the change was made, and the dashboard, raw write, scene and device cases and the repository build comparison ran after it was identified.
- Recovery happened only at the end of the run: the notification was dismissed with `actions call persistent_notification.dismiss`, then the persistent notification list read back as empty.
- The list was not read before the check, so an earlier `http-login` notification that the check may have replaced cannot be ruled out, and the prior state is not proven restored.

The change is benign, but the run did not meet the stop-on-unexpected-change requirement.

## Write journal

The run wrote 96 journal intents.
91 ended `executed_verified` and 5 ended `executed_unverified`: one `events fire`, three non-entity or response `actions call` writes, and the dismissal of the failed-login notification.
`writes pending` listed no pending or unknown entry afterwards, and the journal contained no token.

## Repo build comparison

The repository build reports `0.1.0-alpha.6`, the same version as the published package.
Twenty-one read commands gave identical output on both builds, except one `last_changed` timestamp on a live entity.
The repo build then completed write cycles for two helper types (`timer`, `input_select`), a label, a script and a synthetic state under run ID `20261201_c7e5`, all `executed_verified`, with the state read back clean afterwards.

## Cleanup verification

After the last probe, these were compared with the pre-write read of the same commands: the entity, device, area, floor and label registries (list output), helpers, dashboards, scripts, scenes, automations and the full entity ID list.
All of those lists were identical, but list output does not carry the `modified_at` timestamp, so it does not show the `Sun` device residue recorded under `P-017D`.
A list comparison also does not show an entity's state, so state-changing cases were checked by their own readbacks, such as the `AC-010` cleanup above.
No `ha_axi_probe_*` object remains.
The failed-login notification was dismissed and its prior state is unproven, as described above.
The temporary token file, local profile, route workaround and scratch outputs were removed from the commissioning machine.

## Observations (not defects)

- A plain `http://` origin with a private DNS name (not `.local`, not a single label) is refused by design, so the profile used the instance's RFC 1918 IP.
- `dashboards get --url-path <deleted path>` returns `NOT_FOUND` with the message `has no saved config`, because Home Assistant answers `config_not_found` for both a missing dashboard and one with no saved config.
- `AC-012` and `AC-014` cannot show the YAML-only `NOT_EDITABLE` branch live on an instance whose automations and scripts are all UI-defined, and `AC-004`, `AC-019` and `AC-031` cannot show both their empty and populated states on one instance, so those branches rely on the offline fixtures.

## Open items for the standalone half

The standalone half is not complete and is not claimed complete.
Two items need an owner decision, because neither can be fixed from the existing run:

- `P-017D` cannot pass on the existing `Sun` device, because Home Assistant sets `modified_at` on every device registry update and exposes no way to restore it. A passing result needs a disposable test device, which `ha-axi` cannot create and which this instance does not have. The owner either provisions a disposable device for a new run, or explicitly changes the completion criteria for `P-017D`.
- The failed-login notification was dismissed after its prior state went unread, so its exact restoration cannot be proven and the stop rule was not met. The owner either accepts the notification as it now stands (empty list), or authorizes a new compliant run, which must read the persistent notification list before any request, avoid unauthenticated requests, and stop at the first unexpected change.

A new compliant run also needs a new credential and a new backup, because the token from this run was deleted.

## What remains for the Artium half

- Publish a release and re-sync the `artium-axi` inventory so Artium pins a version with `S2` to `S7`.
- Live `CRED-008`: `doctor` and a preview under `HA_AXI_READ_ONLY=true` through Artium's HTTPS path, which needs an HTTPS origin for the instance because hosted Artium refuses `http://`.
- The Artium dispatch proof for the dedicated writes: execution refused under `HA_AXI_READ_ONLY=true` and on a wrong grant, and authorized execution with the exact grant.
- Re-run the write cycles above through Artium with a new run ID, using the same backup-first and verify-restore procedure.
