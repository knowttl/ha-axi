<!-- snapshot as_of=2026-11-30 truth=none -->

# Design: ha-axi

Status: approved on 2026-11-30 (revised after Council Round 2), amended on 2026-11-30 for the owner decisions recorded in [Amendments](#amendments-2026-11-30).
Source: copied from the approved pack at `knowttl/brytton@14ca0f54`, `projects/ha-axi/api-evidence/design.md` (private repository); this copy in `knowttl/ha-axi` is now the authoritative design.
Authoritative foundation: [foundation.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/foundation.md).
Authoritative credentials: [credentials.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/credentials.md).
Evidence index: [manifest.json](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/manifest.json).
Single owner for: command surface, write grant vocabulary, preview/execute/intent-journal semantics, error/exit codes, raw fallback policy, and Artium hosted contract.

## 1. Expected user outcome and recorded decisions

**User outcome:** Give an AI agent full, safe, UI-free command-line management of a Home Assistant OS (HAOS) instance, both standalone and through `artium-axi`, with strong TypeScript typing, read + write coverage in v1, preview-before-write safety, durable intent journaling, readback verification, and raw REST/WebSocket fallbacks for any uncovered endpoint.

### Recorded decisions (approved 2026-11-30)

1. **Stack & layout:** Strict TypeScript (ESM) on Node `>=24.11.0`, feature-folder architecture, zero telemetry ([foundation.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/foundation.md)).
2. **Hosted Artium TLS:** Hosted Artium is **HTTPS-only in v1**; `allowInsecureHttp: true` is a standalone-only deviation restricted to local/private targets ([credentials.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/credentials.md)).
3. **Preview vs execute under read-only:** `HA_AXI_READ_ONLY=true` blocks **execution only**, allowing previews (which perform read-only before-state lookups and send zero mutating requests) to produce time-bounded confirmation digests under Artium.
4. **Pre-dispatch intent journaling:** Every dedicated write command persists and fsyncs a redacted `intent` entry in `writes.log` **before** dispatching the mutation, then appends an `outcome` entry afterwards.

## Amendments (2026-11-30)

Brytton decided the following on 2026-11-30, after the council-approved design.
Where this section and older text in the approved pack disagree, this section and the amended text below win.

1. **Public repository, MIT:** The product repository is `knowttl/ha-axi`, public, under the MIT licence.
   Only sanitized, synthetic or already-published material may be committed; raw private captures stay in the private pack.
2. **Raw fallbacks follow the axi passthrough policy:** `ha-axi api` and `ha-axi ws` send writes through exactly like reads.
   There is no write grant, no preview and no `--confirm` digest on the raw fallbacks, but every raw write is recorded in `writes.log` with an intent entry before dispatch and an outcome entry after.
   The only refusal of a raw write is an operator-set `HA_AXI_READ_ONLY` with the explicit value `true` (or `1`), which fails with `WRITE_DISABLED` (exit `4`) before any request is sent.
   The dedicated commands keep the approved preview, `--execute --confirm <digest>` and pre-dispatch intent-journal design unchanged.
   The v2-deferred families (Supervisor add-ons and OS management, backups, HACS, user and auth management, and YAML file edits) have no dedicated commands.
   The raw fallbacks send their checked routes and commands and refuse the rest, as described in [the checked lists](#checked-lists-for-the-supervisor-backup-and-hacs-families).
   The former raw grants `api.raw.write` and `ws.raw.write` are removed from the grant vocabulary.
   Raw dangerous-service blocks that are outside deferred families (`homeassistant.restart`, `homeassistant.stop`, `execute_script`) no longer apply to the raw fallbacks.
   See the [`actions.call` grant](#authoritative-write-grant-vocabulary-single-owner) for the dedicated command's separate policy.
3. **Development runs on WSL:** Day-to-day development and the `pnpm run check` gate run on Linux under WSL 2.
   Native Windows behaviour (for example the `CRED-005` DACL check) is verified by running the Windows build of Node against the same checkout when that unit needs it, and is reported as unverified when Windows Node is unavailable.

Consequences for the typed contracts:

- `TYPE-002` operation effect is `read`, `write` or `local-write`.
  The raw `api` and `ws` commands are `write`, carry no grant ID and declare `callEffects` (implemented in `src/core/registry/types.ts`).
- `TYPE-005` requires a grant ID for every dedicated `write` command.
  The raw `api` and `ws` commands declare `callEffects` instead and are listed in the generated inventory without one.
- `AC-024` (amended) exercises pre-credential validation, deferred-route refusal, redirects, read-only enforcement and single-dispatch behavior as specified under [Raw API fallbacks](#raw-api-fallbacks-passthrough-policy-single-classifier).
- `AC-025` (amended) exercises WebSocket authentication, reply correlation, vendor errors, pre-credential validation, deferred-family refusal, read-only enforcement and single dispatch as specified under [Raw API fallbacks](#raw-api-fallbacks-passthrough-policy-single-classifier).
- The private pack's `manifest.json` still carries the pre-amendment `AC-024` and `AC-025` text and the `api.raw.write`/`ws.raw.write` wording; it is reconciled in the pack, not in this repository.
- `AC-024` and `AC-025` (raw-write logging amendment) also cover the `writes.log` entries for raw writes described under [Raw API fallbacks](#raw-api-fallbacks-passthrough-policy-single-classifier): the intent before dispatch, the outcome after, `writes status` lookup, the orphaned intent after a crash, `--request-id` replay, concurrent appends and the absence of entries for raw reads and read-only refusals.

## 2. Scope: v1 capabilities and v2 exclusions

Every selected v1 capability ships its reads and documented writes together in the same build stage.

### In scope for v1 (`OP-001` through `OP-026`)

| Family | Reads | Writes | Operations |
|---|---|---|---|
| **Core & Diagnostics** | Instance status/config (`GET /api/config`), `doctor`, `writes status <entryId>`, config validation (`POST /api/config/core/check_config`), structured logs (`WS system_log/list`), repairs & integrations (`WS repairs/list_issues`, `config_entries/get`), template render (`POST /api/template`), history & logbook (`GET /api/history/period/...`, `GET /api/logbook/...`) | None in this family (config validation and template render are read-only POSTs) | `OP-001` to `OP-006` |
| **States, Actions & Events** | List/get entity states (`GET /api/states`), bare `ha-axi` home summary, discover domain actions (`WS get_services`) | Execute actions (`WS call_service` with optional `return_response`), set synthetic state (`POST /api/states/{id}`), fire custom event (`POST /api/events/{type}`) | `OP-007` to `OP-010`, `OP-026` |
| **Automations, Scripts & Scenes** | List via `GET /api/states` (`attributes.id` for UI automations/scenes; object_id for scripts), get storage configs (`/api/config/{component}/config/{id}`), execution traces (`WS trace/list`, `trace/get`) | Create, update, and delete storage automations, scripts, and scenes (`POST` / `DELETE /api/config/{component}/config/{id}`) | `OP-011` to `OP-014`, `OP-024`, `OP-025` |
| **Registries** | List entity, device, area, floor, and label registries (`WS config/*_registry/list`) | CRUD labels, areas, and floors; update entity and device metadata (`WS config/*_registry/{create,update,delete}`) | `OP-015` to `OP-017` |
| **Helpers** | List all 9 helper types (`input_boolean`, `input_number`, `input_text`, `input_select`, `input_datetime`, `input_button`, `counter`, `timer`, `schedule`) | Create, read-modify-write update, and delete across all 9 helper types (live CRUD verified for all 9 types in `S8` standalone commissioning) | `OP-018` to `OP-019` |
| **Dashboards (Lovelace)** | List dashboards, inspect config (`views` and `strategy` shapes, plus `url_path: null` for default overview), list resources | Create, update metadata (`lovelace/dashboards/update`), and delete storage dashboards; save dashboard config with strategy-overwrite guard | `OP-020` to `OP-021` |
| **Raw Fallbacks** | `ha-axi api` (REST under `/api/`) and `ha-axi ws` (WebSocket commands) | Same commands under the axi passthrough policy: writes go through like reads with no grant, preview or confirmation, are recorded in `writes.log`, and are refused with `WRITE_DISABLED` before any request when `HA_AXI_READ_ONLY=true` or when the journal lock cannot be acquired within its fixed 10-second deadline | `OP-022` to `OP-023` |

### Dedicated commands deferred to v2

Supervisor add-ons and OS management, backups and HACS have no dedicated commands yet.
The raw fallbacks send their checked routes and commands to Home Assistant, whose own permissions decide, and refuse the rest until a decision on credential routes.
Direct `/config/*.yaml` file edits are not exposed by the HA Core REST or WebSocket APIs.

### Credential routes on the raw fallbacks

Home Assistant's permissions decide which routes work.
ha-axi refuses a route only if it mints, exchanges or reveals a credential of the tool's own account, or returns a vendor secret while `showSecrets` is off.
Setting, changing or deleting a credential without getting a secret back is an ordinary write.

Always refused:

- **Backup archives:** REST `/api/backup/download/*` and `/api/hassio/backups/*/download`, because a backup holds `secrets.yaml`, Home Assistant's own auth store and every integration credential.
- **The account's own tokens and sessions:** WS `auth/*`, which lists, mints, signs and deletes the account's tokens ([auth/__init__.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/auth/__init__.py)).
- **Ingress:** REST `/api/hassio_ingress/*`, because the path carries an ingress session token.

Outside hosted runs:

- **User management:** WS `config/auth/list` is a read, and `config/auth/create`, `update` and `delete` are writes ([config/auth.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/config/auth.py)).
  They return user records without secrets.
- **Passwords of the Home Assistant auth provider:** WS `config/auth_provider/homeassistant/create`, `delete`, `change_password`, `admin_change_password` and `admin_change_username` are writes that return nothing ([config/auth_provider_homeassistant.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/config/auth_provider_homeassistant.py)).
  Send the password in `--payload-file` or `--stdin`.
  A payload value under a key containing `passw`, `secret` or `token` stays hidden in output and is never journaled, also with `showSecrets` on.
- **Backup configuration:** WS `backup/config/info` returns the stored encryption password and is a read only with `showSecrets: true`.
  `backup/config/update` sets it, returns nothing and is an ordinary write.
- **Supervisor:** WS `supervisor/api` forwards any method to any Supervisor endpoint, so it needs `showSecrets: true` and is always a write.
  The endpoint must start with `/` and use letters, digits, `.`, `_`, `~`, `-` and single slashes, with no trailing slash or dot segment.
  `/ingress/*`, `/auth`, `/backups/<slug>/download` and the `/core/api*`, `/core/websocket`, `/homeassistant/api*` and `/homeassistant/websocket` proxies stay refused, matched case-insensitively.
  They create or check ingress sessions, check a login, download a backup archive or call Home Assistant with the Supervisor's own token ([supervisor api](https://github.com/home-assistant/supervisor/blob/main/supervisor/api/__init__.py)).
  Other unknown commands in these families stay refused.

Hosted runs (`HA_AXI_HOSTED=1`) refuse every one of these as earlier releases did.
The single exception is `backup/config/info`, which is refused only for its vendor secret, so a hosted profile with an explicit `showSecrets: true` may read it.
The check is `opened` in `src/features/raw/classify.ts`.

### Checked lists for the Supervisor, backup and HACS families

These families can carry credentials, so the raw fallbacks send only routes and commands that were checked against the vendor source.
None of the checked routes and commands returns a stored credential, such as a token, a password field or a backup archive.
The log routes are different in kind: Home Assistant restricts them to administrators and they stay allowed, because the vendor's permissions decide.
Logs are free text, and the redactor masks only the forms it knows, so a log may show a password that an integration or add-on printed.
Everything else in these families is refused with `INVALID_ARGUMENT`, and the error says it may create or return a credential and is waiting for a decision on credential routes.
Paths are matched after percent-decoding and collapsing repeated slashes.
A path in these families that is percent-encoded, as in `/api/hassio/core/%6cogs`, is refused, so every check sees one form. Home Assistant itself answers 400 for such a path.
Family prefixes are matched case-insensitively, and the checked routes are matched exactly, as Home Assistant does.
A WebSocket command in these families must already be in canonical form: a type with capitals, whitespace or a backslash is refused.

- **REST `/api/hassio/*`:** Home Assistant Core proxies only the `PATHS_ADMIN` and `PATHS_NO_AUTH` routes and answers 401 for any other path ([hassio/http.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/hassio/http.py)).
  The checked list is those routes without backup downloads.
  `GET` covers `backups/<slug>/info`, which holds backup metadata, `backups/<slug>`, which Core proxies but the Supervisor does not serve, the `audio`, `cli`, `core`, `dns`, `host`, `multicast`, `observer` and `supervisor` logs routes, `addons/<slug>/changelog`, `documentation` and `logs`, and add-on `logo` and `icon`.
  `POST` covers `backups/<slug>/restore/full`, `backups/<slug>/restore/partial` and `backups/new/upload`.
- **REST `/api/backup/*`:** Home Assistant Core registers only `/api/backup/download/<id>` and `/api/backup/upload` ([backup/http.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/backup/http.py)).
  Only `POST /api/backup/upload` is sent.
- **REST `/api/hacs*`:** HACS registers no REST view under `/api/`, so nothing is sent.
- **WS `supervisor/*` and `hassio/*`:** `supervisor/subscribe`, `supervisor/event`, `hassio/update/addon`, `hassio/update/core`, `hassio/update/config/info` and `hassio/update/config/update` ([hassio/websocket_api.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/hassio/websocket_api.py)).
  The `supervisor/ingress/*` commands create or check ingress sessions and are refused.
- **WS `backup/*`:** every command in [backup/websocket.py](https://github.com/home-assistant/core/blob/d55651478b197908e44a2dd453da9b1ff9c29068/homeassistant/components/backup/websocket.py) except `backup/config/info` and `backup/config/update`, which follow the [credential route rules](#credential-routes-on-the-raw-fallbacks).
- **WS `hacs/*`:** every command in [the HACS websocket package](https://github.com/hacs/integration/tree/79c9f2a436a03dc38e5ed91defa1b8421bacd396/custom_components/hacs/websocket) except `hacs/subscribe`, which subscribes to any dispatcher signal the caller names.

## 3. Live API findings and verification limits

Live discovery against HAOS 18.2 / Core 2026.11.3 (via Cloudflare HTTPS and direct LAN `http://<lan-host>:8123`) surfaced these behaviours:

1. **Cloudflare Error 1010 on default HTTP user agents (`P-022`):** Default `Python-urllib` returned HTTP 403 (`browser_signature_banned`).
   Explicit `User-Agent: ha-axi-probe/0.1` returned HTTP 200.
   See [Raw API fallbacks](#raw-api-fallbacks-passthrough-policy-single-classifier) for the client policy.
2. **`GET /api/error_log` returned HTTP 404 (`P-003`):** Observed on HAOS 2026.11.3 over both Cloudflare and LAN (likely specific to Supervisor/HAOS installs). `ha-axi logs list` uses WS `system_log/list`, which returned structured entries.
3. **WebSocket subscription commands interleave `event` frames:** Observed during `system_health/info` probing and documented in HA WebSocket API docs (captured as synthetic `fixtures/synthetic-ws-interleaved-event.json`).
   See [Raw API fallbacks](#raw-api-fallbacks-passthrough-policy-single-classifier) for reply correlation.
4. **Helper `update` drops omitted optional fields (`P-019`):** `input_boolean/update` with only `name` wiped `icon`. `ha-axi helpers update` performs read-modify-write and requires `--clear-<field>` to drop fields. Only `input_boolean` was non-empty and CRUD-probed live during discovery; the other 8 helper types (`P-019B`) were closed in `S8` standalone commissioning, where read-modify-write kept the omitted fields and `--clear-icon` removed the icon for all nine types.
5. **Lovelace `strategy` vs `views`, `url_path: null`, and ID normalization (`P-020`, `P-021`):** Default (`url_path: null`) and custom dashboards returned `{"strategy": ...}`. `dashboards save` refuses to overwrite a strategy dashboard without `--replace-strategy` (`STRATEGY_OVERWRITE_REFUSED`). `lovelace/dashboards/create` normalizes hyphens to underscores (`ha-axi-probe` -> `ha_axi_probe`), and `delete`/`update` take `dashboard_id` while `config`/`config/save` take `url_path`.
6. **Non-JSON, YAML-only, and shape differences (`P-005`, `P-008`, `P-011`, `P-012`, `P-013`):** `POST /api/template` returns `200 text/plain`. REST `/api/services` returns a list while WS `get_services` returns a domain-keyed object. HA has no collection GET endpoint for automations/scripts/scenes. Scene listing uses `attributes.id` and script listing uses `object_id` in `GET /api/states`. See the [automation command reference](../../skills/ha-axi/SKILL.md#commands) for config keys, ID discovery, and handling of the missing-config response observed in `P-012`.
7. **Live probes in `S8` (standalone):** `P-010`, `P-026`, `P-024`, `P-014`, `P-025`, `P-017`, `P-017E`, `P-019B`, `P-021B`, `P-022W` and `P-023W` ran live against a real instance and passed, and `P-017D` ran with every field restored except Home Assistant's own `modified_at` timestamp. On 2026-12-01 the owner accepted the standalone `S8` result (accepting the now-empty persistent notification list and excluding Home Assistant-managed `modified_at` fields from exact-restore comparisons), as recorded in [the live commissioning record](../commissioning/s8-standalone-live.md). Live commissioning runs route through `scripts/live-commissioning.ts` (`scripts/commissioning/harness.ts`), which enforces authenticated-only requests, pre-write snapshots and post-case verification (excluding `modified_at`) with an immediate stop on unexpected changes, and a configured disposable device for device-registry update probes such as `P-017D`. The Artium half of `S8` is still open.

## 4. Command contract and write-safety semantics

### Global conventions

- **Content first:** Bare `ha-axi` prints the [compact home summary](../../skills/ha-axi/SKILL.md#commands).
- **Output:** TOON by default with 3 to 5 columns, pre-computed counts and explicit `0 results`.
  Unknown flags return `INVALID_ARGUMENT`.
  Truncation with `--full` and structured output with `--json` are planned.
- **Arguments:** `--` ends option parsing and treats subsequent arguments as positionals.
- **Auth & config commands:** Defined in [credentials.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/credentials.md) (`auth status`, `profile list`, `profile set`, `profile remove`, `config path`, `doctor`).
- **Write journal inspection:** See the [journal commands](#write-journal-inspection).

### Native command groups

- **Diagnostics:** See the [diagnostics command usage](../../skills/ha-axi/SKILL.md#commands).
  The S2 diagnostics commands apply the same free-text redaction as the [raw fallbacks](#raw-api-fallbacks-passthrough-policy-single-classifier) before encoding.
  Home Assistant controls logbook access for the selected token, and `ha-axi` applies no additional access policy.
- **States, actions & events:** See the [command reference](../../skills/ha-axi/SKILL.md#commands) for syntax, payloads and readback outcomes.
- **Automations:** See the [automation command reference](../../skills/ha-axi/SKILL.md#commands).
- **Scripts & scenes:** `scripts {list,get,create,update,delete}`, `scenes {list,get,create,update,delete}` (create/update accept `--payload-file <path> | --stdin`)
- **Registries:** `registries {entities,devices,areas,floors,labels} list`, plus `create`/`update`/`delete` on labels, areas, floors and `update` on entities/devices
- **Helpers:** `helpers list [--type <type>]`, `helpers {create,update,delete} <type> ...` (`--clear-<field>` on update)
- **Dashboards:** `dashboards {list,get,resources,create,update,save,delete}` (`--url-path <path>` or default `null`; `--replace-strategy` on save; `save` accepts `--payload-file <path> | --stdin`)

### Authoritative write grant vocabulary (single owner)

Every dedicated write command maps to exactly one grant ID checked by `TYPE-005`.
The raw `api` and `ws` commands have no grant ID and declare `callEffects` instead:

| Grant ID | Scope | Notes |
|---|---|---|
| `actions.call` | `ha-axi actions call` | Sends only `call_service` and applies the [dedicated command's hard-deny](../../skills/ha-axi/SKILL.md#commands) |
| `states.set` | `ha-axi states set` | Synthetic state write |
| `events.fire` | `ha-axi events fire` | Custom event fire |
| `automations.write` / `automations.delete` | `automations {create,update}` / `delete` | `create` fails with `ALREADY_EXISTS` if ID exists |
| `scripts.write` / `scripts.delete` | `scripts {create,update}` / `delete` | `create` fails with `ALREADY_EXISTS` if ID exists |
| `scenes.write` / `scenes.delete` | `scenes {create,update}` / `delete` | `create` fails with `ALREADY_EXISTS` if ID exists |
| `registries.write` / `registries.delete` | `registries {create,update}` / `delete` | Entity/device updates warn on disable/rename hazards |
| `helpers.create` / `helpers.update` / `helpers.delete` | `helpers {create,update,delete}` | Delete gated separately from create/update |
| `dashboards.write` / `dashboards.delete` | `dashboards {create,update,save}` / `delete` | `save` on strategy dashboard requires `--replace-strategy` |

### Write lifecycle: preview, confirmation, pre-dispatch intent, and crash recovery

This lifecycle applies to the dedicated write commands; the raw fallbacks follow the passthrough policy below and share only the journal, its lock and its redaction.


1. **Preview (allowed under `HA_AXI_READ_ONLY=true`):** Any mutating command without `--execute` validates arguments, performs only the read calls needed to capture before-state (showing diffs for updates), computes a self-describing confirmation token `<issuedAtEpoch>.<sha256>` where `<sha256>` is the canonical RFC 8785 JSON hash over `(grantId, origin, normalizedRequest, baseStateHash, issuedAtEpoch)` with a **5-minute TTL** (stateless writes like `events fire` use `baseStateHash: "none"`), prints the preview, token, and `expiresAt`, and exits `0` with **zero mutating requests sent**. (Write grants are the security control; the token is a confirmation and drift guardrail.)
   Preview does not require `writes.allowWrites` or an operation grant.
2. **Execute argument validation, authorization and replay:** `--confirm` and `--request-id` require `--execute`. A malformed confirmation or invalid request ID returns `INVALID_ARGUMENT` during argument validation.
   Request IDs must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` and pass redaction unchanged.
   After argument validation, execution checks `HA_AXI_READ_ONLY !== true` and the profile's `writes` setting.
   A profile without `writes` allows every grant, `writes.allowWrites: false` refuses every grant, `writes.operations` allows only the grants it lists (an empty list refuses all), and `allowWrites: true` without `operations` allows every grant.
   In a hosted run, marked by `HA_AXI_HOSTED=1`, a missing `writes` setting refuses every grant as before, and `allowWrites: true` without `operations` also refuses.
   Next, under the check-and-append journal lock, if `--request-id <id>` is present:
   - If the ID is already bound to a different grant, origin or normalized request, return `INVALID_ARGUMENT`.
   - If `requestId` matches a terminal outcome for the same write, replay it without re-dispatching even after confirmation expiry or state drift. Replay returns the recorded outcome for `executed_verified` and `executed_unverified`, and the recorded error code for `executed_mismatch` and `failed`.
   - If `requestId` matches an orphaned `intent` (no outcome) **or** a recorded `unknown_outcome`, **refuse duplicate dispatch**, exit with `UNKNOWN_OUTCOME` (exit `7`), and print the existing `entryId` plus `ha-axi writes status <entryId>` and the reconciliation hint.
3. **Confirmation validation (new dispatches only):** Require `--confirm <issuedAtEpoch>.<sha256>` (missing -> `CONFIRMATION_REQUIRED`).
   Check expiration both before and after the before-state re-read while holding the journal lock.
   An age over 300 seconds returns `CONFIRMATION_EXPIRED`. A future issue time or a recomputed hash mismatch returns `CONFIRMATION_MISMATCH`.
4. **Pre-dispatch durable intent:** Append and `fsync` a redacted `intent` JSONL record (`entryId`, optional `requestId`, `grantId`, `target`, `origin`, `requestHash`, `digest`, `timestamp`) to `writes.log` **before** sending any mutating request, then release the check-and-append lock.
   The lock is cleared when its holder PID is dead. A live or unidentified holder that blocks acquisition for 10 seconds causes `WRITE_DISABLED`.
   The journal uses the platform's private-file permission checks.
   A journal that cannot be appended privately causes `CONFIG_INSECURE` before dispatch.
5. **Dispatch & outcome recording:** Append a redacted `outcome` record after the dispatch attempt without reacquiring the check-and-append lock:
   - `executed_verified`: readback met the command's verification rule, such as a match to the expected state, an observed change after an action, or `404` absence after delete.
   - `executed_unverified`: write acknowledged (HTTP 2xx or WS `success: true`) when readback throws or cannot verify the result, such as for `events fire`, a non-entity `actions call`, or an async entity transition still in progress after a bounded wait. Prints a check hint.
   - `executed_mismatch`: write acknowledged but readback contradicted an expected result (exits `6` with `READBACK_MISMATCH`).
   - `unknown_outcome`: a transport error with the unknown-outcome hint or an unexpected dispatch error. Returns `UNKNOWN_OUTCOME` (exit `7`) with reconciliation guidance and never retries automatically. Process interruption or an outcome-append failure can leave only the intent, which has journal state `pending`. An outcome-append failure after dispatch also returns `UNKNOWN_OUTCOME`.
   - `failed`: a known dispatch error, such as a clean upstream rejection.
     A definite HTTP `401` or `403` to the write says that Home Assistant refused it, so nothing changed, and passes on Home Assistant's reason.
   - `not_sent`: an error before the write was handed to the network, decided from the one recorded fact that the connection was not yet open (REST) or the command was not yet sent (WebSocket). The error help says that the write was not sent.
   - (`preview` and `refused` complete the 8-member `TYPE-002` union for non-dispatched paths.)
6. **Idempotency rules:** The planned defaults for resource writes are `ALREADY_EXISTS` on create when the ID exists and `NOT_FOUND` on delete when it is missing, with `--if-exists` to make a missing delete target succeed. See the [automation command reference](../../skills/ha-axi/SKILL.md#commands) for the implemented resource checks and the [S4a as-built note](implementation-plan.md#amendments-2026-11-30) for the deferred option. Residual external race window where HA lacks server-side CAS is documented.

### Secrets that Home Assistant returns

- Fields whose names mark a secret, such as `password`, `secret`, `token`, `api_key`, `webhook_id`, `encryption_key` and `psk`, are hidden as `[REDACTED]` unless the profile sets `showSecrets: true`, or `HA_AXI_SHOW_SECRETS=true` for the environment profile.
  It is never a command line flag.
- When such a value is hidden in the printed output, the output adds `secrets: { hidden: true, help }` once.
  The notice does not appear when the field was not printed, and a hosted run without `showSecrets: true` adds no notice.
- Previews and the write journal always hide these fields, also with `showSecrets: true`.
- The tool's own token stays hidden in every form, including JSON-escaped, URL-encoded, base64 and base64url text in three byte alignments.
  Percent escapes match with hex digits in any case, without rewriting the text.
  Access and refresh tokens, authorization headers, cookies, sessions, private keys, PEM blocks and JWTs also stay hidden.
- A query value is left as it is only when it is exactly `[REDACTED]`, optionally quoted, and a `[SECRET ...]` value only when ha-axi wrote it.
- Outside hosted runs, a number under a count, length, limit, size, expiry or `has_` style name stays readable.
- A secret field the caller sends in `--payload-file`, `--stdin` or `--body-file` stays hidden when Home Assistant echoes it, also with `showSecrets: true`.
- An empty `HA_AXI_SHOW_SECRETS` or `HA_AXI_HOSTED` counts as unset.
  In a hosted run `profile list` shows a profile without `writes` as `allowWrites: false`.
- A hosted run hides by two modes only, described under [hosted rules](#hosted-rules).
- Credential routes follow the [credential route rules](#credential-routes-on-the-raw-fallbacks) whatever else `showSecrets` says.

### Write journal inspection

- `ha-axi writes pending` lists entries in state `pending` or `unknown_outcome`.
- `ha-axi writes status <entryId>` reports the recorded outcome or `pending` when only the intent is journaled, with reconciliation guidance for unresolved writes. An unknown entry ID returns `NOT_FOUND`.

Both commands read the local journal without connecting to Home Assistant.

### Raw API fallbacks (passthrough policy, single classifier)

The raw fallbacks apply the same classification policy.
They normalize and validate inputs, refuse the routes that can create or return a credential for all methods, then match the closed read-safe allowlist.
Every other allowed request is classified as a write.
After resolving credentials and before opening a connection, the CLI checks whether `HA_AXI_READ_ONLY` is `true` or `1` and returns `WRITE_DISABLED` (exit `4`) for writes in that mode.
Raw calls never enter the write coordinator: no grant check, preview or confirmation digest.
Raw writes are the `api` and `ws` calls the classifier marks as writes: every `api` call outside the closed read-safe allowlist (including a `GET` outside it or with a body) and every `ws` call outside the read-safe types.
After the read-only check passes, each raw write appends a redacted `intent` entry to `writes.log` under the existing journal lock, with the same fixed 10-second acquisition deadline that never restarts and a `WRITE_DISABLED` refusal that sends nothing, before dispatch, then an `outcome` entry after it that never takes the lock and is appended as one whole JSONL line in a single `O_APPEND` write with fsync, exactly as dedicated outcomes are (step 5 of the lifecycle), so `ha-axi writes status <entryId>` and `ha-axi writes pending` work for raw writes.
The entry uses the dedicated-write fields (`entryId`, optional `requestId`, `target`, `origin`, `requestHash`, `timestamp`) and omits `grantId` and `digest`, which raw calls do not have.
The target is `<METHOD> <path>` for `api` and `WebSocket command <type>` for `ws`, redacted like every journal entry.
The outcome is `executed_unverified` when Home Assistant acknowledges the write (HTTP 2xx or WebSocket `success: true`), `failed` for a vendor rejection or a failure before dispatch, and `unknown_outcome` for a timeout or a lost connection after dispatch.
A crash between the two entries leaves a `pending` intent that `writes status` reports as with dedicated writes.
Raw writes print the `entryId` beside the vendor reply.
`--request-id <id>` is accepted on raw writes with the dedicated rules: the same ID with the same request replays the recorded outcome without a second dispatch or entry, the same ID with a different request returns `INVALID_ARGUMENT`, and an ID whose recorded outcome is pending or unknown returns `UNKNOWN_OUTCOME`.
`--request-id` on a raw read returns `INVALID_ARGUMENT`.
Refused writes (`HA_AXI_READ_ONLY`) and raw reads append nothing.
Both transports send `User-Agent: ha-axi/<version>` and accept a `--timeout` of 1 to 600,000 milliseconds, defaulting to 30,000.
The CLI dispatches the command at most once.
When a dispatched write times out or loses its connection, the error says the outcome is unknown and tells the caller to check Home Assistant state before sending it again.
Connection failures before dispatch retain connection guidance.

- **`ha-axi api`**
  - Before resolving credentials, the CLI uppercases the method, resolves paths relative to `/api/` and collapses repeated slashes.
    It rejects `CONNECT`, full URLs, host or scheme overrides, dot segments (including repeated percent-encoding), and unsafe path characters such as `?`, `#` or literal whitespace.
    Use `%20` for spaces in paths, including history timestamps.
    Keep credentials out of paths and arguments.
    The CLI rejects credential-like query keys, including `sig` and names containing `signature`, then URL-encodes the accepted parameters.
    It refuses caller-supplied `Authorization`, `Proxy-Authorization`, `Cookie`, `Host`, `Accept-Encoding`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade` and `User-Agent` headers.
    Header values accept printable ASCII and tabs.
  - **Credential routes** are matched case-insensitively after percent-decoding and refused for every method.
    These are `/api/backup/download` and `/api/hassio/backups/<slug>/download`, and everything below them.
    Other Supervisor, ingress, backup and HACS routes are sent only when they are on the [checked lists](#checked-lists-for-the-supervisor-backup-and-hacs-families), and `hassio` service routes pass through as writes.
  - **Closed read-safe allowlist** matches the outbound path without percent-decoding it.
    It covers bodyless `GET` on `/api/`, `/api/config`, `/api/states`, `/api/states/*`, `/api/services`, `/api/history/period/*`, `/api/logbook/*`, `/api/calendars` and `/api/calendars/*`, and `POST` on `/api/config/core/check_config` and `/api/template`.
    Each wildcard matches one nonempty path segment.
  - The CLI sends file and stdin bodies byte for byte.
    REST connects directly to the profile origin and verifies HTTPS certificates.
  - Raw `api` returns the HTTP status and redacted vendor body with exit `0`, including for vendor errors such as `404` and `500`.
    It maps `401` to `AUTH_FAILED` and rejects protocol switches (`101`) and redirects (`301`, `302`, `303`, `307`, `308`, or `300` with a `Location` header) with `UPSTREAM_ERROR`.
    Timeouts, unreachable servers and TLS verification failures are transport errors.
  - Valid `application/json` and `+json` responses are returned as redacted structured values.
    Other content types and malformed JSON are returned as redacted text.
    The default `--max-bytes` is 512 KiB, applied after redaction, with a notice when the preview is truncated.
    Responses over 64 MiB fail with `UPSTREAM_ERROR` before emitting a body.
- **`ha-axi ws <type> [--payload-file <path> | --stdin] [--timeout <ms>]`**
  - Transport owns and reserves envelope fields `id` and `type`; caller payloads containing `id` or `type` are rejected with `INVALID_ARGUMENT`.
  - **Credential commands:** `auth/*` and `supervisor/api/*` are always refused, and the rest follow the [credential route rules](#credential-routes-on-the-raw-fallbacks).
    A hosted run refuses `supervisor/api`, `config/auth/*`, `config/auth_provider/*` and `backup/config/*` for reads and writes, except `backup/config/info` with an explicit `showSecrets: true`.
    Other `supervisor/*`, `hassio/*`, `backup/*` and `hacs/*` commands are sent as writes only when they are on the [checked lists](#checked-lists-for-the-supervisor-backup-and-hacs-families), and `call_service` for the `hassio` domain passes through as a write.
  - **Guardrail note (also documented in Artium `docs/safety.md`):** Under the passthrough policy the raw fallbacks are not a safety boundary: a full HA admin token can perform any in-scope write through them, and the only operator control is `HA_AXI_READ_ONLY=true`. The credential refusal keeps stored credentials out of agent output, and is not a write boundary, because stored scripts and automations can still invoke services indirectly.
  - **Closed exact-string read-safe allowlist (zero overlap with the out-of-scope list):** `get_config`, `get_states`, `get_services`, `system_log/list`, `repairs/list_issues`, `config_entries/get`, `config_entries/get_single`, `config_entries/flow/progress`, `config_entries/subentries/list`, `trace/list`, `trace/get`, `automation/config`, `lovelace/dashboards/list`, `lovelace/config`, `lovelace/resources`, `config/entity_registry/list`, `config/device_registry/list`, `config/area_registry/list`, `config/floor_registry/list`, `config/label_registry/list`, `input_boolean/list`, `input_number/list`, `input_text/list`, `input_select/list`, `input_datetime/list`, `input_button/list`, `counter/list`, `timer/list`, `schedule/list`, `search/related` (documented read-only), and `config/auth/list` and `backup/config/info`, which the credential route rules gate.
  - Command types must be nonempty, and the optional payload must be one UTF-8 JSON object.
    Refused families match bare names and slash-prefixed descendants case-insensitively.
    All of these checks run before credentials are resolved, except that a credential command that may open reads the selected profile's `showSecrets` and hosted marker first.
  - A WebSocket `unauthorized` result to a write is a definite refusal and says nothing changed, because Home Assistant checks it before the handler runs.
    For `call_service` and `execute_script` the outcome stays unknown, because a script can fail with it after an earlier step was done.
  - The client connects to `/api/websocket` on the profile origin (`wss://` for an HTTPS origin).
    It verifies certificates, connects directly without proxies, never follows redirects, disables compression and caps each incoming message at 16 MiB (`UPSTREAM_ERROR` beyond it).
    It sends the token resolved from the profile's SecretRef in the `auth` frame and dispatches the command with `id` `1` after authentication succeeds.
    It maps `auth_invalid` and a handshake `401` to `AUTH_FAILED` and a handshake `403` to `FORBIDDEN`, with a Cloudflare Error 1010 hint if detected in the bounded response body read.
  - The client processes each element of a coalesced JSON array as a separate frame.
    It ignores interleaved `event` frames and results for other integer IDs before validating the result body.
    For `ping`, a `pong` with the matching `id` returns `success: true` and `result: null`.
    A `success: true` result prints the redacted `result`; a `success: false` result prints the redacted vendor `error` with exit `0`, plus a hint for `unknown_command`.
    Binary messages, invalid UTF-8, non-JSON messages and malformed result frames return `INVALID_RESPONSE`.
    An invalid or oversized reply to a dispatched write also carries the unknown-outcome hint.
- **Redaction on both fallbacks:** Raw output masks the token, secret-named fields, bearer values, JWTs, PEM blocks, `AccountKey=` and `SharedAccessSignature=` values.
  The shared redactor treats `webhook_id` as a secret-named field, including in automation configs, previews and trace results.
  It also treats names ending in `session_id` or `session_key`, `auth_header`, `encryption_key` and names ending in `psk` as secret-named fields.
  A field named `session` is masked only when its value is a token-like string of 16 or more characters, as in an ingress session answer, so a session object such as a charging session stays visible.
  It masks the password in `scheme://user:password@host` URLs, keeps the scheme, user and host, and leaves URLs and addresses without a password unchanged.
  A bare `key` is not secret-named, because Lovelace cards, selectors and registries use it for ordinary data.
  It also masks URL query values named `sig` or `key`, or whose names contain `signature`, `token`, `secret`, `passw`, `credential`, `api_key` or `access_key` (for example `X-Amz-Signature`, `X-Goog-Signature` and `X-Amz-Security-Token`).
  This includes signed URLs with query delimiters percent-encoded at the same depth, up to eight encoding levels deep, and the same redaction applies to `writes.log`.
  See the [credential contract](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/credentials.md) for redaction requirements.

## 5. Error codes, exit codes, and Artium hosted contract

| Exit code | Error codes | Meaning |
|---|---|---|
| `0` | (none) | Success or clean preview |
| `2` | `INVALID_ARGUMENT`, `CONFIG_INVALID`, `CONFIG_INSECURE`, `CONFIG_MOVED` (reserved), `PROFILE_REQUIRED`, `PROFILE_AMBIGUOUS`, `PROFILE_NOT_FOUND` | Usage, configuration, or profile error |
| `3` | `AUTH_REQUIRED`, `AUTH_FAILED`, `FORBIDDEN` | Missing/rejected token or insufficient HA role |
| `4` | `WRITE_DISABLED`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_MISMATCH`, `CONFIRMATION_EXPIRED`, `STRATEGY_OVERWRITE_REFUSED` | Write-policy or confirmation refusal |
| `5` | `NOT_FOUND`, `NOT_EDITABLE`, `ALREADY_EXISTS` | Resource state error |
| `6` | `INVALID_RESPONSE`, `READBACK_MISMATCH`, `UPSTREAM_ERROR`, `UPSTREAM_UNREACHABLE`, `UPSTREAM_TIMEOUT` | Upstream transport, schema, or readback failure |
| `7` | `UNKNOWN_OUTCOME` | Dispatched write with uncertain remote outcome (intent journaled) |

Typed WebSocket reads and dedicated writes map a vendor `not_found` result to `NOT_FOUND`.
They map `unauthorized` or `home_assistant_error` with the exact message `Unauthorized` to `FORBIDDEN` with an administrator-token hint.
Other vendor error results map to `UPSTREAM_ERROR`.
The raw `ws` command follows the [passthrough result contract](#raw-api-fallbacks-passthrough-policy-single-classifier).

### Hosted rules

A run with `HA_AXI_HOSTED=1` keeps what `0.1.0-alpha.7` refused and hid, so a host can update without a change in access.
`test/hosted-parity.test.ts` pins each rule.

- **Settings:** A profile without `writes` refuses every dedicated write, and a `writes` object without `operations` is `CONFIG_INVALID`.
- **Raw routes:** `/api/hassio`, `/api/hassio_ingress`, `/api/backup`, `/api/hacs`, the config entry flow routes and `/api/services/hassio` are refused for every method.
  The WebSocket families `supervisor`, `hassio`, `backup`, `hacs`, `config_entries/flow`, `config/auth` and `config/auth_provider` are refused, and so is `call_service` for the `hassio` domain.
  The one exception is `backup/config/info` with an explicit `showSecrets: true`.
- **Reads:** Read commands and routes that a later release added to the allowlists stay writes, so `HA_AXI_READ_ONLY=true` refuses them.
  `WS_READS` in `src/core/transport/ws.ts` and `READ_GETS` in `src/features/raw/classify.ts` are the hosted lists, and `artium-inventory.json` holds the same reads.
  `DIRECT_WS_READS` is the longer list for runs outside a host.
- **Actions and events:** `hassio` actions, `homeassistant.restart`, `homeassistant.stop` and events that Home Assistant fires itself are refused.
- **Confirmation:** `--confirm` covers the exact body bytes, so the same fields in another order need a new preview.
- **Hiding:** With `showSecrets: true` the rules are the same as outside hosted runs.
  In every other case, also with an explicit `false` or `0`, the alpha.7 rules and the current rules both apply to the original text and their matches are merged.
  An `AccountKey` or `SharedAccessSignature` quote without its closing quote, or a private key without its end, hides the rest of that value.
  Certificates and public keys are not covered.
  Without `showSecrets: true` a refused write also keeps the alpha.7 code and text without Home Assistant's reason, and the journal records `failed` instead of `not_sent`.
- **Defaults:** The exported classifiers and an unconfigured `Redactor` apply the hosted rules, so only the standalone command line opts out.
- **Help:** `--help` describes `api`, `ws`, `actions call` and `events fire` with the hosted rules.

### Artium hosted contract (`S1f`)

- The npm package `@knowttl/ha-axi` ships the generated hosted [credential schema](../../axi-credential.schema.json), [command inventory](../../artium-inventory.json) and packaged skill guidance.
  The [Zod source](../../src/core/registry/credential.ts) defines one HTTPS-only profile with a token SecretRef marked `"x-secret": true`, no `allowInsecureHttp` field and write operations restricted to grant IDs.
  The inventory maps grant IDs to `confirmedWrites` and derives `blockedCommands` from the commands marked `hosted: "blocked"` in the [feature definitions](../../src/features/core/feature.ts).
- The [held Artium onboarding](implementation-plan.md#s1f---cross-repo-artium-admission-and-hosted-verification-400-loc) implements the host adapter.
  The adapter blocks `--config`, `--profile`, `--header` and the inventory's blocked commands, restricts profiles to the hosted schema, strips caller-supplied `writes` and injects host-authorized `writes`.
  It uses `ha-axi doctor` as the fixed credential test.
- **Hosted marker:** Artium sets `HA_AXI_HOSTED=1`.
  With it the [hosted rules](#hosted-rules) apply.
- **Hosted raw passthrough:** The generated inventory marks `api` and `ws` as `write` with no grant ID and a `callEffects` object that lists the calls that are reads.
  Artium runs them with `HA_AXI_READ_ONLY=true` unless its own host policy authorizes a write-capable invocation.
  In that case it sets `HA_AXI_READ_ONLY=false`.
- **Hosted inputs, bounds & cancellation:** File inputs (`--body-file`, `--payload-file`) are materialized by Artium inside the per-call private `TMPDIR`/`HOME` (any path outside is rejected); `--stdin` is size-bounded; stdout/stderr enforce Artium output bounds; mid-write cancellation sends `SIGTERM` after the pre-dispatch `intent` journal is on disk, leaving the recoverable intent entry intact after per-call temp cleanup.

## 6. Complete operation and acceptance-case coverage map

- **Operations (26):** `OP-001`, `OP-002`, `OP-003`, `OP-004`, `OP-005`, `OP-006`, `OP-007`, `OP-008`, `OP-009`, `OP-010`, `OP-011`, `OP-012`, `OP-013`, `OP-014`, `OP-015`, `OP-016`, `OP-017`, `OP-018`, `OP-019`, `OP-020`, `OP-021`, `OP-022`, `OP-023`, `OP-024`, `OP-025`, `OP-026` ([manifest.json](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/manifest.json)).
- **Functional acceptance cases (31):** `AC-001`, `AC-002`, `AC-003`, `AC-004`, `AC-005`, `AC-006`, `AC-007`, `AC-008`, `AC-009`, `AC-010`, `AC-011`, `AC-012`, `AC-013`, `AC-014`, `AC-015`, `AC-016`, `AC-017`, `AC-018`, `AC-019`, `AC-020`, `AC-021`, `AC-022`, `AC-023`, `AC-024`, `AC-025`, `AC-026`, `AC-027`, `AC-028`, `AC-029`, `AC-030`, `AC-031`.
- **Static & bstack cases (9):** `TYPE-001`, `TYPE-002`, `TYPE-003`, `TYPE-004`, `TYPE-005`, `TYPE-006`, `TYPE-007`, `TYPE-008`, `TYPE-009` ([foundation.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/foundation.md)).
- **Credential conformance cases (8):** `CRED-001`, `CRED-002`, `CRED-003`, `CRED-004`, `CRED-005`, `CRED-006`, `CRED-007`, `CRED-008` ([credentials.md](https://github.com/knowttl/brytton/blob/14ca0f54abc4ecdbfd23180b80181842cdb123c9/projects/ha-axi/api-evidence/credentials.md)).

## v2 integration flows and lifecycle

The v2 integration command surface includes `integrations list`, `get`, `handlers`, `flows list`, `flows start`, `flows step`, `flows resume`, `flows abort`, `flows ignore`, `options start`, `subentries list`, `subentries start`, `subentries delete`, `reload`, `disable`, `enable` and `remove`.
`integrations update` is not in v2.0, and backups are a separate v2.1 design.
Flow writes use `integrations.flow`, lifecycle management uses `integrations.manage`, and deletion uses `integrations.delete`.
Every dedicated write previews first and requires `--execute --confirm`, an enabled write profile and the matching grant; `HA_AXI_READ_ONLY=true` blocks execution, and the write coordinator records intent and outcome in `writes.log`.
Created entries and subentries print removal commands as undo hints.

Flow fields can receive secret references with `--secret-env <field>=<VAR>` or `--secret-file <field>=<path>`, including dotted section paths.
The CLI refuses `HA_AXI_` environment names and requires private absolute files without symlinks.
Preview masks bound values.
For OAuth external steps, the complete URL is written to a protected local file for human handoff, and the agent resumes or aborts the flow without automating login.

The hosted Artium adapter must block `--secret-env` and confine `--secret-file` to its per-call private `TMPDIR`.
The inventory cannot express option policy and this repository does not prove adapter enforcement.
Integrations writes must not be offered through Artium until fake-only adapter checks prove that a hosted flow step refuses both `--secret-env` and a secret file outside that `TMPDIR`.
