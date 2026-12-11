# v2.0 Integration Config Flows Disposable-Container Commissioning Record

This record is separate from the offline `pnpm run check` gate.
It records the Stage 4 live verification of `ha-axi` v2.0 integration config flows and entry lifecycle commands against a disposable Home Assistant container on loopback (`127.0.0.1`).
No external or owner Home Assistant instance was contacted.

## Run environment

| Item | Value |
|---|---|
| Date | 2026-12-11 |
| Container image | `ghcr.io/home-assistant/home-assistant:2026.11.3` |
| Host binding | `127.0.0.1` ephemeral port only (`-p 127.0.0.1:0:8123`, verified via `docker port`) |
| Discovery integrations | Disabled (`configuration.yaml` omits `default_config:` and loads only `config`, `local_todo`, `group`, `workday`, and `ha_axi_probe`) |
| Harness command | `node scripts/probe-config-flows.ts --run-disposable-probe` |
| Onboarding time | `4449 ms` (`4.45 s`, well within the `120 s` spike threshold) |
| Isolation | Temporary `HA_AXI_CONFIG`, `HA_AXI_WRITE_LOG`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `0600` throwaway token file; no host config or state touched |
| Write gate | Every mutating CLI command executed through preview and `--execute --confirm` (Decision D1) |
| Secret canary scan | Passed (zero occurrences of throwaway token, `--secret-env` value, `--secret-file` value, or external state value in stdout, stderr, `writes.log`, or summary) |
| Container teardown | Clean (`docker rm -f` removed the disposable container and temp directory; `docker ps -a` confirmed zero remaining containers) |

## Probe results

| Case | Result | Verified steps |
|---|---|---|
| `reads` | pass | `integrations list`, `integrations handlers` (default cap `<= 100`), `integrations handlers --search local_todo` |
| `local_todo` | pass | `flows start` -> `form`, `flows step` -> `create_entry` (`executed_verified`), `integrations get`, `integrations reload`, duplicate `flows start` + `flows step` -> `abort` (`already_configured`), `integrations remove` (`executed_verified`) |
| `group` | pass | `flows start` -> `menu`, `flows step --menu-option binary_sensor` -> `form`, `flows step` -> `create_entry`, `options start` -> `form`, `flows step --kind options` -> `create_entry`, `integrations remove` (`executed_verified`) |
| `workday` | pass | Multi-step `form` (`flows start` -> step 1 -> step 2 -> `create_entry`), `options start` + `flows step --kind options` -> `create_entry`, `integrations disable`, `integrations enable`, `integrations remove` (`executed_verified`) |
| `ha_axi_probe_full` | pass | `flows start` -> password-selector `form`, `flows step` with `--secret-env` and `--secret-file` -> `progress`, `flows resume` -> `external` (`0600` handoff file + loopback callback), `flows resume` -> `external_done`, `flows resume` -> `create_entry` + `nextFlow` + handoff file removed, `next_flow` resume + `abort`, `reconfigure` -> `abort` (`reconfigure_successful`), `subentries start` + `flows step` + `subentries list`, `subentries start --reconfigure` -> `abort` (`reconfigure_successful`), `subentries delete` (`executed_verified`), `integrations remove` (`executed_verified`) |
| `ha_axi_probe_discovery` | pass | `integrations flows list` (`ignorable: true` and `ignorable: false`), `flows ignore` without `unique_id` -> `NOT_EDITABLE` (exit `5`) + `flows abort`, `flows ignore` with `unique_id` -> `ignored: true`, `flows resume` + empty confirmation `flows step` -> `create_entry` + `integrations remove` |

## Origin-refusal verification (offline)

`test/probe-config-flows.test.ts` proves offline that `scripts/probe-config-flows.ts`:

- Refuses to start without the explicit `--run-disposable-probe` opt-in flag.
- Refuses caller-supplied target flags (`--origin`, `--url`, `--host`, `--profile`, `--config`).
- Refuses any target origin other than the exact `http://127.0.0.1:<ephemeral-port>` bound by the disposable container it started (`https://`, LAN IPs, hostnames, `localhost`, `0.0.0.0`, `[::1]`, or different loopback ports).
- Refuses non-loopback `docker port` bindings and removes the container and temp directory on error or `SIGTERM`.

## Sanitization check

This record intentionally omits all bearer tokens, synthetic secret values, hostnames, container IDs, entry IDs, flow IDs, and URL query strings.
