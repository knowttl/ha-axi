# Changelog

## [0.1.0-alpha.9](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.8...ha-axi-v0.1.0-alpha.9) (2026-12-24)


### Bug Fixes

* keep the earlier rules in hosted runs ([#61](https://github.com/knowttl/ha-axi/issues/61)) ([381801c](https://github.com/knowttl/ha-axi/commit/381801c523fda992c8a7e0038b4bf5521ba043c2))

## [0.1.0-alpha.8](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.7...ha-axi-v0.1.0-alpha.8) (2026-12-24)


### ⚠ BREAKING CHANGES

* A standalone profile without writes, including the environment profile, now allows every dedicated write, and "writes": { "allowWrites": true } without operations allows every grant. "writes": { "allowWrites": false } refuses every dedicated write. An operations list refuses every grant it does not name, and an empty list refuses all of them. HA_AXI_READ_ONLY=true refuses every dedicated and raw write. With HA_AXI_HOSTED=1 a missing writes setting refuses every dedicated write and allowWrites: true without operations refuses every dedicated write. To keep the old standalone behaviour, set "writes": { "allowWrites": false } or list the grants. Hosted runners must set HA_AXI_HOSTED=1. Secrets that Home Assistant returns stay hidden as before, and outside hosted runs the output now adds a secrets notice, until showSecrets: true or HA_AXI_SHOW_SECRETS=true shows them. Outside hosted runs these ws commands are newly open: config/auth/list as a read, config/auth/create, update and delete, the config/auth_provider/homeassistant create, delete, change_password, admin_change_password and admin_change_username commands and backup/config/update as writes that only HA_AXI_READ_ONLY=true refuses, and backup/config/info and supervisor/api with showSecrets: true. In hosted runs all of them stay refused, except backup/config/info with an explicit showSecrets: true. artium-inventory.json lists config/auth/list and backup/config/info under the ws callEffects.read types. A named actions call answered with unauthorized now exits with UNKNOWN_OUTCOME and journals unknown_outcome instead of FORBIDDEN and failed.

### Features

* add integration entry lifecycle commands ([#49](https://github.com/knowttl/ha-axi/issues/49)) ([1c91fd2](https://github.com/knowttl/ha-axi/commit/1c91fd20d34e0c1cdd512d9937660bb60fb40bdd))
* add integration reads and unlock raw flows ([#46](https://github.com/knowttl/ha-axi/issues/46)) ([5090546](https://github.com/knowttl/ha-axi/commit/509054629c06780d4792902edcb9c70bee9eb111))
* allow dedicated writes by default and add one switch for returned secrets ([#59](https://github.com/knowttl/ha-axi/issues/59)) ([2e6fc35](https://github.com/knowttl/ha-axi/commit/2e6fc3503ee8fecc2ade40d6e46151e9da125d73))
* **commissioning:** dispatch harness commands through Artium ([#45](https://github.com/knowttl/ha-axi/issues/45)) ([3f521e0](https://github.com/knowttl/ha-axi/commit/3f521e0c54646c7840affeca54f664641a53cccd))
* **integrations:** v2 flow engine, secret injection, and protected OAuth handoff ([#48](https://github.com/knowttl/ha-axi/issues/48)) ([3f827c7](https://github.com/knowttl/ha-axi/commit/3f827c7f2febe441891ef62fa4f7101ecf23e31f))
* **probe:** add disposable-container config flow probe and commissioning record ([#50](https://github.com/knowttl/ha-axi/issues/50)) ([cc071bd](https://github.com/knowttl/ha-axi/commit/cc071bdf1bd19d7b2011116aa10a81ba0653e64c))


### Bug Fixes

* pass Home Assistant's own answer through for actions, events and Supervisor routes ([#58](https://github.com/knowttl/ha-axi/issues/58)) ([cbc72ce](https://github.com/knowttl/ha-axi/commit/cbc72cefcc320bffb12f97e77083950e216d27e7))

## [0.1.0-alpha.7](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.6...ha-axi-v0.1.0-alpha.7) (2026-12-09)


### Features

* **writes:** log raw api and ws writes in writes.log (supersedes [#37](https://github.com/knowttl/ha-axi/issues/37)) ([#38](https://github.com/knowttl/ha-axi/issues/38)) ([0f95c90](https://github.com/knowttl/ha-axi/commit/0f95c9002728627766b2a563d942087bcd053eab))


### Bug Fixes

* retired-gate guard flags the gate name after a dot ([#44](https://github.com/knowttl/ha-axi/issues/44)) ([b4f328b](https://github.com/knowttl/ha-axi/commit/b4f328b364a9df248d5502fa171da07196f023da))
* **writes:** hash raw ws payload as the sender serializes it ([#41](https://github.com/knowttl/ha-axi/issues/41)) ([131866c](https://github.com/knowttl/ha-axi/commit/131866c2baaae426b42cbd16bdc0dcab2ec2f373))

## [0.1.0-alpha.6](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.5...ha-axi-v0.1.0-alpha.6) (2026-12-01)


### Features

* **dashboards:** manage Lovelace dashboards ([#25](https://github.com/knowttl/ha-axi/issues/25)) ([3382b6f](https://github.com/knowttl/ha-axi/commit/3382b6f402804d330c73ede54b0a0815545044f4))

## [0.1.0-alpha.5](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.4...ha-axi-v0.1.0-alpha.5) (2026-12-01)


### Features

* **helpers:** manage Home Assistant helpers ([#22](https://github.com/knowttl/ha-axi/issues/22)) ([fd305ab](https://github.com/knowttl/ha-axi/commit/fd305aba94145eb171958e2ab10cfaa79730dbca))

## [0.1.0-alpha.4](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.3...ha-axi-v0.1.0-alpha.4) (2026-12-01)


### Features

* **registries:** manage Home Assistant registries ([#20](https://github.com/knowttl/ha-axi/issues/20)) ([60770de](https://github.com/knowttl/ha-axi/commit/60770deb883f5664e8eae46f966939f71796566f))

## [0.1.0-alpha.3](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.2...ha-axi-v0.1.0-alpha.3) (2026-12-01)


### Features

* **scripts,scenes:** manage Home Assistant scripts and scenes ([#18](https://github.com/knowttl/ha-axi/issues/18)) ([b6a4c33](https://github.com/knowttl/ha-axi/commit/b6a4c33ff8f7370eda8c062688c55c5a2ba79b56))

## [0.1.0-alpha.2](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.1...ha-axi-v0.1.0-alpha.2) (2026-12-01)


### Features

* **automations:** manage Home Assistant automations and inspect execution traces ([#15](https://github.com/knowttl/ha-axi/issues/15)) ([0eddeec](https://github.com/knowttl/ha-axi/commit/0eddeeccc64dec8bd42e98e4588ffdb896ddf4ba))

## [0.1.0-alpha.1](https://github.com/knowttl/ha-axi/compare/ha-axi-v0.1.0-alpha.0...ha-axi-v0.1.0-alpha.1) (2026-12-01)


### Features

* add state, action, and event commands and a home summary ([#11](https://github.com/knowttl/ha-axi/issues/11)) ([f7c1ae2](https://github.com/knowttl/ha-axi/commit/f7c1ae2daeae1fae1f8e73aab8731cb862bbcb2c))
