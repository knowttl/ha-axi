<!-- snapshot as_of=2026-11-30 truth=none -->

# Implementation plan: ha-axi

Status: approved on 2026-11-30 (after 3-round council review), amended on 2026-11-30 for the owner decisions in [design.md](design.md#amendments-2026-11-30).
Source: copied from the approved pack at `knowttl/brytton@14ca0f54`, `projects/ha-axi/api-evidence/implementation-plan.md` (private repository); this copy in `knowttl/ha-axi` is now the authoritative plan.
Authoritative design: [design.md](design.md).
Foundation and bstack checks: [foundation.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/foundation.md).
Credential contract: [credentials.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/credentials.md).
Evidence index: [manifest.json](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/manifest.json).

**Counts:** 5 build stages, 14 outcome units (`S1a` to `S1f`, `S2`, `S3`, `S4a`, `S4b`, `S5`, `S6`, `S7`, `S8`), 26 operations (`OP-001` to `OP-026`), 48 named acceptance cases (31 functional `AC-001` to `AC-031`, 9 static/bstack `TYPE-001` to `TYPE-009`, 8 credential `CRED-001` to `CRED-008`).
Every build unit stays within bstack's ~500 target / ~800 hand-written LOC ceiling (`bstack/skills/plan/references/plan.md`).
All units exit on the single paved aggregate command `pnpm run check` created in `S1a`, with no filtered-only exits.
Units `S2` to `S7` also plan to re-sync `tools/inventories/ha-axi.json` in the local `artium-axi` checkout and run the [opt-in Artium check](../testing.md#opt-in-artium-check) for hosted verification, subject to the [S2 deferral](#amendments-2026-11-30).

## Amendments (2026-11-30)

- **Raw passthrough:** Raw `api` and `ws` writes follow the axi passthrough policy ([design.md](design.md#amendments-2026-11-30)), so they move out of `S1e` and ship with their read paths: `S1c` delivers the complete `OP-022` (`AC-024` amended) and `S1d` the complete `OP-023` (`AC-025` amended).
  `S1e` keeps the write coordinator, intent journal and crash recovery for the dedicated commands only, and its gate matrix drops the raw-grant dimension.
  A later slice logs every raw write in `writes.log` with an intent entry before dispatch and an outcome entry after, reusing the journal, its lock and its redaction without routing raw calls through the coordinator; `AC-024` and `AC-025` cover it (see the [raw fallback contract](design.md#raw-api-fallbacks-passthrough-policy-single-classifier)).
- **Public MIT repository:** Units deliver to `knowttl/ha-axi` (public, MIT) by direct pull request; nothing private from the pack is committed.
- **WSL development:** The gate runs on Linux under WSL 2; `S1b` verifies the native Windows DACL path with Windows Node against the same checkout, or records it as unverified when Windows Node is unavailable.
- **`S1a` as built:** `TYPE-003` also gets a static rule-proof in `S1a` (external JSON typed as anything but `unknown` fails ESLint with `@typescript-eslint/no-unsafe-assignment`), so all nine `TYPE` cases have rule-proofs; the runtime `INVALID_RESPONSE` proof stays in `S1c` and `S3`.
  `S1a` also adds `.no-mistakes.yaml` (test command `pnpm install --frozen-lockfile && pnpm run check`, used from `S1b` on) and this amended design and plan under `docs/design/`.
  Actual size: about 650 hand-written code lines plus about 100 lines of rule-proof fixtures, above the ~400 estimate and within the ~800 ceiling.
- **`S1b` as built:** No Windows build of Node is available on the WSL development host, so the native Windows DACL run of `CRED-005` is recorded as unverified.
  Linux tests use the injected Windows platform and DACL functions to exercise write ordering, interrupted-write preservation, and handling of rejected reparse points and DACLs.
  Native Windows tests exercise the system DACL and junction checks when run with Windows Node.
  `profile set` and `profile remove` register with effect `read` because they send no Home Assistant request; `S1f` blocks them for hosted Artium.
  Actual size: about 790 hand-written source lines plus about 490 credential test lines, above the ~450 estimate and within the ~800 ceiling.
- **`S1c` as built:** The foundation's boundary rule (only `src/core/writes` may import `src/core/transport/mutate*`) still holds for raw writes.
  `src/core/transport/rest.ts` exposes only typed read entry points (`GET`, plus `POST` on `/api/config/core/check_config` and `/api/template`); the general sender lives in `src/core/transport/mutate.ts`.
  Raw `api` writes go through `src/core/writes/passthrough.ts`, which applies the single read-only gate after token resolution and journals the write.
  `S1e` builds the dedicated write coordinator beside it.
  The [raw REST contract](design.md#raw-api-fallbacks-passthrough-policy-single-classifier) describes the CLI behavior.
  REST attaches the bearer after constructing the request.
  The sender requests identity encoding and derives HTTP framing from the actual body buffer.
  Typed JSON reads have a 16 MiB bound and use Zod to validate the response.
  For raw responses, redaction runs before TOON encoding.
  Valid JSON is parsed before applying secret-field redaction and redacting decoded strings.
  Actual size is about 500 net hand-written source lines and 700 added TypeScript test and support lines, above the ~350 source estimate and within the ~800 source ceiling.
- **`S1d` as built:** The transport spike found that Node 24's built-in `WebSocket` accepts a custom `User-Agent` through undici's `headers` option, but offers no message size bound, and without importing `undici` it cannot force certificate verification or bypass `NODE_USE_ENV_PROXY`.
  `S1d` therefore adopts the approved fallback, the `ws` package (runtime dependency, with `@types/ws` for strict types and no `as` casts).
  `src/core/transport/ws.ts` exposes reads for the closed read-safe allowlist.
  The general sender lives in `src/core/transport/mutate-ws.ts`, and raw `ws` writes go through `src/core/writes/passthrough.ts` with the same single read-only gate as raw `api` writes.
  The [raw fallback contract](design.md#raw-api-fallbacks-passthrough-policy-single-classifier) records the shared redaction, connection failure guidance and timeout behavior.
  Raw `ws` adds the recorded `fixtures/call-service-result.json` to the three planned fixtures.
- **`S1e` as built:** `src/core/writes/coordinator.ts` exposes `runWrite`, which takes a write plan (grant ID, target, one REST or WebSocket mutation, an optional before-state read and a readback) and runs the [write lifecycle](design.md#write-lifecycle-preview-confirmation-pre-dispatch-intent-and-crash-recovery); `digest.ts` holds the RFC 8785 canonical JSON and confirmation token, and `journal.ts` owns `writes.log` and its lock.
  The normalized request in the digest is `{transport: "rest", method, path, query, headers, body}` (body in base64, or `null`) or `{transport: "ws", type, payload}`.
  `PrivateFiles` gains a private append with `fsync`, using an initial newline on nonempty files so a torn record stays separate from later appends.
  The journal reader skips malformed records.
  `S1e` proved the gate matrix and crash recovery through a test-only process that drove `runWrite`.
  See the `S3` as-built note for its replacement.
  `writes status <entryId>` and `writes pending` ship in `src/features/core/writes-status.ts`, since the design lists both and no later unit owns them.
  The shared redactor adds [nested signed URL handling](design.md#raw-api-fallbacks-passthrough-policy-single-classifier) because the journal stores caller-supplied targets.
  Actual size: about 570 net hand-written source lines and 330 added test lines, above the ~400 estimate and within the ~800 ceiling.
- **`S1f` split (2026-12-01):** `S1f` is split into an `ha-axi` side, built here, and an Artium side that is held for the owner.
  Artium pins each tool by exact npm version and integrity hash, and the unscoped npm name `ha-axi` belongs to an unrelated publisher, so the package is renamed to `@knowttl/ha-axi` (the `ha-axi` bin, tool name and `User-Agent` are unchanged).
  See the [release documentation](../../README.md#release) for npm publishing.
  The `artium-axi` onboarding pull request remains with the owner (see the touched boundaries under `S1f` below, about 50 files, like the Technitium onboarding).
  That pull request pins the published version and proves `CRED-008`.
  Rejected: pinning the unscoped name (installs an unrelated package), a local tarball from an unmerged branch (not reproducible and bypasses integrity pinning), and a mandatory Artium step in `pnpm run check` (fails on every machine without an `artium-axi` checkout).
- The `ha-axi` side of `S1f` ships the [hosted integration artifacts](design.md#artium-hosted-contract-s1f).
  [The offline tests](../../test/artium.test.ts) cover package contents, representative profile compatibility with the CLI and the opt-in check's execution and skip paths.
- For the `S1f` hand-off, set `ARTIUM_AXI_REPO` to the onboarding checkout with both regular files required by [`pnpm run check:artium`](../testing.md#opt-in-artium-check), `package.json` and `tools/inventories/ha-axi.json`.
  Run the check on the onboarding branch before merging it.
  Artium's check must run successfully to prove `CRED-008` before `S2` relies on hosted dispatch.
- **`S2` as built:** `src/features/diagnostics/` ships the [diagnostics commands](../../skills/ha-axi/SKILL.md#commands), all with effect `read`.
  Typed WebSocket reads go through `readWsJson` in `src/core/transport/ws.ts`, which validates the result with Zod like `readJson` and shares its `INVALID_RESPONSE` message.
  See the [shared WebSocket error mapping](design.md#5-error-codes-exit-codes-and-artium-hosted-contract).
  `history get` and `logbook list` send the start time in the path and the current time as `end_time`, preserving milliseconds, because Home Assistant otherwise ends the window one day after the start.
  `history get` also sends `minimal_response` and `no_attributes`, as in probe `P-006`.
  The [planned output conventions](design.md#global-conventions) for `--full` and `--json` are outside this unit.
  The `artium-axi` inventory re-sync and Artium dispatch proof wait for the held onboarding.
  See the [opt-in Artium check](../testing.md#opt-in-artium-check) for the conditions under which it runs or skips.
  Actual size is 218 net hand-written source lines against the ~350 estimate, plus 326 net TypeScript test and support lines.
- **`S3` as built:** `events fire` lives in `src/features/actions/` because the foundation names no events feature.
  The bare `ha-axi` home summary lives in `src/features/core/home.ts`.
  It reads `GET /api/config`, `GET /api/states`, `repairs/list_issues` and `system_log/list` in parallel.
  Sharing the home summary's log and repair schemas with the diagnostics feature is left for a follow-up.
  See the [command reference](../../skills/ha-axi/SKILL.md#commands) for S3 payloads, previews and readback rules.
  The before-state in the digest uses `{entity_id, state, attributes}` per entity (`null` when `states set` creates an entity), so timestamp-only updates between preview and execute leave the digest valid.
  `actions call` waits 250 milliseconds between polls for each entity, bounded by the readback deadline.
  Masking non-string values and containers under credential-named keys inside JSON text is a pre-existing redactor gap left for a follow-up.
  `actions call` reads `data.entity_id` as a readback target even for a direct script call, where Home Assistant passes it to the script as a variable; excluding direct script variables from target inference is left for a follow-up.
  Open JSON objects validated as records drop a literal `__proto__` key; preserving or explicitly rejecting that key is left for a follow-up.
  Dedicated write payloads and observed state attributes normalize negative zero to zero before state attribute comparison.
  State readback and confirmation digests use numbers after JavaScript parses the JSON response, so distinct integers outside the safe integer range can compare equal after rounding.
  Payload reading, entity ID validation and the `0 results` listing moved from the raw and diagnostics features into `src/core/output/command.ts` so the new features share them.
  The `S1e` test-only write probe is removed: the gate matrix, kill-and-retry recovery and lock tests now drive `states set`, and `AC-026` is proved again by a dropped `call_service` connection followed by a refused retry.
  The `writes.log` redaction tests drive `actions call` for a WebSocket rejection and `events fire` for a caller-supplied target.
  The `TYPE-003` runtime proof uses `states get` with malformed or unexpected state responses and expects `INVALID_RESPONSE`.
  The `artium-axi` inventory re-sync and Artium dispatch proof wait for the held onboarding.
  Dedicated WebSocket writes now use the [same error mapping as typed reads](design.md#5-error-codes-exit-codes-and-artium-hosted-contract).
  Actual size is 560 net hand-written source lines against the ~450 estimate, plus 703 net TypeScript test and support lines.
- **`S4a` as built:** `src/features/automations/` ships the [automations commands](../../skills/ha-axi/SKILL.md#commands).
  The `--if-exists` delete option is deferred.
  The coordinator reports an HTTP `400` rejection (such as Home Assistant's config validation message) only by status; showing the redacted vendor message for dedicated writes is left for a follow-up.
  The `artium-axi` inventory re-sync waits for a published release that includes `S4a`, because Artium pins the npm version.
  Actual size is 234 net hand-written source lines against the ~450 estimate, plus 284 net TypeScript test lines.
- **`S4b` as built:** `src/features/stored-configs/` ships the [scripts and scenes commands](../../skills/ha-axi/SKILL.md#commands).
  The plan's separate `scripts` and `scenes` feature folders became one folder, because the foundation's boundary rule forbids a feature importing another feature and the two command groups share one list, get, create, update and delete implementation parameterized by resource kind.
  `src/features/automations/` keeps its own copy of that logic, and moving it onto the shared implementation is left for a follow-up.
  A script's config ID is the object ID after `script.` in its entity ID, restricted to lowercase letters, digits and `_` (Home Assistant's slug), and its config has no `id`, so a payload `id` returns `INVALID_ARGUMENT`.
  A scene's config ID comes from its `id` attribute, and its payload follows the automation rule (omit `id` or match `<id>`).
  A script cannot be told apart as YAML-only until its config read returns `404 Resource not found` while its entity exists, so `scripts list` marks no row as YAML.
  The scene write probes `P-014` and `P-025` and the script write probe `P-024` stay pending for `S8`, and the offline tests use the recorded `script-config.json` and the synthetic `synthetic-scene-config.json`.
  The `artium-axi` inventory re-sync waits for a published release that includes `S4b`, as for `S4a`.
  The three real-clock tests in issue 16 are outside this unit's code, so they are unchanged.
  Actual size is 200 net hand-written source lines against the ~350 estimate, plus 269 net TypeScript test lines.
- **`S5` as built:** `src/features/registries/` ships the [registries commands](../../skills/ha-axi/SKILL.md#commands).
  One table in `kinds.ts` describes the five registries (list type, row schema, writable fields, filters, columns and hazard warnings), and `resource.ts` builds the list, create, update and delete handlers from it, so the five groups share one implementation.
  Commands are `registries <entities|devices|areas|floors|labels> <list|create|update|delete>`, limited to the operations the plan lists: create and delete on areas, floors and labels, and update on all five.
  Write payloads are JSON objects checked by strict Zod schemas that accept only the fields named in the plan, and a payload with an unknown key, no key or a bad value returns `INVALID_ARGUMENT` before credentials are resolved.
  Registry writes go through the write coordinator as WebSocket commands, with `registries.write` for create and update and `registries.delete` for delete.
  Every readback lists the registry again, because the entity and device update replies are partial; it compares the requested fields (`labels` and `aliases` as sets, an absent value as `null`) and reads a renamed entity under its new ID.
  Create reports the ID Home Assistant generated under `details`, and delete confirms absence from the list.
  Create returns `ALREADY_EXISTS` when a registry entry has the same name ignoring letter case, a subset of Home Assistant's own duplicate-name rule, so the local check never refuses a name Home Assistant would accept.
  The preview warns when an update disables an entity or a device or renames an entity ID.
  Floors and labels have no relational field, so their list commands take no filters; an entity's `--area` matches only its own area assignment because inherited areas need the device registry.
  The Artium dispatch proof and the `artium-axi` inventory re-sync wait for a published release that includes `S5`, as for `S4a` and `S4b`.
  The entity, device and area and floor update probes `P-017`, `P-017E` and `P-017D` stay pending for `S8`, so the offline tests use the recorded entity and label fixtures and the synthetic area, floor, entity and device replies.
  The three real-clock tests in issue 16 are outside this unit's code, so they are unchanged.
  Actual size is 389 net hand-written source lines against the ~450 estimate, plus 343 net TypeScript test lines.
- **`S6` as built:** `src/features/helpers/` ships the [helpers commands](../../skills/ha-axi/SKILL.md#commands).
  One table in `types.ts` describes the nine helper types (required and optional fields as strict Zod shapes, the `<type>_id` key and the clearable fields), and `commands.ts` builds `helpers list`, `create`, `update` and `delete` from it.
  Home Assistant replaces the whole stored helper on update (probe `P-019`), so `update` reads the helper, merges the payload over it, removes each `--clear-<field>` field and sends the whole record.
  Fields stored as `null` are dropped from the merged record, because Home Assistant rejects `null` for optional helper fields.
  The write coordinator gains an optional `send` on a WebSocket plan, which builds the request sent at dispatch from the state read during `before`, while the digest and the `--request-id` hash cover the requested change (payload plus cleared fields) and the before-state hash covers the stored helper.
  Rejected: building the merged record when the plan is created, because a retried `--request-id` after the write was applied would then hash a different request.
  `--clear-<field>` is accepted only for fields that stay absent when omitted, because Home Assistant restores a default for the others (such as a timer's `restore` and `duration`), so an absence readback would report a false mismatch; those fields are set to a value instead.
  Create returns the generated helper ID under `details`, and every readback lists the type again, requiring each merged field to match and each cleared field to be absent.
  Create sends no duplicate-name check, because Home Assistant generates a unique ID for a repeated name.
  The Artium dispatch proof and the `artium-axi` inventory re-sync wait for a published release that includes `S6`, as for `S4a` to `S5`.
  The non-boolean helper probes `P-019B` stay pending for `S8`, so the offline tests use the recorded `helper-input-boolean.json` and the synthetic `synthetic-helpers-other.json` records.
  The three real-clock tests in issue 16 are outside this unit's code, so they are unchanged.
  Actual size is 267 net hand-written source lines against the ~550 estimate, plus 293 net TypeScript test lines.
- **`S7` as built:** `src/features/dashboards/` ships the [dashboards commands](../../skills/ha-axi/SKILL.md#commands).
  Every command that addresses a dashboard takes `--url-path <path>`, and the default overview is the dashboard with no `--url-path` (`url_path: null` on the wire), so callers never handle `dashboard_id`.
  `update` and `delete` list the dashboards, map the URL path to the `id` Home Assistant generated, and send that `dashboard_id`; `config` and `config/save` take the URL path.
  Create returns `ALREADY_EXISTS` when a dashboard has the same URL path or the same generated ID (hyphens become underscores, probe `P-021`), and sends `mode: "storage"`.
  A config is a `views` list or a `strategy` object with a `type`, never both: one Zod union checks the payload of `save` and the config read back by `get` and `save`, so a reply with neither shape returns `INVALID_RESPONSE`.
  `save` reads the current config in the before-state, so the confirmation digest covers it, and returns the new error code `STRATEGY_OVERWRITE_REFUSED` (exit `4`) from the preview and from the execution when that config is a strategy and `--replace-strategy` is absent.
  A `config_not_found` reply from `lovelace/config` means a dashboard with no saved config: `get` returns `NOT_FOUND`, and `save` treats it as safe to write.
  Rejected: putting the guard in the confirmation digest (a flag that does not change the request would make an unguarded preview executable with the flag), and refusing only at execution (the preview would offer a write that can never run).
  The preview shows only the kind and size of the current and new configs, because full dashboard configs are large.
  The metadata `update` probe `P-021B` stays pending for `S8`, so the offline tests use the recorded `dashboard-config-strategy.json` and `dashboard-config-views.json` and synthetic list, create and update replies.
  Saving a strategy over a `views` dashboard discards the views and is not guarded, as the plan guards only replacing a strategy; the preview shows the change.
  The Artium dispatch proof and the `artium-axi` inventory re-sync wait for a published release that includes `S7`, as for `S4a` to `S6`.
  The three real-clock tests in issue 16 are outside this unit's code, so they are unchanged.
  Actual size is 210 net hand-written source lines against the ~400 estimate, plus 349 net TypeScript test lines.
  **What `S8` needs:** explicit owner approval for live writes, a dedicated administrator Long-Lived Access Token through a SecretRef, a disposable Home Assistant container for the scene config writes (`P-014`, `P-025`) and the device registry update (`P-017D`), and a published release that includes `S2` to `S7` for the Artium re-sync and dispatch proof.
  No live Home Assistant was contacted in `S7`.
- **`S8` standalone as built:** the standalone half of `S8` ran against one live instance (Core `2026.11.3`) with the published `@knowttl/ha-axi@0.1.0-alpha.6` and the repository build, and every case passed except `P-017D`'s `modified_at` timestamp on the existing `Sun` device and an early unauthenticated reachability check that created a failed-login notification before the backup.
  The [live commissioning record](../commissioning/s8-standalone-live.md) lists each case, backup `3f263c48` taken before the first write, the verified cleanup and the owner's acceptance.
  The read-only replay passed `AC-001` to `AC-007`, `AC-009`, `AC-012`, `AC-014`, `AC-016`, `AC-019`, `AC-021`, `AC-023`, `AC-025`, `AC-027` and `AC-031`, and the self-cleaning writes passed `AC-010`, `AC-013`, `AC-017`, `AC-020` and `AC-022` and closed `P-010`, `P-026`, `P-024`, `P-014`, `P-025`, `P-017`, `P-017E`, `P-019B`, `P-021B`, `P-022W` and `P-023W`.
  The scene probes ran on the live instance with owner approval instead of a disposable container, using an instance with no scenes.
  The raw write probes ran without a preview gate, because the amended design removed it.
  On 2026-12-01 the owner accepted the standalone `S8` result (accepting the now-empty persistent notification list and excluding Home Assistant-managed `modified_at` fields from exact-restore comparisons), closing the standalone half on the condition that the three safety lessons are enforced in code.
  Live commissioning steps now route through `scripts/live-commissioning.ts` and `scripts/commissioning/harness.ts`, proved offline in `test/live-commissioning.test.ts` against the fake HTTPS and WebSocket server: the harness records persistent notifications and touched objects before the first write and stops after any case with an unexpected change (excluding `modified_at`), refuses any request to a live origin without the configured token before sending, and refuses device-registry update probes (`P-017D`) unless the target device is marked disposable in the run configuration.
  **What remains:** only the Artium half: a published release and the `artium-axi` inventory re-sync, live `CRED-008` through an HTTPS origin, the Artium dispatch proof for the dedicated writes, and a re-run of the write cycles through Artium.

## Compact unit overview

| Unit | Stage | Est. LOC | User outcome | Prerequisites | Exit check |
|---|---|---|---|---|---|
| **S1a** | Stage 1 | ~400 | Repo scaffold, `README.md`, `docs/testing.md` (canonical test-quality rules), `AGENTS.md` (pointer + link), feature-folder registry generator, packaged skill/help, loopback-only Vitest + subprocess guard, and `TYPE-001` to `TYPE-009` rule-proofs, `.no-mistakes.yaml`, amended `docs/design/` | None | `pnpm run check` |
| **S1b** | Stage 1 | ~450 | `src/core/credentials/` implementing Credential Standard v2 + standalone LAN HTTP deviation, `profile set/remove/list`, `auth status`, `config path`, core redaction (incl. SAS/`AccountKey=`), and offline Windows DACL test (`CRED-001` to `CRED-003`, `CRED-004` resolver, `CRED-005`, `CRED-006`, `CRED-007` core) | `S1a` | `pnpm run check` |
| **S1c** | Stage 1 | ~350 | `src/core/transport/rest.ts`, `src/core/output/`, `doctor`, `status`, `config check`, Zod runtime validation (`TYPE-003`), REST SecretRef (`CRED-004`), raw REST redaction (`CRED-007`), and raw `api` passthrough reads and writes (`OP-001`, `OP-002`, `OP-022`) | `S1b` | `pnpm run check` |
| **S1d** | Stage 1 | ~350 | `src/core/transport/ws.ts` (spike on custom `User-Agent` + 16 MiB bound + `ws` fallback), WS SecretRef (`CRED-004`), raw WS redaction (`CRED-007`), `id`/`type` demux ignoring interleaved events, reserved envelope fields, and raw `ws` passthrough reads and writes (`OP-023`) | `S1b` | `pnpm run check` |
| **S1e** | Stage 1 | ~400 | `src/core/writes/` for dedicated commands (preview under `HA_AXI_READ_ONLY=true`, 5-min TTL RFC 8785 digest, pre-dispatch intent journal, `writes status <entryId>`, orphaned-intent `--request-id` crash recovery, `writes.log` redaction `CRED-007`, exhaustive gate-matrix table test, `AC-026`) | `S1c`, `S1d` | `pnpm run check` |
| **S1f** | Stage 1 | ~400 | Scoped ha-axi package and hosted artifacts, followed by [held Artium onboarding and hosted verification](#s1f---cross-repo-artium-admission-and-hosted-verification-400-loc) | `S1e` | `pnpm run check` for ha-axi and `CRED-008` for onboarding |
| **S2** | Stage 2 | ~350 | Diagnostics feature: `logs list` (`system_log/list`), `repairs list`, `integrations list`, `template render` (`text/plain`), `history get`, and `logbook list` (`OP-003` to `OP-006`) | `S1f` | `pnpm run check` |
| **S3** | Stage 2 | ~450 | States, bare `ha-axi` home summary, `actions list/call` (entity, async, non-entity, `--return-response`), `states set`, and `events fire` (`OP-007` to `OP-010`, `OP-026`) | `S1f`, `S2` | `pnpm run check` |
| **S4a** | Stage 3 | ~450 | Automations feature: `GET /api/states` ID mapping, YAML-only `NOT_EDITABLE`, `traces` + `trace-get`, and CRUD with `ALREADY_EXISTS`, stale-preview check, readback, and 404 delete (`OP-011`, `OP-012`) | `S1f`, `S3` | `pnpm run check` |
| **S4b** | Stage 3 | ~350 | Scripts & scenes features: state-based listing, YAML-only `NOT_EDITABLE`, empty scene state, and CRUD with readback and 404 delete (`OP-013`, `OP-014`, `OP-024`, `OP-025`) | `S4a` | `pnpm run check` |
| **S5** | Stage 4a | ~450 | Registries feature: all 5 list commands plus label/area/floor CRUD and entity/device metadata updates with disable/rename hazard warnings (`OP-015` to `OP-017`) | `S1f`, `S3` | `pnpm run check` |
| **S6** | Stage 4b | ~550 | Helpers feature: table-driven contract across all 9 helper types with read-modify-write update preservation, `--clear-<field>`, and stale-preview rejection (`OP-018`, `OP-019`) | `S1f`, `S3` | `pnpm run check` |
| **S7** | Stage 4c | ~400 | Dashboards feature: `views` vs `strategy` discriminated union, `url_path: null` default overview, metadata `update`, `--replace-strategy` guard, and `url_path`/`dashboard_id` mapping (`OP-020`, `OP-021`) | `S1f`, `S3` | `pnpm run check` |
| **S8** | Stage 5 | n/a | Opt-in live commissioning against real HAOS (standalone + Artium) using explicit per-case live checklist and per-run unique probe IDs | `S1a` to `S7`, owner approval | Live commissioning record (separate from offline `pnpm run check`) |

---

## Detailed unit specifications

### S1a - Scaffold, bstack checks, feature registry generator, and skill/help (~400 LOC estimated, ~650 built)

- **Stage:** Stage 1 | **Prerequisites:** None
- **Cases:** `TYPE-001` to `TYPE-009` (`TYPE-003` static rule-proof only; runtime proof in `S1c` and `S3`)
- **Touched boundaries:** `package.json` (`engines: >=24.11.0`, `vitest`, `zod`, `@toon-format/toon`), `tsconfig.json`, ESLint config, bstack check scripts (`check:comments`, `check:file-length`, `check:layout`, `check:boundaries`, `registry:check`) with seeded fixtures under `test/rule-proofs/`, `README.md`, `docs/testing.md` (canonical test-quality block from `knowttl/bstack@4054b10`), `AGENTS.md` (single pointer line + link to `docs/testing.md`), packaged `SKILL.md` / `--help` contract, Vitest + subprocess `NODE_OPTIONS` loopback-only network guard, `.no-mistakes.yaml`, amended `docs/design/design.md` and `docs/design/implementation-plan.md`.
- **Observable pass condition:** `pnpm run check` passes on the clean repo, rejects every seeded violation in `test/rule-proofs/` with the exact diagnostic named in [foundation.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/foundation.md), and rejects a seeded subprocess non-loopback network call (`NETWORK_BLOCKED`).

### S1b - Credentials, private-file/DACL module, and core redaction (~450 LOC)

- **Stage:** Stage 1 | **Prerequisites:** `S1a`
- **Cases:** `CRED-001`, `CRED-002`, `CRED-003`, `CRED-004` (resolver), `CRED-005`, `CRED-006`, `CRED-007` (core redactor)
- **Touched boundaries:** `src/core/credentials/` (`paths.ts`, `config.ts`, `private-file.ts`, `redact.ts`), `src/features/core/` (`auth status`, `profile list/set/remove`, `config path`).
- **Observable pass condition:** `pnpm run check` proves `CRED-001` to `CRED-003`, `CRED-004` resolver behavior, `CRED-005` (see the `S1b` amendment for Windows coverage), `CRED-006` (RFC 1918/loopback allowed with opt-in, `192.0.2.10` and public FQDNs refused), and `CRED-007` core redaction.

### S1c - REST transport, output boundary, core health, and raw `api` passthrough (~350 LOC)

- **Stage:** Stage 1 | **Prerequisites:** `S1b`
- **Operations:** `OP-001`, `OP-002`, `OP-022` | **Cases:** `TYPE-003` (config), `CRED-004` (REST), `CRED-007` (raw REST output), `AC-001`, `AC-002`, `AC-023`, `AC-024` (amended)
- **Fixtures:** `fixtures/core-config.json`, `fixtures/check-config-valid.json`, `fixtures/raw-api-calendars.json`, `fixtures/synthetic-rest-401.json`, `fixtures/synthetic-cloudflare-1010.json`
- **Touched boundaries:** `src/core/transport/`, `src/core/output/`, `src/core/writes/passthrough.ts`, `src/features/core/` (`doctor`, `status`, `config check`), `src/features/raw/` (`api` classifier and passthrough), fake Home Assistant server.
- **Observable pass condition:** `pnpm run check` proves `doctor` (single `GET /api/config`), `config check`, explicit `User-Agent`, `AUTH_FAILED` on 401, and the [raw REST acceptance cases](design.md#raw-api-fallbacks-passthrough-policy-single-classifier).

### S1d - WebSocket transport spike and raw `ws` passthrough (~350 LOC)

- **Stage:** Stage 1 | **Prerequisites:** `S1b`
- **Operations:** `OP-023` | **Cases:** `CRED-004` (WS), `CRED-007` (raw WS output), `AC-025` (amended)
- **Fixtures:** `fixtures/ws-unknown-command.json`, `fixtures/synthetic-ws-auth-invalid.json`, `fixtures/synthetic-ws-interleaved-event.json`
- **Touched boundaries:** `src/core/transport/ws.ts`, `src/features/raw/` (`ws` classifier and passthrough), fake HA WebSocket server.
- **Spike pass condition:** Confirm whether Node 24 built-in `WebSocket` supports custom `User-Agent`, a 16 MiB incoming message bound, and timeouts under strict types without `as`; otherwise adopt `ws` package.
- **Observable pass condition:** `pnpm run check` proves the WebSocket acceptance cases in the [raw fallback contract](design.md#raw-api-fallbacks-passthrough-policy-single-classifier).

### S1e - Write coordinator, pre-dispatch intent journal, and crash recovery (~400 LOC estimated, ~570 built)

- **Stage:** Stage 1 | **Prerequisites:** `S1c`, `S1d`
- **Operations:** `OP-009` (coordinator contract) | **Cases:** `CRED-007` (`writes.log`), `AC-026`
- **Touched boundaries:** `src/core/writes/`, `src/features/core/writes-status.ts` (see the `S1e` amendment for the shared files it also touches).
- **Key requirement:** Exhaustive table test over `HA_AXI_READ_ONLY` (true/false) x `writes.allowWrites` (true/false) x grant-in-`writes.operations` (yes/no) x mode (preview/execute) x digest (missing/valid/expired/mismatched/stale-before-state) x journal append (ok/fail) x killed-process orphaned intent + fresh-process `--request-id` retry (`UNKNOWN_OUTCOME`, 1 total upstream mutation, `writes status <entryId>` recovery).
- **Observable pass condition:** `pnpm run check` proves the full gate matrix, `writes.log` redaction, and orphaned-intent recovery for the dedicated write commands.

### S1f - Cross-repo Artium admission and hosted verification (~400 LOC)

- **Stage:** Stage 1 | **Prerequisites:** `S1e`
- **Split:** See the [`S1f` split amendment](#amendments-2026-11-30); the `ha-axi` side is built and the Artium side below is held for the owner.
- **Cases:** `CRED-008`
- The held onboarding implements the [hosted contract](design.md#artium-hosted-contract-s1f) through `src/shared/api.ts` (closed `toolSchema` and per-invocation write-policy mapping), `tools/package.json`, `tools/pnpm-lock.yaml`, `tools/integrity.json`, `tools/inventories/ha-axi.json`, `tools/offered-review.json`, `src/server/adapters/credential-profile.ts`, `docs/tool-credentials.md` and `docs/safety.md`.
- Hosted verification runs locally against fake HTTPS Home Assistant with a test CA via `NODE_EXTRA_CA_CERTS`.
  Artium's own `pnpm check` must prove `doctor`, preview under `HA_AXI_READ_ONLY=true`, raw `api` and `ws` writes refused under `HA_AXI_READ_ONLY=true` and passed through when the host sets it to `false`, refusal on read-only/wrong-grant/read-only-instance, authorized execute with exact grant, private `--body-file`, `--payload-file` and `--stdin` (with outside-directory refusal), output bounds, `SIGTERM` mid-write leaving the intent journal intact after temp cleanup, and blocked flags and `http://` rejection.

### S2 - Diagnostics feature (~350 LOC estimated, ~218 built)

- **Stage:** Stage 2 | **Prerequisites:** `S1f`
- **Operations:** `OP-003`, `OP-004`, `OP-005`, `OP-006` | **Cases:** `AC-003`, `AC-004`, `AC-005`, `AC-006`, `AC-031`
- **Fixtures:** `fixtures/system-log-list.json`, `fixtures/repairs-list.json`, `fixtures/template-response.txt`, `fixtures/history-minimal.json`, `fixtures/logbook-empty.json`
  There is no standalone `config_entries/get` fixture in the evidence pack, so the integrations test uses the unchanged `fixtures/P-004-repairs-entries-response.json` probe response.
- **Touched boundaries:** `src/features/diagnostics/`, shared command and transport code, and the generated CLI registry and packaged inventory.
- **Observable pass condition:** `pnpm run check` verifies filtered `system_log/list`, `0 results` on repairs and logbook, integration config entries, `text/plain` template render and history rows.
  See the [as-built notes](#amendments-2026-11-30) for the hosted verification deferral.

### S3 - States, bare home summary, actions, and events (~450 LOC)

- **Stage:** Stage 2 | **Prerequisites:** `S1f`, `S2`
- **Operations:** `OP-007`, `OP-008`, `OP-009`, `OP-010`, `OP-026` | **Cases:** `TYPE-003` (malformed state), `AC-007`, `AC-008`, `AC-009`, `AC-010`, `AC-011`, `AC-026`, `AC-027`, `AC-028`
- **Fixtures:** `fixtures/state-sun.json`, `fixtures/rest-404-entity.json`, `fixtures/synthetic-malformed-state.json`, `fixtures/services-ws.json`, `fixtures/call-service-result.json`, `fixtures/synthetic-state-set.json`, `fixtures/synthetic-event-fire.json`
- **Touched boundaries:** `src/features/states/`, `src/features/actions/`, `src/features/core/home.ts`, shared command and write coordination code, and the generated CLI registry and packaged inventory.
  See the `S3` as-built note for the hosted inventory deferral.
- **Observable pass condition:** `pnpm run check` verifies the home summary with zero arguments and with an explicit profile, `INVALID_RESPONSE` on malformed state, `actions call` (entity readback, async unchanged state -> `executed_unverified`, non-entity target, `--return-response`, dangerous-service hard-deny), `states set` readback, and `events fire` (`executed_unverified`, no entity readback).

### S4a - Automations and execution traces (~450 LOC estimated)

- **Stage:** Stage 3 | **Prerequisites:** `S1f`, `S3`
- **Operations:** `OP-011`, `OP-012` | **Cases:** `AC-012`, `AC-013`
- **Fixtures:** `fixtures/automation-config.json`, `fixtures/automation-write-ok.json`, `fixtures/trace-list-sample.json`, `fixtures/trace-get-sample.json`, `fixtures/rest-404-resource.json`
- **Touched boundaries:** `src/features/automations/`, shared REST resource reads, and the generated command registry and packaged inventory.
- **Observable pass condition:** `pnpm run check` proves state-based listing (`attributes.id`), YAML-only `NOT_EDITABLE` on 404, `traces` + `trace-get <id> <run_id>`, `ALREADY_EXISTS` on create, stale-preview `CONFIRMATION_MISMATCH` on update, readback, and 404 delete confirmation.

### S4b - Scripts and scenes (~350 LOC)

- **Stage:** Stage 3 | **Prerequisites:** `S4a`
- **Operations:** `OP-013`, `OP-014`, `OP-024`, `OP-025` | **Cases:** `AC-014`, `AC-015`, `AC-029`, `AC-030`
- **Fixtures:** `fixtures/script-config.json`, `fixtures/synthetic-scene-config.json`, `fixtures/automation-write-ok.json`, `fixtures/rest-404-resource.json`
- **Touched boundaries:** `src/features/scripts/`, `src/features/scenes/`, generated registry + `artium-axi` inventory sync.
- **Observable pass condition:** `pnpm run check` proves object_id / `attributes.id` resolution, empty scene `0 results`, YAML-only `NOT_EDITABLE`, and full CRUD with readback and 404 delete confirmation.

### S5 - Registries (entity, device, area, floor, label) (~450 LOC)

- **Stage:** Stage 4a | **Prerequisites:** `S1f`, `S3`
- **Operations:** `OP-015`, `OP-016`, `OP-017` | **Cases:** `AC-016`, `AC-017`, `AC-018`
- **Fixtures:** `fixtures/registry-entity-sample.json`, `fixtures/label-create-result.json`, `fixtures/synthetic-registry-writes.json`
- **Touched boundaries:** `src/features/registries/`, generated registry + `artium-axi` inventory sync.
- **Key implementation requirements:** Entity `update` supports `area_id`, `labels`, `name`, `icon`, `disabled_by`, `hidden_by`, `new_entity_id` (preview warns explicitly on disable/rename hazards); device `update` supports `area_id`, `labels`, `name_by_user`, `disabled_by`; area/floor `create` returns generated `area_id`/`floor_id`; delete verifies absence via subsequent list readback.
- **Observable pass condition:** `pnpm run check` proves all 5 list filters, label/area/floor CRUD, entity/device updates with hazard warnings, and Artium dispatch.

### S6 - Helpers across all 9 types with read-modify-write (~550 LOC estimated, ~267 built)

- **Stage:** Stage 4b | **Prerequisites:** `S1f`, `S3`
- **Operations:** `OP-018`, `OP-019` | **Cases:** `AC-019`, `AC-020`
- **Fixtures:** `fixtures/helper-input-boolean.json`, `fixtures/synthetic-helpers-other.json`
- **Touched boundaries:** `src/features/helpers/`, generated registry + `artium-axi` inventory sync.
- **Key implementation requirements:** Table-driven Zod schema map and public CLI lifecycle test covering **all 9 helper types** (`input_boolean`, `input_number`, `input_text`, `input_select`, `input_datetime`, `input_button`, `counter`, `timer`, `schedule`), each using its exact `<type>_id` key, proving read-modify-write field preservation, explicit `--clear-icon` removal, stale-preview `CONFIRMATION_MISMATCH`, and delete readback.
- **Observable pass condition:** `pnpm run check` passes the 9-type helper table test and Artium dispatch.

### S7 - Strategy-safe Lovelace dashboards (~400 LOC estimated, ~210 built)

- **Stage:** Stage 4c | **Prerequisites:** `S1f`, `S3`
- **Operations:** `OP-020`, `OP-021` | **Cases:** `AC-021`, `AC-022`
- **Fixtures:** `fixtures/dashboard-config-strategy.json`, `fixtures/dashboard-config-views.json`
- **Touched boundaries:** `src/features/dashboards/`, generated registry + `artium-axi` inventory sync.
- **Observable pass condition:** `pnpm run check` proves `views` vs `strategy` union (`TYPE-002`), default overview (`url_path: null`), `lovelace/dashboards/update` metadata edit, `STRATEGY_OVERWRITE_REFUSED` without `--replace-strategy`, successful save + readback with `--replace-strategy --execute --confirm <digest>`, stale-preview rejection, and `url_path` vs `dashboard_id` mapping.

### S8 - Opt-in live commissioning against HAOS

- **Stage:** Stage 5 | **Prerequisites:** `S1a` to `S7` green offline, explicit owner approval for live writes, dedicated admin Long-Lived Access Token via SecretRef.
- **Safety harness (`scripts/live-commissioning.ts`, `scripts/commissioning/harness.ts`):** All live S8 runs route through the commissioning harness, which enforces three rules in code (proved offline in `test/live-commissioning.test.ts`):
  1. Reads and records the persistent notification list (`persistent_notification/get`) and any object a case will touch before the first write, compares after every case (excluding Home Assistant-managed `modified_at` fields), and stops immediately on any unexpected change.
  2. Refuses to send any REST or WebSocket request to a live origin without the configured token.
  3. Runs device-registry update probes such as `P-017D` only against a device marked disposable in the run configuration, refusing otherwise.

  The harness requires a recorded fresh backup ID before the first write of any run, and its Artium dispatch mode (`"dispatch": "artium"`, proved offline in `test/live-commissioning-artium.test.ts`) sends every case write through the `artium-axi` client while the guard reads stay direct; see the [live commissioning record](../commissioning/s8-standalone-live.md#artium-dispatch-mode).
- **Live checklist (excludes offline-only fault/hostile-input cases `AC-008`, `AC-024` hostile inputs, `AC-026`, `CRED-002`, `CRED-005`, `CRED-007`):**
  1. Read-only live replay: `AC-001` to `AC-007`, `AC-009`, `AC-012`, `AC-014`, `AC-016`, `AC-019`, `AC-021`, `AC-023`, `AC-025` (allowlisted WS read such as `get_config`, since `P-023` is vendor-error evidence), `AC-027`, `AC-031`, and live `CRED-008` (`doctor` + preview under `HA_AXI_READ_ONLY=true` through Artium HTTPS).
  2. Approved self-cleaning writes using per-run unique IDs (`ha_axi_probe_<run_id>`), pre-create absence checks, and run-owned cleanup following [probes/self-cleaning-writes.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/probes/self-cleaning-writes.md): replays `AC-010`, `AC-013`, `AC-017`, `AC-020`, `AC-022` and closes `P-010`, `P-026`, `P-024`, `P-017`, `P-017E`, `P-019B` (all 8 helper types), `P-021B`, `P-022W`, `P-023W`.
  3. **Disposable HA container mandatory** for `P-014` / `P-025` (scene config writes, because HA Core `scene.py` assigns IDs to unrelated scenes lacking them; keep pending if no disposable container is available) and `P-017D` (device registry update, which requires a disposable test device).
- **Exit check:** Results recorded separately from offline passes with timestamp, HAOS version, and per-probe outcome; skipped probes remain marked pending.
