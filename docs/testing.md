# Testing

This is the testing policy for `ha-axi`.
`AGENTS.md` points here; the rules below apply to every test written or reviewed in this repository.

## The gate

`pnpm run check` is the one paved command.
A change is complete only when `pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm run check` passes on the final inputs; filtered or partial runs never count as a pass.
The gate runs all nine checks on the live tree even if one fails.
It calls rule-proofs only when all nine pass, then the [opt-in Artium check](#opt-in-artium-check) only when rule-proofs pass.
The gate prints `check passed` or `check failed` after the applicable steps finish.
The maintainer's merge gate runs this command and an independent review.

| Step | Command | Case |
|---|---|---|
| No comments | `pnpm run check:comments` | `TYPE-006` (`NO_COMMENTS_VIOLATION`) |
| File length | `pnpm run check:file-length` | `TYPE-007` (`FILE_TOO_LONG`, more than 1,000 code lines) |
| Feature layout | `pnpm run check:layout` | `TYPE-008` (`LAYOUT_VIOLATION`) |
| Dependency boundaries | `pnpm run check:boundaries` | `TYPE-009` (`BOUNDARY_VIOLATION`) |
| Generated registry, inventory and credential schema | `pnpm run registry:check` | `TYPE-005` (`REGISTRY_DRIFT`, `MISSING_GRANT_ID`) |
| Strict TypeScript | `pnpm run typecheck` | `TYPE-001`, `TYPE-002` |
| ESLint | `pnpm run lint` | `TYPE-003` (static), `TYPE-004` |
| Package build | `pnpm run build` | packaged `dist/cli.js` compiles |
| Offline tests | `pnpm run test` | every Vitest suite (see [suite safeguards](#suite-safeguards)) |
| Rule-proofs | `pnpm run rule-proofs` | every `TYPE` rule (see [cache behavior](#rule-proofs)) |
| Opt-in Artium check | `pnpm run check:artium` | Artium's own `pnpm check` (see [prerequisites](#opt-in-artium-check)) |

After a feature's `feature.ts` or `src/core/registry/` changes, run `pnpm run registry:generate` and commit the regenerated `src/generated/registry.ts`, `artium-inventory.json` and `axi-credential.schema.json`; never edit those three files by hand.

## Suite safeguards

The gate enforces these rules itself, through its exit status, with or without Archon.
There is no test inventory, historical count or minimum count beyond one executed test per suite, so removing tests on purpose needs no approval here and is judged in review.

- The static checks and the build are not test suites; each one must exit zero.
- A missing or empty `package.json` script, a command that cannot start, or a check killed by a signal fails the gate.
- Every collected `test/**/*.test.ts` file is a required suite.
  `scripts/test-suite.ts` runs them all and reports the suite, executed and skipped counts.
  It fails with `EMPTY_RUN` when no file ran and with `EMPTY_SUITE` when a file executed no test, even beside passing files and even if the Vitest config sets `passWithNoTests`.
- Any skipped or todo test fails with `UNEXPECTED_SKIP` unless `EXPECTED_SKIPS` in `scripts/test-suite.ts` names it.
  The only entry is the Windows-only DACL test.
  An expected skip does not count as an executed test.
- The rule-proofs are a required suite whose types reject an empty proof list or a proof without a seeded violation.
  They also fail when the `build` or `test` step, or the check a rule relies on, is no longer a gate step.

`test/false-green.test.ts` proves these rejections through `pnpm run check` in a disposable project.
`pnpm run test` refuses arguments with `FILTERED_RUN`; for a focused run, use `pnpm exec vitest run <filter>`, which never counts as a pass.

## CLI tests

A test that runs several commands uses `warmCli()` from `test/support/warm-cli.ts`, which sends them to one worker process per test file instead of starting the CLI each time.
`test/warm-cli.test.ts` proves that environment, home, stdin and redactions do not carry over between commands.
Use `runCli` from `test/support/run.ts`, which starts a fresh process, when the process is what the test proves: virtual clocks, concurrent commands and startup settings.
The worker refuses a command whose `NODE_OPTIONS` or `NODE_EXTRA_CA_CERTS` differs from the ones it started with.

## Observed validation

Archon observed validation in `full` mode requires all 11 `ha-axi` check IDs in [checks.inventory.json](../checks.inventory.json).
The inventory must match the runner's list in order.

1. `check:comments`
2. `check:file-length`
3. `check:layout`
4. `check:boundaries`
5. `registry:check`
6. `typecheck`
7. `lint`
8. `build`
9. `test`
10. `rule-proofs`
11. `check:artium`

Removing a baseline check ID from `checks.inventory.json` requires independent review and trusted authorization.
Update the inventory with any change to the parallel steps or the two follow-up checks.
With a non-empty `ARCHON_VALIDATION_EVIDENCE_PATH`, the gate verifies the inventory and atomically publishes a sibling `checks-report.json` first, then Archon v1 evidence at the requested path.
Use a separate directory per run.
The native report records each executed step's exit status, including a successful opt-in Artium skip.
Evidence lists selected and executed IDs, reasons for unrun steps, the overall result, Git HEAD, `ARCHON_VALIDATION_BASE_SHA` (default HEAD) and `ARCHON_VALIDATION_MODE` (default `full`).
Missing or blank base and mode values use their defaults.
A malformed non-empty base SHA stops publication.
Child checks inherit none of these validation settings.
An unset or empty path produces neither file.

## Selective tests

`pnpm run test:selective` is an alias for `pnpm run check`.
The full gate finishes in well under five minutes, so there is no selection code, path map or docs-only classification to keep complete.

## Opt-in Artium check

`pnpm run check:artium` runs `pnpm check` in a local artium-axi checkout when `ARTIUM_AXI_REPO` points to a directory containing both `package.json` and `tools/inventories/ha-axi.json` as regular files.
When `ARTIUM_AXI_REPO` is unset or empty, the step prints `skip artium: ARTIUM_AXI_REPO is not set` and passes.
When it is set but a prerequisite is missing, the step reports `ARTIUM_PREREQUISITE_MISSING` and fails the gate.
With the onboarding branch checked out and `ARTIUM_AXI_REPO` pointing to it, the step runs Artium's `pnpm check` even before the onboarding PR merges.
When Artium's check succeeds, the step prints `pass artium: pnpm check in ARTIUM_AXI_REPO`.
When the prerequisites are present and Artium's check fails, it reports `ARTIUM_CHECK_FAILED` and fails the gate.
The [`S1f` hand-off](design/implementation-plan.md#amendments-2026-11-30) records why the check is opt-in and what still depends on it.

## Rule-proofs

Each rule has a clean fixture and at least one seeded violation under `test/rule-proofs/<case>/`, except for the generated `TYPE-007` fixtures described below.
Each run takes one snapshot of the paths listed in `RULE_INPUTS` in `scripts/rule-proofs.ts`.
The runner loads its proof cases and gate definitions from the snapshot and overlays each fixture onto its own disposable copy with access to the installed dependencies.
Each copy starts with a registry, inventory and credential schema generated once per cold run from the snapshot and a synthetic `baseline` feature.
`TYPE-005` seeds drift in each generated file, and the unregistered-feature cases run against a populated registry.
The `TYPE-007` fixtures are generated by `scripts/rule-proof-cases.ts` because they are 1,000 and 1,001 lines long.
The runner verifies that each rule's command is a gate step in `scripts/gate.ts`, that the clean fixture passes that command, and that each seeded violation fails it with the expected diagnostic.
For each seeded violation, the runner feeds the failing command result and passing results for the other steps to the shared gate reporter in gate order and verifies that it returns a failing status and includes the diagnostic.
A green run is recorded under `node_modules/.cache/ha-axi-rule-proofs/` with an empty marker keyed by a SHA-256 of the Node version, the installed dependency lockfile (`node_modules/.pnpm/lock.yaml`) and the same snapshot used by the runner and its fixtures.
Before accepting a cache hit or writing a new record, the runner verifies that the installed dependency lockfile still matches the bytes used to compute the key.
When the runner accepts a cache hit, it reports the cached success without starting the proof process.
With no marker for the input hash, including on a fresh installation, the runner executes every proof and records the result only if all proofs pass and the lockfile check succeeds.
Live features and the three live generated artifacts are outside the snapshot, so changes limited to those files can reuse an existing marker.
If a proof starts to depend on another path, add that path to `RULE_INPUTS` in `scripts/rule-proofs.ts`.
`test/rule-proofs/` is excluded from the clean repository scans, ESLint and the TypeScript project.
When you add a deterministic check, add its clean and violating fixtures and a row in `scripts/rule-proof-cases.ts` in the same change.

`TYPE-003` is proved statically in `S1a`: external JSON assigned to anything but `unknown` fails ESLint with `@typescript-eslint/no-unsafe-assignment`.
The runtime half of `TYPE-003` (malformed payloads return `INVALID_RESPONSE`) is proved through the CLI from `S1c` on.

## Offline by default

The test suite never reaches the network beyond loopback.
`test/support/network-guard.ts` runs as the Vitest setup file and adds itself to `NODE_OPTIONS` as an `--import` preload, so every `ha-axi` or Artium child process launched by a test inherits it.
Any non-loopback TCP or TLS connection is destroyed with `NETWORK_BLOCKED <host>:<port>` on stderr, and `test/network-guard.test.ts` proves both the refusal in a launched subprocess and that loopback still works.
Never contact a live Home Assistant instance from tests.
Units that need an upstream use the controlled fake HTTPS Home Assistant server on loopback with a test CA through `NODE_EXTRA_CA_CERTS`.
`test/support/fake-ha.ts` records HTTP requests, WebSocket upgrade requests and WebSocket client messages, and generates a throwaway CA and server certificate with `openssl` for each HTTPS server.
It simulates Cloudflare Error 1010 on either transport when the `User-Agent` lacks the `ha-axi/` prefix or when a test forces the block.
The REST handler answers `401` for a wrong bearer token and serves the routes supplied by the test for a valid token.
When there is no exact method-and-path match, the handler uses the first matching route key ending in `*` as a prefix match.
Use a prefix route for paths that embed a timestamp.
Unless a test supplies its own reply, the WebSocket handler answers `backup/generate` and `backup/info` with one completed backup, so every write run can record the fresh backup ID the commissioning harness requires.
`test/support/fake-artium.ts` is a fake Artium dispatch endpoint on loopback HTTPS for the published `artium-axi` client.
It exchanges synthetic delegated tokens for sessions, lists one `ha-axi` tool, refuses writes for a read-only token, a read grant or a read-only instance, and runs every admitted `ha-axi` call through `src/cli.ts` against the fake Home Assistant with the Home Assistant token held on the fake server side.
The WebSocket handler validates the `auth` frame and sends test-supplied replies that can use the incoming command ID.
Tests can load sanitized or synthetic payloads from `test/fixtures/`, which holds fixtures copied unchanged from the evidence pack (the SHA-256 of each file matches the pack manifest).
Live behaviour is observed only through opt-in `S8` commissioning, recorded separately from this gate.

## Writing tests

- Test through the public interface: the `ha-axi` CLI (spawned as `node src/cli.ts`), the generated inventory, or the local Artium CLI.
- Assert the exact result a caller sees, taken from the design contract or a sanitized fixture, never from what the code returns today.
- Mock only the Home Assistant REST and WebSocket boundary, with recorded or schema-valid payloads from the evidence pack.
- Give every test a timeout; the suite default is 15 seconds.
- Never rely on real elapsed time for a window the CLI owns, such as confirmation expiry or the action readback window.
  Run the CLI under `virtualClock` from `test/support/virtual-clock.ts`, which freezes `Date.now` and `performance.now` in the spawned process until the test calls `advance` with the promise of the spawned process, which rejects the wait if that process exits or the test finishes before acknowledging the jump.
  Never advance the clock to end a window before the test has a signal that the CLI consumed the reply it must see; prefer a frozen clock that never advances.
- Never use a fixed sleep, timer or poll to order the fake server against the CLI.
  Wait on `FakeHa.requested`, hold a reply with `until` and a `gate`, or switch a route's reply after it is first served with `next`.
- Keep the fewest tests that protect distinct observable failures; do not duplicate a scenario across levels, test paths with no production caller, enumerate unneeded combinations (exhaustive write-gate and permission matrices are the exception), or re-run tests that already run in the suite.

Provenance: the block below is copied byte for byte from `knowttl/bstack`, `skills/verification/references/testing.md`, revision `4054b1028c8d7550f85163cb9b65d75bca23de02`.

<!-- BEGIN canonical test-quality rules -->
**Test quality.** Write and review every test against these rules.
Tests are never required first; a change is verified end to end against the behaviour the user expects.

1. Trust upstream invariants: do not test states that types, schemas or database constraints already rule out.
   Test invalid input only at the boundary that validates it.
2. Assert outcomes from an agreed source (spec, domain rule, ground-truth fixture), never values copied from what the code returns today.
3. Mock only true external boundaries (third-party services outside this repo's control), with schema-valid or recorded payloads.
   Never mock in-process code or the application's own database; use a real local or ephemeral database for persistence tests.
   Delete tests that only check how a mock was set up or called, unless that call is the requirement.
4. Test through the public interface: no private helpers, internal state or internal call counts.
5. Every assertion must be able to fail when the behaviour breaks: no existence-, type- or constant-only assertions.

Exempt: validation-boundary tests, contract tests against an agreed schema or recording, security, authorization and legal/compliance tests, and regression tests that cite the bug they reproduce.
<!-- END canonical test-quality rules -->
