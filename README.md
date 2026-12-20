# Lazurio App v2 inventory

Development of Lazurio App on T3 Code Desktop has ended. **No v2 release is planned.** This repository preserves the implementation, tests and design history for inventory. Moving any capability or test requires a separate decision. Archiving requires its own consent after the inventory and trials. It would preserve the history.

## Which app opens Chat?

The desktop app is [Lazurio App (Alpha)](https://github.com/Lazurio/lazurio-app). The [2026-12-20 amendments to decisions 0200, 0241 and 0248](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md) set a target for that same installation to open whichever web Chat its Environment serves.

- **Lazurio Chat (Alpha)** stays in [Lazurio/t3code](https://github.com/Lazurio/t3code).
- **Lazurio Chat (Beta)** is planned as a separate distribution in `Lazurio/lazurio-chat`. There is no repository rename. Trying Beta and returning to Alpha should require no reinstall or switch to v2.

This target does not announce Beta availability. The planned phone app will show the same web Chat over its own connection. Its technology remains open.

## Reading this repository

- [Inventory scope and historical architecture](docs/architecture/v2-boundary.md) explains what the Electron shell, Chat bundle and helpers were built to do.
- [Foundation](docs/adr/0001-technological-foundation.md), [sealed node state](docs/adr/0003-node-state-sealed.md) and [installers and updates](docs/adr/0005-installers-updates-and-channels.md) distinguish the original design from current guidance. Do not install v2 over the existing app or copy profiles or keys between them.
- [Agent instructions](AGENTS.md) cover the repository layout and checks.

Licensed under the [Elastic License 2.0](LICENSE). Parts taken from T3 Code keep their MIT license ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
