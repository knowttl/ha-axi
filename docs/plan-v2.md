# ha-axi v2.0 integration config flows implementation plan

This plan builds ha-axi v2.0 from [the approved design](design/v2-config-flows.md): integration config flows and entry lifecycle commands for agents that run `ha-axi` against Home Assistant Core 2026.11.3.
It has four slices, in order: feature migration with reads and raw unlocking (S1), flow engine and secret injection (S2), entry lifecycle with docs and the Artium contract (S3), and a disposable-container live probe (S4).
Every unit names its design lines, boundary, Done when and proving check.
Each unit carries the design's secret redaction, write-gate (D1), lifecycle scope (D2) and fake-only or container-only verification rules as checks it must pass.
The v1 plan stays in [design/implementation-plan.md](design/implementation-plan.md).

## How to read this

A unit is done only when its evidence exists and passes.
This plan describes the work and does not instruct anyone to start a unit.
Evidence runs offline against FakeHa on loopback, except S4, which touches only a disposable container on 127.0.0.1 and never the owner's Home Assistant.
Every unit is done, and its live evidence is in [the disposable-container commissioning record](commissioning/v2-config-flows-disposable.md).
The plan stays because its [Decisions](#decisions) record behaviour that no other document records, such as the default `--kind` and the outcome of intermediate flow results.

## Build order

1. S1.1 Migrate integrations list into the integrations feature module (first)
1. S1.2 Add integrations get and subentries list reads with resource ID validation (after S1.1)
1. S1.3 Add integrations handlers and flows list reads (after S1.2)
1. S1.4 Unlock flow routes and add read classifications on the raw fallbacks (after S1.3)
1. S2.1 Add the integrations.flow, integrations.manage and integrations.delete grants (after S1.4)
1. S2.2 Add resolveFlowSecret for secret-env and secret-file bindings (after S2.1)
1. S2.3 Extend the write coordinator with onError, preview, Readback.help and canonical JSON bodies (after S2.1)
1. S2.4 Store external step URLs in protected files (after S2.3)
1. S2.5 Render flow results of all eight FlowResultType values (after S2.4)
1. S2.6 Add flows start, options start and subentries start with create_entry readback (after S2.5, S2.3)
1. S2.7 Add flows step with payload, menu option and secret bindings (after S2.6, S2.2)
1. S2.8 Add flows resume, abort and ignore with replay and unknown-outcome guidance (after S2.7)
1. S3.1 Add integrations reload, disable and enable (after S2.8)
1. S3.2 Add integrations remove and subentries delete with verified readback (after S3.1)
1. S3.3 Document the integrations commands and the Artium secret contract (after S3.2)
1. S4.1 Spike: boot the disposable container and mint a throwaway token within a bounded time (after S3.3)
1. S4.2 Add the probe harness with isolated container, config, onboarding and teardown (after S4.1)
1. S4.3 Probe local_todo, group and workday flows against the container (after S4.2)
1. S4.4 Add the synthetic ha_axi_probe component and its probes (after S4.3)
1. S4.5 Record the sanitized live probe summary (after S4.4)

## Units

### S1.1 Migrate integrations list into the integrations feature module

Slice: 1
Depends on: none
Design: `docs/design/v2-config-flows.md:31`, `docs/design/v2-config-flows.md:33`, `docs/design/v2-config-flows.md:152`, `docs/design/v2-config-flows.md:256`
Boundary: src/features/integrations/{feature,commands}.ts, src/features/diagnostics/, src/cli.ts, generated registry
Estimated hand-written product lines added: 150

Done when:
- `ha-axi integrations list` and `--domain <domain>` print the same four columns (domain, title, state, entryId) and the same empty-state line as before the move
- `src/features/diagnostics/` no longer registers `integrations list`, and `--help` shows it under the integrations feature
- pnpm run registry:generate output is committed and pnpm run registry:check passes
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/cli.test.ts and test/integrations-reads.test.ts list cases
- pnpm run registry:check
- pnpm run check:file-length (target: no source file over 1,000 code lines (TYPE-007))

### S1.2 Add integrations get and subentries list reads with resource ID validation

Slice: 1
Depends on: S1.1
Design: `docs/design/v2-config-flows.md:125`, `docs/design/v2-config-flows.md:130`, `docs/design/v2-config-flows.md:148`, `docs/design/v2-config-flows.md:153`, `docs/design/v2-config-flows.md:156`, `docs/design/v2-config-flows.md:218`
Boundary: src/features/integrations/commands.ts, test/support/fake-ha.ts
Estimated hand-written product lines added: 220

Done when:
- `integrations get <entry_id>` prints entry metadata, supports_options, supports_reconfigure, supported_subentry_types, disabled_by, reason and a subentries summary when num_subentries > 0, with next-step help
- `integrations subentries list <entry_id>` prints the four-column table or `0 results: no subentries for <entry_id>`
- An unknown entry id exits 5 with NOT_FOUND
- Every resource ID is checked against /^[A-Za-z0-9_-]{1,128}$/ before credentials are resolved, and an invalid ID exits 2 with no request sent
- FakeHa `WsReply.frames` accepts `(id, message)` and every existing test still passes unchanged
- Both commands run under HA_AXI_READ_ONLY=true and never request a grant
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-reads.test.ts get and subentries list cases
- table test of invalid resource IDs in test/integrations-reads.test.ts

### S1.3 Add integrations handlers and flows list reads

Slice: 1
Depends on: S1.2
Design: `docs/design/v2-config-flows.md:34`, `docs/design/v2-config-flows.md:126`, `docs/design/v2-config-flows.md:154`, `docs/design/v2-config-flows.md:155`, `docs/design/v2-config-flows.md:221`
Boundary: src/features/integrations/commands.ts
Estimated hand-written product lines added: 230

Done when:
- `integrations handlers` prints at most 100 domains with `count`, `total` and a help hint for `--search` and `--all`; `--all` prints every domain; `--search` and `--type` filter
- `integrations flows list` prints flows[N]{flowId,handler,source,stepId,ignorable} with compact placeholders taken from context.title_placeholders and context.unique_id, or an empty-state line
- `ignorable` is true only when the flow context has a unique_id, and help offers `flows resume` and, when ignorable, `flows ignore`
- Neither command registers a `--show-advanced` flag
- Both commands run under HA_AXI_READ_ONLY=true and never request a grant
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-reads.test.ts handlers and flows list cases (target: handlers output is capped at 100 entries by default (design line 154))

### S1.4 Unlock flow routes and add read classifications on the raw fallbacks

Slice: 1
Depends on: S1.3
Design: `docs/design/v2-config-flows.md:23`, `docs/design/v2-config-flows.md:52`, `docs/design/v2-config-flows.md:53`, `docs/design/v2-config-flows.md:54`, `docs/design/v2-config-flows.md:55`, `docs/design/v2-config-flows.md:90`, `docs/design/v2-config-flows.md:112`, `docs/design/v2-config-flows.md:223`
Boundary: src/features/raw/classify.ts, src/core/transport/ws.ts
Estimated hand-written product lines added: 70

Done when:
- Raw `api` POST and DELETE to the config, options and subentries flow routes are no longer refused, and are classified as writes that pass through the existing raw write gate and writes.log (D1)
- Raw `api` GET of `.../flow/{flow_id}` and its options and subentries variants is classified as a write, never a read
- `/api/config/config_entries/entry` and `/api/config/config_entries/flow_handlers` are `$`-anchored read GETs
- `config_entries/get_single`, `config_entries/flow/progress` and `config_entries/subentries/list` are WS reads, and `config_entries/flow/` is no longer a deferred WS prefix
- The two refusal messages in classify.ts are updated so they no longer say the flow families are deferred
- A raw flow write still refuses execution when HA_AXI_READ_ONLY=true or writes.allowWrites is not true
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/raw-api.test.ts and test/raw-ws.test.ts classification table covering every route and method in design lines 105-118 and 120-131

### S2.1 Add the integrations.flow, integrations.manage and integrations.delete grants

Slice: 2
Depends on: S1.4
Design: `docs/design/v2-config-flows.md:14`, `docs/design/v2-config-flows.md:58`, `docs/design/v2-config-flows.md:193`
Boundary: src/core/registry/types.ts and generated registry, inventory and credential schema
Estimated hand-written product lines added: 15

Done when:
- `grantIdSchema` contains the three new grant IDs and no command uses them yet
- pnpm run registry:generate output is committed and pnpm run registry:check passes
- The regenerated registry, inventory and credential schema show no drift; the inventory's `confirmedWrites` gains the three IDs only in the units that register the first write command using each grant (S2.6, S3.1, S3.2), because the generator derives it from registered write commands
- The TYPE-005 rule-proof still passes
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- pnpm run registry:check
- pnpm run rule-proofs

### S2.2 Add resolveFlowSecret for secret-env and secret-file bindings

Slice: 2
Depends on: S2.1
Design: `docs/design/v2-config-flows.md:38`, `docs/design/v2-config-flows.md:39`, `docs/design/v2-config-flows.md:40`, `docs/design/v2-config-flows.md:41`, `docs/design/v2-config-flows.md:42`, `docs/design/v2-config-flows.md:181`, `docs/design/v2-config-flows.md:182`, `docs/design/v2-config-flows.md:183`, `docs/design/v2-config-flows.md:224`
Boundary: src/core/credentials/config.ts (the only reader of host.env)
Estimated hand-written product lines added: 120

Done when:
- `resolveFlowSecret(ref, host, files, redactor)` reads an env var or a file and never accepts a secret value in argv
- A `--secret-env` variable name must match /^[A-Za-z_][A-Za-z0-9_]*$/ and a name starting with `HA_AXI_` is refused with INVALID_ARGUMENT
- A `--secret-file` path must be absolute through `filePathProblem` and is read through `PrivateFiles.read(path, "secret", true)`; a file that is not 0600 or is a symlink fails with CONFIG_INSECURE
- UTF-8, spaces and multiline PEM values are accepted, and at most one trailing `\r?\n` is stripped from a file
- Field names accept dotted section paths and refuse `__proto__`, `constructor`, `prototype`, empty segments and a field bound twice, with INVALID_ARGUMENT
- A resolved value is registered in the Redactor only when its length is at least 8, so a four-character PIN is never registered
- pnpm run check:boundaries passes with no `process.env` read outside src/core/credentials/
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-secrets.test.ts resolveFlowSecret cases
- pnpm run check:boundaries
- short PIN case: Redactor.register is skipped below 8 characters (target: a value shorter than 8 characters is never registered in the Redactor (design line 42))

### S2.3 Extend the write coordinator with onError, preview, Readback.help and canonical JSON bodies

Slice: 2
Depends on: S2.1
Design: `docs/design/v2-config-flows.md:45`, `docs/design/v2-config-flows.md:46`, `docs/design/v2-config-flows.md:47`, `docs/design/v2-config-flows.md:48`, `docs/design/v2-config-flows.md:49`, `docs/design/v2-config-flows.md:192`, `docs/design/v2-config-flows.md:193`, `docs/design/v2-config-flows.md:195`, `docs/design/v2-config-flows.md:197`, `docs/design/v2-config-flows.md:198`, `docs/design/v2-config-flows.md:199`, `docs/design/v2-config-flows.md:201`
Boundary: src/core/writes/coordinator.ts and src/core/writes/digest.ts
Estimated hand-written product lines added: 200

Done when:
- An optional `WritePlan.onError` maps an HTTP 400 `{"errors": {...}}` body to INVALID_ARGUMENT (exit 2) printing field errors for both string and string[] values, maps text/plain `Failed dependencies` to UPSTREAM_ERROR (exit 6), and maps a reload HTTP 403 to NOT_EDITABLE without the admin-token hint
- A plan without `onError` behaves exactly as before
- An optional `WritePlan.preview` supplies the preview output with zero upstream requests, so preview never calls `GET .../flow/{flow_id}`
- An optional `Readback.help` appears in the output after `verify()`
- REST JSON bodies are serialized with `canonicalJson`, so a reformatted or reordered payload yields the same `--confirm` digest
- Preview still works under HA_AXI_READ_ONLY=true, and execution still requires writes.allowWrites, the exact grant, a valid `--confirm` and a fsynced intent record before dispatch (D1)
- A confirmation older than 300 seconds is refused using virtualClock, with no real timer
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- existing coordinator and write-gate tests pass unchanged
- new coordinator tests for onError, preview, help and canonical digest
- virtualClock expiry case (target: confirmation TTL is 300 seconds (design line 192))

### S2.4 Store external step URLs in protected files

Slice: 2
Depends on: S2.3
Design: `docs/design/v2-config-flows.md:50`, `docs/design/v2-config-flows.md:137`, `docs/design/v2-config-flows.md:173`, `docs/design/v2-config-flows.md:267`
Boundary: protected local storage and the output layer
Estimated hand-written product lines added: 90

Done when:
- Atomically write the complete external URL to a 0600 file inside a 0700 directory, print its path and the resume command, and remove the file on resume, abort or completion
- The state token never appears in stdout, stderr, writes.log or fixtures, verified by a canary scan
- writes.log contains no URL and no secret for a flow step that returned an external URL
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- redaction table test in test/integrations-secrets.test.ts covering every place a JWT can appear
- writes.log content assertion

### S2.5 Render flow results of all eight FlowResultType values

Slice: 2
Depends on: S2.4
Design: `docs/design/v2-config-flows.md:36`, `docs/design/v2-config-flows.md:133`, `docs/design/v2-config-flows.md:134`, `docs/design/v2-config-flows.md:135`, `docs/design/v2-config-flows.md:136`, `docs/design/v2-config-flows.md:137`, `docs/design/v2-config-flows.md:138`, `docs/design/v2-config-flows.md:139`, `docs/design/v2-config-flows.md:140`, `docs/design/v2-config-flows.md:141`, `docs/design/v2-config-flows.md:142`, `docs/design/v2-config-flows.md:171`, `docs/design/v2-config-flows.md:172`, `docs/design/v2-config-flows.md:173`, `docs/design/v2-config-flows.md:174`, `docs/design/v2-config-flows.md:175`, `docs/design/v2-config-flows.md:176`
Boundary: src/features/integrations/schema.ts and flows.ts
Estimated hand-written product lines added: 380

Done when:
- A pure renderer handles form, menu, external, external_done, progress, progress_done, abort and create_entry fixtures
- A form renders fields[N]{name,type,required,secret,default,visible}, flattens nested section schemas to dotted names with a `nested: true` note, and renders an empty or null data_schema as a confirmation-only form
- A field is flagged secret when its selector is a text selector of type password or its name matches SECRET_KEY
- The default of every field flagged secret renders as `[SECRET default]`, including a password-selector field named `pin` whose name the key-based redactor does not match, and the real default never reaches stdout
- A menu with string[] or Record options renders options[N]{stepId,label} without HA's next_step_id schema
- external prints the protected URL file path plus handoff help and never launches a browser; progress prints progressAction plus a resume command; progress_done prints a resume hint
- abort with reason reconfigure_successful prints `completed: true` with exit 0 and a `get` or `subentries list` hint; any other abort prints its reason
- create_entry maps next_flow `config_flow`, `options_flow` and `config_subentries_flow` to kinds config, options and subentries and prints the exact `flows resume` command
- No `--show-advanced` flag exists
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-flows.test.ts renderer cases for all eight FlowResultType values
- pnpm run check:file-length (target: no source file over 1,000 code lines (TYPE-007))

### S2.6 Add flows start, options start and subentries start with create_entry readback

Slice: 2
Depends on: S2.5, S2.3
Design: `docs/design/v2-config-flows.md:23`, `docs/design/v2-config-flows.md:36`, `docs/design/v2-config-flows.md:111`, `docs/design/v2-config-flows.md:115`, `docs/design/v2-config-flows.md:117`, `docs/design/v2-config-flows.md:157`, `docs/design/v2-config-flows.md:158`, `docs/design/v2-config-flows.md:159`, `docs/design/v2-config-flows.md:190`, `docs/design/v2-config-flows.md:192`, `docs/design/v2-config-flows.md:193`, `docs/design/v2-config-flows.md:197`, `docs/design/v2-config-flows.md:198`, `docs/design/v2-config-flows.md:199`, `docs/design/v2-config-flows.md:200`, `docs/design/v2-config-flows.md:204`, `docs/design/v2-config-flows.md:208`, `docs/design/v2-config-flows.md:209`, `docs/design/v2-config-flows.md:210`, `docs/design/v2-config-flows.md:212`
Boundary: src/features/integrations/commands.ts and flows.ts
Estimated hand-written product lines added: 380

Done when:
- `flows start <domain> [--reconfigure <entry_id>]`, `options start <entry_id>` and `subentries start <entry_id> <subentry_type> [--reconfigure <subentry_id>]` each print a preview with `confirm` and `expiresAt` and send no mutating request without `--execute --confirm` (D1)
- Execution requires the integrations.flow grant, writes.allowWrites and HA_AXI_READ_ONLY not true, and every refusal is covered by a gate-matrix test
- Each start journals an intent record before dispatch and an outcome record after, and writes.log holds no secret value
- A create_entry on a config flow is read back through `get_single` as executed_verified with `integrations remove <entry_id>` in help
- A create_entry on a subentries flow diffs `subentries list` before and after: one new subentry is executed_verified with the `subentries delete` undo command, and a missing `--entry-id` or several new subentries is executed_unverified with `subentries list` in help
- A create_entry on an options flow is executed_unverified with `options start <entry_id>` as the undo hint
- A form with inline `errors` and HTTP 200 exits 0 as executed_verified with a retry `flows step` command; a 400 flow error exits 2; an unknown handler exits 5
- help carries `--kind options` or `--kind subentries --entry-id <entry_id>` where the later commands need them
- pnpm run registry:generate output is committed and pnpm run registry:check passes
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-flows.test.ts start and readback cases
- test/integrations-secrets.test.ts grant, read-only and write-gate matrix for the start commands
- pnpm run registry:check

### S2.7 Add flows step with payload, menu option and secret bindings

Slice: 2
Depends on: S2.6, S2.2
Design: `docs/design/v2-config-flows.md:40`, `docs/design/v2-config-flows.md:41`, `docs/design/v2-config-flows.md:42`, `docs/design/v2-config-flows.md:43`, `docs/design/v2-config-flows.md:161`, `docs/design/v2-config-flows.md:171`, `docs/design/v2-config-flows.md:178`, `docs/design/v2-config-flows.md:181`, `docs/design/v2-config-flows.md:182`, `docs/design/v2-config-flows.md:183`, `docs/design/v2-config-flows.md:184`, `docs/design/v2-config-flows.md:192`, `docs/design/v2-config-flows.md:224`
Boundary: src/features/integrations/commands.ts and flows.ts
Estimated hand-written product lines added: 330

Done when:
- `flows step <flow_id>` takes `--kind` and `--entry-id` (the subentries readback needs `--entry-id`), and `--menu-option`, or `--payload-file`/`--stdin`, plus repeatable `--secret-env` and `--secret-file`; `--menu-option` is exclusive with `--payload-file`, `--stdin`, `--secret-env` and `--secret-file` (it combines with `--kind` and `--entry-id`), and an empty body is allowed for confirmation-only forms
- Preview is stateless, never calls `GET .../flow/{flow_id}`, and prints each secret-bound field only as `[SECRET env:VAR]` or `[SECRET file:/path]`
- Resolved secrets are merged into the canonical JSON body in memory for the digest and the dispatch and never reach stdout, stderr, argv, `--confirm`, `flow_id` or writes.log, including a four-character PIN
- Changing a secret value between preview and execute fails with CONFIRMATION_MISMATCH
- A field supplied twice across payload, secret-env and secret-file is refused with INVALID_ARGUMENT before credentials are resolved
- Execution is gated as in S2.6 (D1); HA_AXI_READ_ONLY=true allows preview only
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-secrets.test.ts step cases: PIN, digest mismatch, duplicate field, HA_AXI_ refusal, insecure file, argv secret refusal
- test/integrations-flows.test.ts step cases

### S2.8 Add flows resume, abort and ignore with replay and unknown-outcome guidance

Slice: 2
Depends on: S2.7
Design: `docs/design/v2-config-flows.md:112`, `docs/design/v2-config-flows.md:114`, `docs/design/v2-config-flows.md:127`, `docs/design/v2-config-flows.md:160`, `docs/design/v2-config-flows.md:162`, `docs/design/v2-config-flows.md:163`, `docs/design/v2-config-flows.md:192`, `docs/design/v2-config-flows.md:203`, `docs/design/v2-config-flows.md:212`
Boundary: src/features/integrations/commands.ts and flows.ts
Estimated hand-written product lines added: 250

Done when:
- `flows resume <flow_id>` accepts `--kind` and `--entry-id`, defaults to kind config when `--kind` is omitted, and uses a stateless preview that never calls `GET .../flow/{flow_id}`
- `flows abort <flow_id>` accepts `--kind` only, defaults to kind config when it is omitted, and uses the same stateless preview
- A 404 on a flow of the wrong kind exits 5 with a hint to retry with `--kind`
- `flows abort` prints aborted, flowId and kind; `flows ignore <flow_id> --title <title>` prints ignored, flowId and title; ignore of a flow with no unique_id exits 5 with NOT_EDITABLE
- All three commands use the integrations.flow grant and the D1 preview and `--confirm` flow
- A repeated `--request-id` replays the journal outcome without a second dispatch, and UNKNOWN_OUTCOME (exit 7) help tells the agent to run `integrations list`, `get` or `subentries list` before `flows resume`
- A discovery flow listed by `flows list` can be resumed and ignored end to end against FakeHa
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-flows.test.ts resume, abort, ignore and discovery cases
- test/integrations-secrets.test.ts request-id replay and UNKNOWN_OUTCOME cases

### S3.1 Add integrations reload, disable and enable

Slice: 3
Depends on: S2.8
Design: `docs/design/v2-config-flows.md:22`, `docs/design/v2-config-flows.md:46`, `docs/design/v2-config-flows.md:164`, `docs/design/v2-config-flows.md:165`, `docs/design/v2-config-flows.md:201`, `docs/design/v2-config-flows.md:222`
Boundary: src/features/integrations/lifecycle.ts and commands.ts
Estimated hand-written product lines added: 230

Done when:
- `reload <entry_id>` prints entryId, state and requireRestart, and a HTTP 403 `Entry cannot be reloaded` exits 5 as NOT_EDITABLE with a restart suggestion
- `disable` and `enable` exit 0 as a no-op when the entry is already in the target state, and otherwise print entryId, disabledBy and requireRestart
- All three require the integrations.manage grant and the D1 preview and `--confirm` flow, and the gate matrix is covered by tests
- No `integrations update` command or `config_entries/update` call exists in v2.0 (D2), and `integrations update` is an unknown command
- pnpm run registry:generate output is committed and pnpm run registry:check passes
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-lifecycle.test.ts reload, disable and enable cases
- assertion that the registry lists no integrations update command
- pnpm run registry:check

### S3.2 Add integrations remove and subentries delete with verified readback

Slice: 3
Depends on: S3.1
Design: `docs/design/v2-config-flows.md:22`, `docs/design/v2-config-flows.md:111`, `docs/design/v2-config-flows.md:166`, `docs/design/v2-config-flows.md:167`, `docs/design/v2-config-flows.md:208`, `docs/design/v2-config-flows.md:211`
Boundary: src/features/integrations/lifecycle.ts and commands.ts
Estimated hand-written product lines added: 200

Done when:
- `remove <entry_id>` prints removed, entryId and requireRestart and is verified executed_verified when `get_single` returns not_found
- `subentries delete <entry_id> <subentry_id>` prints deleted, entryId and subentryId and is verified absent through `subentries list`
- An entry or subentry still present after the call exits 6 with READBACK_MISMATCH
- Both require the integrations.delete grant and the D1 preview and `--confirm` flow, and neither runs under HA_AXI_READ_ONLY=true or without writes.allowWrites
- The undo commands printed by S2.6 (`remove`, `subentries delete`) now exist and resolve
- pnpm run registry:generate output is committed and pnpm run registry:check passes
- Every new test runs offline against FakeHa under the network guard, and no test or script touches a real Home Assistant
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- test/integrations-lifecycle.test.ts remove and subentries delete cases
- pnpm run registry:check

### S3.3 Document the integrations commands and the Artium secret contract

Slice: 3
Depends on: S3.2
Design: `docs/design/v2-config-flows.md:43`, `docs/design/v2-config-flows.md:58`, `docs/design/v2-config-flows.md:184`, `docs/design/v2-config-flows.md:258`, `docs/design/v2-config-flows.md:280`
Boundary: skills/ha-axi/SKILL.md, docs/design/design.md, generated inventory and credential schema
Estimated hand-written product lines added: 0

Done when:
- `SKILL.md` documents every registered integrations command, the preview, `--execute --confirm` flow, the secret flags and the undo commands
- `SKILL.md` and docs/design/design.md state that `integrations update` is not in v2.0 and that backups are a separate v2.1 design
- docs/design/design.md states the hosted contract that the Artium adapter confines `--secret-file` to the per-call TMPDIR and blocks `--secret-env`; the inventory has no option policy, so enforcement and its proof live in the Artium adapter and are not proven by this repository (see Gaps)
- The hand-off to the Artium adapter owner is filed with two fake-only adapter checks: a hosted `integrations flows step` call with `--secret-env` is refused, and one with a `--secret-file` path outside the per-call TMPDIR is refused; docs/design/design.md and `SKILL.md` state that integrations write commands must not be offered through Artium until both checks pass in the Artium adapter, so this unit does not claim either restriction is proven
- pnpm run registry:generate output is committed and pnpm run registry:check passes
- pnpm run check:artium passes when ARTIUM_AXI_REPO is set and prints `skip artium` otherwise
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- pnpm run registry:check
- pnpm run check:artium
- test asserting SKILL.md names every registered integrations command, added by this unit if none exists

### S4.1 Spike: boot the disposable container and mint a throwaway token within a bounded time

Slice: 4 (spike)
Depends on: S3.3
Design: `docs/design/v2-config-flows.md:226`, `docs/design/v2-config-flows.md:230`, `docs/design/v2-config-flows.md:231`, `docs/design/v2-config-flows.md:232`, `docs/design/v2-config-flows.md:233`, `docs/design/v2-config-flows.md:236`, `docs/design/v2-config-flows.md:237`, `docs/design/v2-config-flows.md:238`, `docs/design/v2-config-flows.md:239`
Boundary: scratch only: ghcr.io/home-assistant/home-assistant:2026.11.3 on 127.0.0.1
Estimated hand-written product lines added: 0

Done when:
- Hypothesis: the minimal configuration.yaml without `default_config:` boots the pinned image bound to 127.0.0.1 on an ephemeral port, and the three-step onboarding bootstrap yields a working long-lived token
- Measured: the token authenticates `GET /api/` within 120 seconds of `docker run`, with `ss` showing no listener on 0.0.0.0 and the container removed afterwards
- The measurement is recorded in the S4.2 pull request body, and a failure is reported as a design question rather than worked around

Evidence:
- one measured run recorded in the S4.2 pull request, with the 120 second threshold (target: token usable within 120 seconds of container start (spike threshold))

### S4.2 Add the probe harness with isolated container, config, onboarding and teardown

Slice: 4
Depends on: S4.1
Design: `docs/design/v2-config-flows.md:60`, `docs/design/v2-config-flows.md:228`, `docs/design/v2-config-flows.md:229`, `docs/design/v2-config-flows.md:230`, `docs/design/v2-config-flows.md:231`, `docs/design/v2-config-flows.md:232`, `docs/design/v2-config-flows.md:233`, `docs/design/v2-config-flows.md:234`, `docs/design/v2-config-flows.md:235`, `docs/design/v2-config-flows.md:236`, `docs/design/v2-config-flows.md:237`, `docs/design/v2-config-flows.md:238`, `docs/design/v2-config-flows.md:239`, `docs/design/v2-config-flows.md:259`
Boundary: scripts/probe-config-flows.ts
Estimated hand-written product lines added: 380

Done when:
- The script binds only `127.0.0.1:0:8123`, mounts a configuration.yaml without `default_config:`, and loads only config, local_todo, group and workday
- It uses a temp HA_AXI_CONFIG with allowInsecureHttp for the loopback URL and a temp HA_AXI_WRITE_LOG, and never reads or writes ~/.config/ha-axi/ or ~/.local/state/ha-axi/
- The throwaway token is written to a 0600 temp file and never printed
- try/finally and SIGINT/SIGTERM handlers run `docker rm -f` and delete the temp directories, shown by a test that kills the script mid-run
- The script refuses to run without an explicit opt-in flag and is not invoked by pnpm run check
- The script passes TYPE-006, TYPE-007, typecheck and lint
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- pnpm run check:comments
- pnpm run check:file-length (target: probe script under 1,000 code lines (TYPE-007))
- offline test of the harness argument handling and cleanup with docker stubbed

### S4.3 Probe local_todo, group and workday flows against the container

Slice: 4
Depends on: S4.2
Design: `docs/design/v2-config-flows.md:240`, `docs/design/v2-config-flows.md:241`, `docs/design/v2-config-flows.md:242`, `docs/design/v2-config-flows.md:243`
Boundary: scripts/probe-config-flows.ts
Estimated hand-written product lines added: 260

Done when:
- local_todo runs start, create_entry, get, reload, a duplicate start and step ending in abort already_configured, then remove verified absent
- group runs start, menu with `--menu-option`, form, create_entry, options start, step, then remove
- workday runs multi-step forms, create_entry, options start, disable, enable, then remove
- Every write in the probe uses preview, `--execute` and `--confirm` (D1) against the container only
- The probe summary contains no token, secret or URL query, and the container is gone afterwards
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- one live probe run against the disposable container, output pasted in the pull request

### S4.4 Add the synthetic ha_axi_probe component and its probes

Slice: 4
Depends on: S4.3
Design: `docs/design/v2-config-flows.md:244`, `docs/design/v2-config-flows.md:245`, `docs/design/v2-config-flows.md:276`
Boundary: scripts/probe-config-flows.ts and the ha_axi_probe custom component
Estimated hand-written product lines added: 420

Done when:
- The mounted configuration.yaml adds `ha_axi_probe:` to the harness's module list, and the component is self-contained, makes no external network call and is MIT-licensed
- The probe covers external with a loopback callback then `flows resume`, progress then `flows resume`, subentries add, reconfigure, list and delete, a password field bound with `--secret-env` and `--secret-file`, reconfigure ending in abort reconfigure_successful, next_flow chaining, and discovery flows with and without a unique_id through list, resume and ignore
- The secret value used in the probe appears nowhere in the probe output, the container-side writes.log or the summary
- All traffic stays on 127.0.0.1 and the container is removed afterwards
- No new or changed source file has comments (TYPE-006) or exceeds 1,000 code lines (TYPE-007)
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- one live probe run against the disposable container, output pasted in the pull request
- grep of probe output and writes.log for the secret value finds nothing

### S4.5 Record the sanitized live probe summary

Slice: 4
Depends on: S4.4
Design: `docs/design/v2-config-flows.md:246`, `docs/design/v2-config-flows.md:259`, `docs/design/v2-config-flows.md:285`
Boundary: docs/commissioning/v2-config-flows-disposable.md
Estimated hand-written product lines added: 0

Done when:
- docs/commissioning/v2-config-flows-disposable.md exists with the image tag, date, each probe's result and the clean teardown
- The record contains no token, secret, URL query or owner Home Assistant address
- If Docker is unavailable in the build environment the record states the run as unverified and the slice stays open
- pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check passes at the unit's head

Evidence:
- pnpm run check
- grep of the record for token, secret and query patterns finds nothing

## Decisions

1. The design's counts said 11 write commands (since corrected to 12), but its inventory lists 12 (`flows start|resume|step|abort|ignore`, `options start`, `subentries start|delete`, `reload`, `disable`, `enable`, `remove`) and D2 excludes `update`. Assumption: 12 write commands and 5 reads, and tests assert the registry, not the summary count. Source: design lines 13, 150-167.
2. Intermediate flow results (`form`, `menu`, `external`, `progress`) have no created object to read back. Assumption: an HTTP 200 FlowResult is its own verification, so the outcome is `executed_verified`, and only `create_entry` uses the readback rules. Source: design lines 204, 206-212.
3. Stateless previews for `step`, `resume` and `abort` have no before-state. Assumption: the digest covers the normalized REST request (method, path, canonical JSON body with resolved secrets merged) and the base-state hash is empty. Source: design lines 48, 183, 192.
4. When `--kind` is omitted on `resume`, `step` or `abort`, the command defaults to kind `config` and does not fail locally. A 404 prints a hint to retry with `--kind`. `flows ignore` takes no `--kind` because it is a WebSocket command. Source: design lines 160-163, 200.
5. `ignorable` in `flows list` means the flow context carries a `unique_id`. Source: design lines 126, 155, 203.
6. For hosted Artium, `--secret-env` is blocked and `--secret-file` is confined to the per-call TMPDIR, taking the stricter of the design's "allowlists or blocks". The inventory has no option policy, so this is a documented contract enforced by the Artium adapter, not proven in this repository. Source: design lines 43, 184.
7. The complete external URL is written to a protected local file, while output and logs keep the state token redacted. Source: design lines 50, 173.
8. The live probe is opt-in and never part of `pnpm run check`. S4.1 is a spike because whether the pinned image boots and onboards within a bounded time is answered by one measured run. If Docker is unavailable in the build environment, S4.5 records the run as unverified and slice 4 stays open. Source: design lines 226-246.
9. A unit's `pnpm run check` run includes `check:artium` only as the project's gate defines it, which skips when `ARTIUM_AXI_REPO` is unset. Source: docs/testing.md.
10. The design's 15 findings and the builder check are already folded into the design, so this plan adds no further owner questions. A fresh reader raised 8 questions, all 8 were settled as the assumptions above or are left to the builder.
11. Unit IDs `S<slice>.<n>` map to the four build slices in order. The first unit of each slice depends on the last unit of the previous slice so the order is explicit. No verification kit exists, so every unit's evidence is a check.
12. Size estimates count hand-written product lines added, excluding tests, fixtures, docs and generated files. S2 is split into eight units and S4 into five so each fits one pull request.

## Open questions

None. Each question the builder check raised is recorded above as an assumption for the pull request review to confirm or change.

## Gaps

- `VISION.md`: missing. `/vision` would create it.
- Glossary: missing. `/glossary` would create it.
- Verification kit under `.agents/skills/verify-<app>/`: missing, so user-facing units name checks. `/verification` would create it.
- Artium adapter enforcement of the `--secret-env` block and `--secret-file` TMPDIR confinement: the ha-axi inventory cannot express option policy and `check:artium` only runs the supplied checkout's own check, so a hand-off to the Artium adapter owner is needed for a deterministic proof. S3.3 files it with the two named checks, and hosting integrations writes through Artium waits until they pass.
- `/maintenance create` can register this plan for drift checks.
