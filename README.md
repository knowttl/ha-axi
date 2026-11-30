# ha-axi

Home Assistant OS core admin AXI CLI for agents (strict TypeScript, standalone and via artium-axi).

`ha-axi` gives an AI agent UI-free command-line management of a Home Assistant OS instance: core and diagnostics, states, actions, events, automations, scripts, scenes, registries, helpers, dashboards, and raw REST and WebSocket fallbacks.
It follows the AXI Credential Standard v2 (with one approved standalone deviation for local LAN HTTP) and sends no telemetry.

## Status

Unit `S1a` is in place: the repository scaffold, the `pnpm run check` gate with rule-proofs for `TYPE-001` to `TYPE-009`, the feature registry generator, the packaged skill and `--help` contract, and the offline network guard.
Unit `S1b` adds the credentials core (`src/core/credentials/`): Credential Standard v2 paths, profiles and SecretRefs, the local LAN HTTP deviation, the private-file and Windows DACL module, core redaction, and the `auth status`, `profile list`, `profile set`, `profile remove` and `config path` commands.
Home Assistant commands arrive in later units; see the [implementation plan](docs/design/implementation-plan.md).

## Setup

Requires Node `>=24.11.0` and pnpm `10.34.6` (Corepack reads `packageManager` from `package.json`).
Development runs on Linux, including WSL 2.

```sh
pnpm install --frozen-lockfile
```

## Check

```sh
pnpm run check
```

This one command runs the no-comments, file-length, layout, boundary and registry checks, `tsc`, ESLint, the package build, the offline Vitest suite and every rule-proof.
It must pass before a change is complete; [docs/testing.md](docs/testing.md) describes each step and the testing rules.

## Usage

```sh
pnpm run build
node dist/cli.js --help
```

## Documentation

- [Design](docs/design/design.md), including the 2026-11-30 amendments (public MIT repository, raw passthrough policy, WSL development).
- [Implementation plan](docs/design/implementation-plan.md).
- [Testing policy](docs/testing.md).
- [Packaged agent skill](skills/ha-axi/SKILL.md).

## Licence

[MIT](LICENSE).
