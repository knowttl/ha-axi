# ha-axi

Home Assistant OS core admin AXI CLI for agents (strict TypeScript, standalone and via artium-axi).

`ha-axi` gives an AI agent UI-free command-line access to Home Assistant OS core commands, diagnostics, states, actions, events, automations and raw REST and WebSocket fallbacks.
It follows the AXI Credential Standard v2 (with one approved standalone deviation for local LAN HTTP) and sends no telemetry.

## Status

Unit `S1a` is in place: the repository scaffold, the `pnpm run check` gate with rule-proofs for `TYPE-001` to `TYPE-009`, the feature registry generator, the packaged skill and `--help` contract, and the offline network guard.
Unit `S1b` adds local credential and profile management.
Unit `S1c` adds the REST transport, `doctor`, `status`, `config check` and the raw `api` fallback.
Unit `S1d` adds the WebSocket transport and the raw `ws` fallback.
Unit `S1e` adds the [dedicated write coordinator](docs/design/design.md#write-lifecycle-preview-confirmation-pre-dispatch-intent-and-crash-recovery) and local write journal inspection.
Unit `S1f` (`ha-axi` side) names the npm package `@knowttl/ha-axi` and ships the [hosted integration artifacts](docs/design/design.md#artium-hosted-contract-s1f).
Unit `S2` adds [diagnostics commands](skills/ha-axi/SKILL.md#commands) for logs, repairs, integrations, templates, history and logbook.
Unit `S3` adds the bare `ha-axi` home summary, `states list`, `states get` and `actions list`, and the dedicated `states set`, `actions call` and `events fire` writes.
Unit `S4a` adds the [automations commands](skills/ha-axi/SKILL.md#commands) for listing, configs and execution traces, and the dedicated `automations create`, `update` and `delete` writes.
Unit `S4b` adds the [scripts and scenes commands](skills/ha-axi/SKILL.md#commands) for listing, stored configs and the dedicated `create`, `update` and `delete` writes.
Unit `S5` adds the [registries commands](skills/ha-axi/SKILL.md#commands) for listing the entity, device, area, floor and label registries, and the dedicated label, area and floor writes and entity and device updates.
Unit `S6` adds the [helpers commands](skills/ha-axi/SKILL.md#commands) for listing helpers of all nine types and the dedicated `helpers create`, `update` and `delete` writes, with read-modify-write updates and `--clear-<field>`.
Unit `S7` adds the [dashboards commands](skills/ha-axi/SKILL.md#commands) for listing dashboards, reading `views` and `strategy` configs and resources, and the dedicated `dashboards create`, `update`, `save` and `delete` writes, with a `--replace-strategy` guard on save.
Unit `S8` (standalone half) is accepted by the owner and recorded in the [live commissioning record](docs/commissioning/s8-standalone-live.md); live commissioning runs route through the safety-enforcing harness in `scripts/live-commissioning.ts`, and the Artium half is still open.
v2.0 adds the [integrations commands](skills/ha-axi/SKILL.md#commands) for integration config, options and subentry flows and entry lifecycle writes, built from the [v2 implementation plan](docs/plan-v2.md) and recorded in the [disposable-container commissioning record](docs/commissioning/v2-config-flows-disposable.md).
Integrations writes must not be offered through Artium until its adapter tests prove the [secret flag restrictions](skills/ha-axi/SKILL.md#commands).
The package is published to npm as `@knowttl/ha-axi`; see [Release](#release).
More Home Assistant commands arrive in later units; see the [implementation plan](docs/design/implementation-plan.md).

## Setup

Requires Node `>=24.11.0` and pnpm `10.34.6` (Corepack reads `packageManager` from `package.json`).
Development runs on Linux, including WSL 2.
The test suite also needs `openssl` on `PATH` to create the fake Home Assistant server's test CA.
Live commissioning runs that include YAML-backed probes (`AC-013`, `AC-029`, `AC-030`) require `python3` with `PyYAML==6.0.3` (matching Home Assistant Core 2026.11, pinned in [`scripts/commissioning/requirements.txt`](scripts/commissioning/requirements.txt); point `HA_AXI_COMMISSIONING_PYTHON` at a virtual environment's `python3` if the system interpreter carries a different version).

```sh
pnpm install --frozen-lockfile --config.confirm-modules-purge=false
```

## Check

```sh
pnpm run check
```

This one command runs the no-comments, file-length, layout, boundary and registry checks, `tsc`, ESLint, the package build and the offline Vitest suite.
After those checks pass, it runs the rule-proofs when the current [rule inputs](docs/testing.md#rule-proofs) have no cached success.
Last, it runs the [opt-in Artium check](docs/testing.md#opt-in-artium-check).
The aggregate check must pass before a change is complete.
See the [testing policy](docs/testing.md) for each step and the testing rules.

## Usage

```sh
pnpm run build
node dist/cli.js --help
```

Set `HA_AXI_TOKEN` in your environment to a Home Assistant long-lived access token, then save a profile that references it and check credential resolution locally.
Replace `https://ha.example.com:8123` with your Home Assistant origin.

```sh
node dist/cli.js profile set home --origin https://ha.example.com:8123 --token-env HA_AXI_TOKEN
node dist/cli.js auth status --profile home
node dist/cli.js doctor --profile home
node dist/cli.js api GET /api/calendars --profile home
node dist/cli.js ws get_config --profile home
node dist/cli.js logs list --level warning --profile home
node dist/cli.js history get sun.sun --since 1h --profile home
node dist/cli.js --profile home
node dist/cli.js states list --domain light --profile home
node dist/cli.js actions list --domain light --profile home
```

To try a dedicated write, first preview the action.

```sh
echo '{"target":{"entity_id":"light.porch"}}' | node dist/cli.js actions call light.toggle --stdin --profile home
```

A profile without a `writes` setting allows every dedicated write.
To limit the example profile to the `actions.call` grant, save it again with that grant, then apply the preview by replacing `'<digest>'` with its `confirm` value.

```sh
node dist/cli.js profile set home --origin https://ha.example.com:8123 --token-env HA_AXI_TOKEN --allow-writes --allow-op actions.call
echo '{"target":{"entity_id":"light.porch"}}' | node dist/cli.js actions call light.toggle --stdin --execute --confirm '<digest>' --profile home
```

See the [command reference](skills/ha-axi/SKILL.md#commands) for payloads and readback outcomes, including automation config writes.
The [packaged agent skill](skills/ha-axi/SKILL.md#credentials) explains profile selection, credential paths and the standalone LAN HTTP option.
The [raw fallback contract](docs/design/design.md#raw-api-fallbacks-passthrough-policy-single-classifier) explains which `api` and `ws` calls can write and how to enable read-only mode.
In `artium-inventory.json`, every command is `read`, `write` or `local-write`.
`api` and `ws` are `write`, and their `callEffects` lists the calls that are reads: a bodyless `GET` whose path matches `pathPattern` after `/api/` is prefixed and repeated slashes are collapsed, a `POST` to one of `paths`, or a WebSocket command in `types`.
Every other call is a write.

Use `node dist/cli.js writes pending` to find writes that need reconciliation, then run `node dist/cli.js writes status <entryId>` for the entry and its guidance.
See the [write journal inspection contract](docs/design/design.md#write-journal-inspection).

## Release

Releases are automated by [Release Please](https://github.com/googleapis/release-please) in [`.github/workflows/release-please.yml`](.github/workflows/release-please.yml).
npm trusted publishing is configured for that workflow filename.
The workflow runs on each push to `main` and opens or updates a release pull request when it finds releasable Conventional Commits since the last release.
Merging that pull request tags the release.
The publish job installs dependencies from the frozen lockfile and publishes the public package with provenance through npm trusted publishing, which requires no npm token secret.
A release is published only after the required checks pass on the exact commit being released.
The workflow's `verify` job runs the [check gate](docs/testing.md#the-gate) on the tagged commit with read-only repository access, and the publish job runs only after it passes.
Run `pnpm run check` before merging a change as well.
If `verify` fails, nothing is published.
Fix the cause on `main` and merge the next release pull request, or use **Re-run failed jobs** if the failure did not come from the tagged code.
Packing builds the package through `prepack`.
If the publish job fails, use GitHub Actions' **Re-run failed jobs** to retry it with the release tag from the successful job.
Versions stay on the `alpha` pre-release line (`0.1.0-alpha.1` follows `0.1.0-alpha.0`) and publish under the `next` dist-tag; a stable version publishes under `latest`.
Do not edit `CHANGELOG.md` or the version in `package.json` by hand.

## Documentation

- [Design](docs/design/design.md), including the 2026-11-30 amendments (public MIT repository, raw passthrough policy, WSL development).
- [Implementation plan](docs/design/implementation-plan.md).
- [v2 integration config flows design](docs/design/v2-config-flows.md) and [implementation plan](docs/plan-v2.md).
- [Testing policy](docs/testing.md).
- [Packaged agent skill](skills/ha-axi/SKILL.md).

## Licence

[MIT](LICENSE).
