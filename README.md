# Lazurio App (`Lazurio/lazurio-app-v2`)

The unified native application for Lazurio on macOS and Windows (with mobile alignment through `Lazurio/t3code` → `Lazurio/lazurio-chat`), built on the thin fork of T3 Code with a built-in user-space tailnet node and first-class Agent Desktop capabilities (decisions `0200`, `0241`, `0248`, `0252` in the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md)).

## How the repositories split

- **`Lazurio/lazurio-app-v2` (this repository):** Unified **Lazurio App** — Electron shell with hard `Local environment: OFF`, `helpers/tailnet` (Go), `helpers/device` (Rust), Protocol Buffers contracts, Native Chat transport/session/view, packaging, signing, notarization, and release automation under `io.lazurio.app`.
- **`Lazurio/t3code` (renaming to `Lazurio/lazurio-chat`):** Single thin fork of upstream T3 Code providing Lazurio Chat (server/web), the Chat web renderer + narrow client-runtime bridge consumed by this repository, and the mobile client (`apps/mobile-nitro`).
- **`Lazurio/lazurio-app` (frozen legacy):** **Lazurio App (Alpha)** — the earlier web-wrapper browser generation, kept strictly for critical pilot maintenance while unified Lazurio App is built here.
- **`GEN5`** is reserved strictly for the future system architecture generation, not for this application or repository.

## Further reading

- **Architecture & two-repo seam:** [docs/architecture/v2-boundary.md](docs/architecture/v2-boundary.md)
- **Technological foundation & ADRs:** [docs/adr/0001](docs/adr/0001-technological-foundation.md)
- **Working in this repository:** [AGENTS.md](AGENTS.md)

Licensed under the [Elastic License 2.0](LICENSE). Parts taken from T3 Code keep their MIT license ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
