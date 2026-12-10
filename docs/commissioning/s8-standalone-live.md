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

On 2026-12-01, the owner accepted the standalone live commissioning result for run `20261201_c7e4` (backup `3f263c48`):

- The now-empty persistent notification list is accepted.
- Home Assistant's own device `modified_at` timestamp is excluded from exact-restore comparisons, so `P-017D` and `AC-018` are accepted on the recorded run (every other field of the `Sun` device matched its pre-probe state).
- The three safety lessons from this run are enforced in code by the live commissioning harness (`scripts/live-commissioning.ts` and `scripts/commissioning/harness.ts`), not only in the prose checklist.

The standalone half of `S8` is closed with owner acceptance.
The Artium half remains open; see [what remains](#what-remains-for-the-artium-half).

During the original run, every case passed except `P-017D` (due to Home Assistant's unavoidable `modified_at` update on the existing `Sun` device) and the run broke the stop-on-unexpected-change rule once after an unauthenticated reachability check created a failed-login notification (see [unexpected change](#unexpected-change-and-the-stop-rule)).
No defect was found in `ha-axi` itself.
Every created probe object was deleted and verified absent, and every existing object was verified unchanged except for the two owner-accepted items above (see [cleanup verification](#cleanup-verification)).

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
| `AC-018` | `P-017D` | accepted | The device label assignment and removal on the existing `Sun` service device read back correctly, and its labels were restored to the original empty list. Every field matched except Home Assistant's own `modified_at` timestamp, which the owner excluded from exact-restore on 2026-12-01. Future runs route through `scripts/live-commissioning.ts` and refuse `P-017D` unless a disposable device is configured. |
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

## Owner acceptance and enforced harness rules

On 2026-12-01, the owner accepted both open items from run `20261201_c7e4` (backup `3f263c48`), closing the standalone half of `S8`:

- Home Assistant's own device `modified_at` timestamp is excluded from exact-restore comparisons, so `P-017D` and `AC-018` are accepted on the recorded run.
- The now-empty persistent notification list is accepted without requiring a repeat standalone run.

To enforce the safety lessons in code rather than relying on prose checklists, live commissioning steps now route through `scripts/live-commissioning.ts`, `scripts/commissioning/harness.ts`, `scripts/commissioning/probes.ts` and `scripts/commissioning/backup-config.ts` (`node scripts/live-commissioning.ts --config <path>`):

1. **Snapshot and stop on unexpected change:** Before the first write, the harness reads and records the persistent notification list (`persistent_notification/get`) and every object that a case will touch, re-checks notifications after baseline snapshot collection and immediately before each write case, after every case compares notifications and touched targets against the baseline while excluding Home Assistant-managed `modified_at` fields, and re-reads notifications once more after the last case's target verification (even in a single-case run), stopping immediately with `UNEXPECTED_STATE_CHANGE` if anything unexpected changed.
2. **Authenticated requests only:** The harness refuses to send any REST or WebSocket request to a live origin without the configured token (`UNAUTHENTICATED_REQUEST_REFUSED`), so unauthenticated reachability probes cannot occur.
3. **Disposable device required for `P-017D`:** Device-registry update probes such as `P-017D` run only against a device explicitly marked disposable in the run configuration (`disposableDeviceId` or `disposableDeviceIds`), refusing with `DISPOSABLE_DEVICE_REQUIRED` before sending any request otherwise.
4. **Additional deterministic preflight and cleanup guards:**
   - `runId` must be a 1 to 32 character lowercase slug (`^[a-z0-9][a-z0-9_]{0,31}$`), validated before any network request.
   - Cleanup scopes for every write case (`AC-011`, `AC-029`, `AC-013`, `AC-017`, `AC-018`, `P-017D`, `AC-010`, `AC-020`, `AC-022`, `AC-030` and `AC-025W`) are armed before dispatch, embed a unique per-attempt ownership marker in every created object, recover created objects by that marker even when a response drops after commit, delete only when the stored object carries positive evidence of that exact marker, and stop with an unresolved-cleanup `UNEXPECTED_STATE_CHANGE` error if a foreign object (missing or wrong marker) is found during cleanup.
   - After cleanup, probes verify runtime absence (`/api/states`) and entity registry absence by each probe type's `(domain, platform, unique_id)` identity (`platform: "homeassistant"` for YAML-config scenes in `AC-030`, `platform: "automation"` for `AC-013`, `platform: "script"` for `AC-029`, and the helper domain for helper probes) plus candidate entity IDs in addition to stored absence, waiting a bounded window for Home Assistant's asynchronous post-write hooks and reporting unresolved cleanup together with any original error on timeout.
   - Before the first write of any run, in either dispatch mode, the harness requests a fresh full backup with `backup/generate`, waits for it to complete and records its ID in the run summary as `backupId`; if the backup fails or yields no ID, the run stops before any write.
   - Before the first write of any run that selects YAML-backed probes (`AC-013`, `AC-029`, `AC-030`), the harness checks that `python3` (or `HA_AXI_COMMISSIONING_PYTHON`) provides `PyYAML==6.0.3` (pinned in `scripts/commissioning/requirements.txt` to match Home Assistant Core 2026.11), refusing otherwise.
   - Strict backup binding for YAML-backed probes: the harness captures its own startup clock (caller-supplied `backupId`, `backupArchivePath` and `runStartedAt` are rejected) and uses the same fresh pre-write backup. Once `backup/generate` returns, a single shared bounded deadline starts and covers Supervisor job polling, `backup/info` polling and every backup download attempt and retry. When `backup/generate` returns `backup_job_id`, the harness polls `supervisor/api` `GET /jobs/<backup_job_id>` on HA OS, requiring `uuid` equal to `backup_job_id` and an empty `errors` array until `done` is `true` and a `reference` `backup_id` is reported, or binds `backup_id` directly to `backup_job_id` on Core-only installations where `supervisor/api` returns `unknown_command`; on legacy `backup/generate` responses that return `backup_id` or `slug` without `backup_job_id`, it binds directly to that returned ID. While polling `backup/info`, the harness checks `last_action_event` failure and completion state before accepting any row, requires the matching `backup_id` row to have an `agents` map containing the requested target agent (treating a missing `agents` field or missing target agent as not ready) and `state` no longer `create_backup`, and verifies the row's `date` is at or after the harness's own run start and not in the future (requiring `date` on `backup_job_id` runs and validating it whenever present on legacy runs) before sending any download request so colliding older rows are refused with zero downloads. It checks the shared deadline before and after every poll, before every download attempt, and before any download retry backoff so no download attempt starts after expiry, then downloads that exact backup ID, verifies a complete tar archive with POSIX end blocks and expected config entries dated at or after run start and not in the future, rejects ambiguous include files (such as `.yaml` and `.yml` sharing a stem), refuses if any stored automation or scene lacks an `id` or if the target file does not round-trip byte-identically, and re-verifies byte-identical content after delete.
   - Before firing any probe event (`AC-024`, `AC-028`), the harness reads `/api/events` and refuses without sending the event if either the probe event type or the wildcard `'*'` (`MATCH_ALL`) entry reports a non-zero `listener_count`.
   - `AC-022` derives a unique, run-specific dashboard `url_path` slug to make collision with any orphaned `lovelace.<canonical_id>` store negligible; its post-delete check verifies absence from `lovelace/dashboards/list` and that `lovelace/config` serves no registered config at that path.

## Known residuals and restore path

The commissioning harness limits side effects and refuses unsafe preconditions, but the Home Assistant API cannot undo every artifact of a live write:

- Deleting an entity leaves a `deleted_entities` tombstone in the entity registry that the API cannot remove.
- A raw YAML comment or format edit made between the pre-run backup and the run can be lost, because the API exposes only parsed entries.
- Probe events are refused when `/api/events` reports a non-zero `listener_count` for either the probe event type or `'*'` at preflight time; a listener added after that check is not prevented, and a fired event cannot be undone.
- The pre-run backup is the restore path.

Offline tests in `test/live-commissioning.test.ts`, `test/live-commissioning-artium.test.ts`, `test/live-commissioning-cases.test.ts`, `test/live-commissioning-regressions.test.ts`, `test/live-commissioning-attempt9.test.ts`, `test/live-commissioning-attempt11.test.ts`, `test/live-commissioning-attempt12.test.ts`, `test/live-commissioning-attempt13.test.ts`, `test/live-commissioning-attempt14.test.ts` and `test/live-commissioning-attempt15.test.ts` prove these guards and the `modified_at` exclusion against the fake HTTPS and WebSocket Home Assistant server.

## What remains for the Artium half

- Publish a release and re-sync the `artium-axi` inventory so Artium pins a version with `S2` to `S7`.
- Live `CRED-008`: `doctor` and a preview under `HA_AXI_READ_ONLY=true` through Artium's HTTPS path, which needs an HTTPS origin for the instance because hosted Artium refuses `http://`.
- The Artium dispatch proof for the dedicated writes: execution refused under `HA_AXI_READ_ONLY=true` and on a wrong grant, and authorized execution with the exact grant.
- Re-run the write cycles above through Artium with a new run ID, using the same backup-first and verify-restore procedure.

### Artium dispatch mode

The harness runs the Artium half with one explicit configuration option: `"dispatch": "artium"` with an `artium` block.
Without it, or with `"dispatch": "local"`, every `ha-axi` command runs through the local CLI as before.

| `artium` field | Meaning |
|---|---|
| `url` | The Artium server's HTTPS URL. |
| `credentialFile` | A file holding the delegated Artium token for the run. |
| `caFile` | Optional private CA file for the Artium server. |
| `instance` | Optional `ha-axi` instance name, passed as `--instance`. |
| `expectedToolVersion` | The `ha-axi` version Artium must pin for `ART-RESYNC`; defaults to this repository's package version. |
| `readOnlyInstance` | Optional read-only instance name for `ART-RO-INSTANCE`. |
| `readOnlyCredentialFile` | Optional file holding a read-only delegated token for `ART-RO-TOKEN`. |
| `readGrantCredentialFile` | Optional file holding a delegated token with only an `ha-axi` read grant for `ART-READ-GRANT`. |

In Artium mode, the harness gives each credential its own temporary client home, signs in once there with `artium-axi login --token-stdin`, and dispatches every `ha-axi` command as `artium-axi ha-axi ...` with that home.
At the end of the run, even after a failure, it runs `artium-axi logout` and deletes each home with its session.
Credentials are read only from the configured files and passed only on the client's standard input; the run summary is refused and error output is redacted if either credential would appear in them.
Artium forwards no standard input, so a command that takes `--stdin` is sent with its input in a private temporary file as `--payload-file` (or `--body-file` for `api`), which the client uploads.

Every write a case makes goes through Artium: dedicated writes run as `ha-axi` commands, and the case's direct WebSocket `create`, `update` and `delete` commands and REST writes run as `ha-axi ws` and `ha-axi api` passthrough writes.
The guard reads (persistent notifications, touched objects and registry readback), every case read and every cleanup readback go directly to Home Assistant with the run's token, so they do not depend on Artium.
A case WebSocket command that is neither a recognised read nor a `create`, `update` or `delete` is refused in Artium mode.
`AC-024` and `AC-025W` prove the local `HA_AXI_READ_ONLY=true` refusal, which Artium cannot apply to a write, so Artium mode leaves them out of the default case set and refuses any write dispatched with the local read-only switch before it is sent; the `ART-RO-INSTANCE`, `ART-RO-TOKEN` and `ART-READ-GRANT` cases cover the hosted read-only refusals instead.
No case cleanup needs a direct write; the only direct write is the harness's own pre-write backup, because the pinned `ha-axi` refuses the `backup/*` family by design.

Artium mode adds the S8 Artium checklist cases, each recording Artium's response and the Home Assistant readback in the summary's `evidence`:

| Case | What it proves |
|---|---|
| `ART-CRED` | Hosted credential handling (`CRED-008`): a hosted `doctor` succeeds and a hosted `states set` preview returns a confirmation while the probe state stays absent. |
| `ART-RESYNC` | Artium lists `ha-axi` as `ok` at the expected pinned version. |
| `ART-READ` | A hosted `ws get_config` read matches the direct read. |
| `ART-WRITE` | A hosted dedicated `states set` preview and execution ends `executed_verified`, reads back directly, and is deleted through Artium and verified absent. |
| `ART-RO-INSTANCE` | A hosted label create on the read-only instance is refused with `FLAG_BLOCKED` and no label appears. |
| `ART-RO-TOKEN` | The same write with the read-only token is refused with `DELEGATED_SCOPE_DENIED` and no label appears. |
| `ART-READ-GRANT` | The same write with the read-grant token is refused with `DELEGATED_SCOPE_DENIED` and no label appears. |

If Artium accepts a write that a refusal case expected it to refuse, the case deletes the label through Artium and stops the run with `UNEXPECTED_STATE_CHANGE`.
