---
name: ha-axi
description: Manage a Home Assistant OS instance from the command line through the ha-axi AXI CLI. Use when an agent needs to inspect or administer Home Assistant core, states, actions, automations, scripts, scenes, registries, helpers or dashboards.
---

# ha-axi

`ha-axi` is an Agent eXperience Interface (AXI) CLI for Home Assistant OS core administration.
Output is TOON by default; errors are printed to stdout in the same structured format with a non-zero exit code.

## Commands

- `ha-axi help` (or `ha-axi --help`): list every command with its effect (`read`, `write` or `passthrough`).
- `ha-axi --version`: print the installed version.
- `ha-axi auth status [--profile <name>] [--config <path>]`: show the selected profile, how it was selected, the origin, the token source (`env:<VAR>` or `file:<path>`), file protection, read-only state and write grants. It resolves the token but never prints it.
- `ha-axi profile list [--config <path>]`: list the profiles in `config.json`.
- `ha-axi profile set <name> [--config <path>] --origin <url> (--token-env <VAR> | --token-file <path>) [--allow-insecure-http] [--allow-writes] [--allow-op <grantId>]...`: create or replace a profile; it writes `config.json` atomically with private permissions and never accepts a token value.
- `ha-axi profile remove <name> [--config <path>]`: remove a profile.
- `ha-axi config path [--config <path>]`: print the `config.json` and `writes.log` paths.
- `ha-axi doctor [--profile <name>] [--config <path>]`: check the profile and token with one bounded `GET /api/config`; reports the Home Assistant version, state and component count.
- `ha-axi status [--profile <name>] [--config <path>]`: show the version, state, location, time zone, config source and component count.
- `ha-axi config check [--profile <name>] [--config <path>]`: validate the Home Assistant configuration; this `POST` is read-only and works under `HA_AXI_READ_ONLY=true`.
- `ha-axi api <METHOD> <path> [--query <key>=<value>]... [--header <name>:<value>]... [--body-file <path> | --stdin] [--max-bytes <n>] [--timeout <ms>] [--profile <name>] [--config <path>]`: send a raw REST request under `/api/` and print the HTTP status and redacted vendor body.
  The redacted body is cut at 512 KiB by default, with a truncation notice.
  Upstream bodies over 64 MiB fail with `UPSTREAM_ERROR`.
  Malformed JSON bodies are returned as redacted text.
  Supplying a body with a GET classifies the request as a write.
  Request bodies from a file or stdin are sent byte for byte.

More command groups arrive unit by unit; `ha-axi --help` is always the authoritative list.

## Credentials

- Profiles live in `$XDG_CONFIG_HOME/ha-axi/config.json` (default `~/.config/ha-axi/config.json`, `%APPDATA%\ha-axi\config.json` on Windows).
  `--config` takes precedence over `HA_AXI_CONFIG` and the default location.
- `config path` resolves `writes.log` separately, using `HA_AXI_WRITE_LOG` when set.
  Its default is `$XDG_STATE_HOME/ha-axi/writes.log` (fallback `~/.local/state/ha-axi/writes.log`, `%LOCALAPPDATA%\ha-axi\writes.log` on Windows).
- Profile changes preserve the permissions of an existing override directory.
  On POSIX, the directory must be owned by the current user and must deny group and other write access.
  On Windows, it must have a protected DACL that grants FullControl only to the current user, SYSTEM and Administrators.
- If a profile change reports an existing temporary file, retry after the active change finishes. If a process was interrupted, remove the temporary file only after confirming that no profile change is running.
- The profile is chosen by `--profile`, then `HA_AXI_PROFILE`, then a complete environment profile (`HA_AXI_ORIGIN` plus `HA_AXI_TOKEN`), then `defaultProfile`, then the only profile.
- The token is a Home Assistant long-lived access token referenced by a SecretRef (`{"env": "NAME"}` or `{"file": "/absolute/path"}`, default `{"env": "HA_AXI_TOKEN"}`); secrets are never accepted as flags or inline values.
- Use a bare `https://` origin without a trailing slash, path, credentials, query or fragment.
  Every HTTPS request verifies the server certificate.
  `allowInsecureHttp: true` (or `HA_AXI_ALLOW_INSECURE_HTTP=true` for the environment profile) permits `http://` only for loopback, RFC 1918, link-local, IPv6 ULA, `.local` or single-label LAN hosts.
  `profile set` and `auth status` warn when the option is enabled for the profile.

## Safety model

- Dedicated write commands preview by default and execute only with `--execute --confirm <digest>` and an exact write grant.
- The raw `api` and `ws` fallbacks pass writes through like reads; only an operator-set `HA_AXI_READ_ONLY=true` (or `1`) refuses them, with `WRITE_DISABLED` and nothing sent.
- Raw `api` reads on the read-safe allowlist always work: `GET` on `/api/`, `/api/config`, `/api/states`, `/api/states/<id>`, `/api/services`, `/api/history/period/<time>`, `/api/logbook/<time>`, `/api/calendars` and `/api/calendars/<id>`, and `POST` on `/api/config/core/check_config` and `/api/template`.
  The allowlist matches the path sent to Home Assistant without percent-decoding it.
  Use `%20` for spaces in paths, including history timestamps.
  HTTP methods are normalized to uppercase before classification.
- Raw `api` refuses full URLs, `?` or `#` in the path, dot segments (also when percent-encoded), and credential-like query keys before reading any credentials.
  It also refuses `CONNECT` and caller-supplied `Authorization`, `Proxy-Authorization`, `Cookie`, `Host`, `Accept-Encoding`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, and `User-Agent` headers.
  Query values are sent verbatim, and header values accept printable ASCII and tabs.
  It sends each request once directly to the profile origin, refuses redirects and protocol switches, and always sends `User-Agent: ha-axi/<version>`.
  If a raw write times out, check Home Assistant state before sending it again.
- Supervisor, backups, HACS, integration config flows and YAML file edits are out of scope in v1.
