# 0001 — The technological foundation of Lazurio App

> **Current scope (2026-12-20).** The [v2 inventory](../architecture/v2-boundary.md) retains this technical record. The December 10 repository guidance, the replacement by update and the v1.0 and v1.1 window and permission scenarios in point 4 are superseded. Development on T3 Code Desktop has ended. The tools below describe this codebase and do not determine the phone App's technology.
>
> For the existing desktop App, follow [its own ADR 0001](https://github.com/Lazurio/lazurio-app/blob/main/docs/adr/0001-technological-foundation.md). Its maintenance limits remain in force. [#340](https://github.com/Lazurio/lazurio-app/issues/340) sets narrow requirements for Lazurio pages and module applications. It grants no permissions by itself. The proposed Chromium panel does not change those rules. Agent Desktop remains on [contract v3](0006-agent-desktop.md#contract-v3-in-the-app-2026-11-17).

## Historical record

> **2026-12-10 Repository & Naming Update (decisions `0241` and `0248`):** This ADR was originally authored on 2026-11-14 under the historical "Lazurio App GEN4 / GEN5" two-generation framing. That naming is superseded: **`Lazurio/lazurio-app-v2`** is now the active repository for unified **Lazurio App** (consuming `Lazurio/t3code` → `Lazurio/lazurio-chat`), **`Lazurio/lazurio-app`** stays frozen strictly for legacy **Lazurio App (Alpha)** critical pilot maintenance, and **`GEN5`** is reserved strictly for the future system architecture generation. The three-language, Effect/TypeScript, Go (`helpers/tailnet`), Rust (`helpers/device`), and Protocol Buffers foundation below carries forward unchanged for unified **Lazurio App**; see [docs/architecture/v2-boundary.md](../architecture/v2-boundary.md) for the current shell and right-panel boundary.

- **Status:** accepted (foundation carried forward; GEN4/GEN5 naming superseded on 2026-12-05, 2026-12-06, and 2026-12-10)
- **Decided:** 2026-11-14 by Matěj Suchánek
- **Related:** decisions 0240, 0241 and 0248 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md)

> **2026-12-16 amendment.** References below to a separate desktop client are historical. Agent Desktop is a feature of Lazurio App. The [engine](https://github.com/Lazurio/agent-desktop) remains a dependency. See [ADR 0006](0006-agent-desktop.md).

## Context

Lazurio App GEN4 is a native app on Electron that shows the web Lazurio and carries a built-in tailnet node and the Device's capabilities (decision 0248). Lazurio App GEN5 will replace it as an update. GEN5 is built in the fork [Lazurio/t3code](https://github.com/Lazurio/t3code), whose Lazurio layer is already written with Effect, Effect Schema, pnpm, Node and Vite+. The aim is that nothing written here ever has to migrate to another language, runtime or toolchain on its way to GEN5.

## Decision

1. **Three languages, each forced by one fact.**
   - **TypeScript** runs the Electron main process, the preload and the local windows.
   - **Go** runs the tailnet helper, because tsnet exists only in Go.
   - **Rust** runs the Device helper, because the engine `Lazurio/agent-desktop` and the core of Lazurio Agent Desktop are Rust.
   - The repository holds no JavaScript (`pnpm check:javascript`).
2. **The TypeScript toolchain is the fork's.** It uses the same versions as the fork's catalog, and one changes here only after the fork changes it:
   - pnpm 12.14.0 and Node 26.12.1;
   - Vite+ 1.4.0, which runs oxlint, oxfmt and vitest;
   - Effect 4.1.2, with Effect Schema at every boundary;
   - React 19.3;
   - Electron 44.10.1, electron-builder 26.16.1 and Playwright 1.64.1.
   - The same `tsconfig.base.json` flags and the same Effect language service diagnostics.
   - The fork's patch of `@effect/vitest`, which runs it on Vite+'s vitest.
   - The rules of the fork's oxlint plugin that are not specific to T3 Code, vendored unchanged ([tools/oxlint-plugin-t3code](../../tools/oxlint-plugin-t3code/README.md)).
3. **The helpers speak Protocol Buffers over standard input and output.** The protocol is versioned in `proto/` and framed as size-delimited messages.
   - `buf lint` runs on every PR, and `buf breaking` against `main` refuses a change that would break an older counterpart.
   - The TypeScript and Go code is generated and committed, and CI checks that it is up to date. Rust generates its code in `build.rs` with protox, so no `protoc` is needed.
   - A helper listens on nothing for this conversation.
4. **Pages hold no power (partially superseded for unified Lazurio App by decisions `0241` and `0248` of 2026-12-05/06/10).**
   - **Rules that carry forward unchanged in unified Lazurio App:**
     - Local windows load from `lazurio-app://shell` with a strict content security policy, and they alone get the preload bridge.
     - Remote pages get no preload and run inside isolated Electron sessions (per-account and per-Environment sessions, ephemeral in-memory service session, dedicated trusted Launchpad/Vault session, and socket-isolated public internet partition in `v1.1`; see [docs/architecture/v2-boundary.md](../architecture/v2-boundary.md)).
     - An address with credentials is never opened, over HTTPS or HTTP.
     - The Electron Fuses are set by electron-builder and read back from the built app (`pnpm --filter @lazurio/app-desktop check:fuses`).
   - **Historical Alpha-only rules (superseded for unified Lazurio App by decisions `0241` and `0248`):** the original 2026-11-14 bullet points immediately below ("every permission is refused and no page opens a window", fixed-kind view navigation, and forcing every non-Lazurio address to the system browser) belong to legacy **Lazurio App (Alpha)** (`Lazurio/lazurio-app`). In unified **Lazurio App**, `v1.0.0` (`T9a + T9b`) opens trusted Launchpad/Vault/MausBot/Module pages in the right panel (sending public links to the system browser) and `v1.1` (`T9c`) provides a hardened Chromium right panel with user-controlled per-origin browser permissions and explicit session isolation.
     - _(Historical Alpha rule)_ Every permission is refused and no page opens a window.
       - The one Alpha exception: a page of Lazurio (ADR 0002 point 1), in a tab's main frame, may write text to the clipboard within 5 seconds of a person's click or key in it, as a browser's transient activation allows, so its copy buttons work. A script's own call without such input, a subframe and reading the clipboard stay refused. Proposed on 2026-12-04 after Matěj reported that the copy buttons of the Environment's onboarding did nothing in the app (Lazurio/lazurio-app#221). Decided on 2026-12-05 by Matěj: „Kopírování do schránky v Lazurio App: ano, jen po kliknutí člověka“ (HumanAndMachine-ai/Machines#1825, issuecomment-7445334664). The scope is this exception and nothing more: writing only, a page of Lazurio, the main frame, within 5 seconds of a person's click or key.
     - _(Historical Alpha rule)_ Each view's kind (the app's own files, or Lazurio's pages) is fixed when the app creates it. Every frame of the view, the main frame and each subframe alike, loads only addresses of that kind. A subframe may also be an empty frame of its page (`about:blank`, `about:srcdoc`).
     - _(Historical Alpha rule)_ A remote view's main frame may also show GitHub's sign-in pages, but only during a sign-in that Lazurio Auth answered ([ADR 0002](0002-sign-in-pages.md), amending this point on 2026-11-14).
     - _(Historical Alpha rule)_ The guard runs on `will-frame-navigate` and `will-redirect`, which cover all frames. It follows `did-start-navigation`, `did-navigate` and `did-fail-provisional-load` to know what the main frame shows (ADR 0002).
     - _(Historical Alpha rule)_ Addresses outside Lazurio go to the system's browser, apart from GitHub's sign-in pages during a sign-in. Lazurio's addresses are `lazurio.io` and `lazurio.app` with their subdomains, plus exactly `auth.lazurio.ai` and `dashboard.lazurio.ai` (ADR 0002).
5. **Supply chain.**
   - Only exact versions are used, the lockfiles are committed and installs run with `--frozen-lockfile`.
   - Only listed packages may run install scripts (`allowBuilds`).
   - A package release younger than seven days is not installed (`minimumReleaseAge`). For Go and Rust, versions change only by deliberate update, with the same age rule checked by hand.
     - One exception, for one fix only: `serde_json` `=1.0.157` in `helpers/device` came in before its seventh day (released 2026-12-07 03:08Z), because RUSTSEC-2026-0649, -0650 and -0659 on 1.0.154 failed Rust's required check. Decided on 2026-12-08 by Matěj: „Lazurio App, knihovna: výjimka jen pro tuto opravu.“ Passed on by Buddy in HumanAndMachine-ai/Machines#1870, issuecomment-7530560678 (20:39:30Z); Lazurio/lazurio-app#252. Its conditions: the same publishing account on crates.io as for 1.0.154 (`dtolnay`), the registry's checksum in the lockfile, the lockfile changed for `serde_json` only, and Pablo's review of the full diff of the package's contents, build script included. It sets no rule for other fixes.
     - One exception, for one fix only: `golang.org/x/net` `v0.64.0` in `helpers/tailnet` came in before its seventh day (released 2026-12-08 21:49:24Z; reaches seven days on 2026-12-15 21:49:24Z), because GO-2026-7051 on `v0.62.0` failed Go's required `govulncheck` check (`go` `1.27.5` and `golang.org/x/crypto` `v0.60.0` had already passed seven days on 2026-12-11). Decided on 2026-12-12 by Matěj: „Co se týče interního pravidla 7 dnů, jsem pro to, pro tenhle případ udělat výjimku. Ať se posuneme dál.“ Recorded in HumanAndMachine-ai/Machines#1989, issuecomment-7651615382 (12:31:17Z, Matěj's message at 12:29:47Z); Lazurio/lazurio-app-v2#45. Its conditions: this fix in `Lazurio/lazurio-app-v2` only (not legacy Alpha `Lazurio/lazurio-app#332`), `go.sum` verified against Go's checksum database (`go mod verify`), and Pablo's review of the full diff of `golang.org/x/net` `v0.62.0` → `v0.64.0`. It sets no rule for other fixes.
   - **A security advisory that fails a required check while its fix is younger than seven days** takes one of two narrow paths. Anything else waits. The required checks that read advisories are Rust's `cargo-deny` (`helpers/device`, the RustSec database) and Go's `govulncheck` (`helpers/tailnet`). The npm packages have none. Decided on 2026-12-08 by Matěj, around 22:05Z in a chat with Buddy, passed on word for word by Buddy to the Lazurio App coordinator (a7a51cd4) at 22:09Z: „Bezpečnostní záplaty v Lazurio App: hlášení, které v aplikaci není dosažitelné, smí být s doloženým rozborem dočasně ignorované, dokud oprava nedosáhne sedmi dnů; dosažitelnou zranitelnost smí dřív opravit jen záplata téhož vydavatele, na mé slovo v konkrétním PR a po Pablově posudku celého rozdílu. Ano.“ (Lazurio/lazurio-app#254). The steps below are how each path is done.
     - **The advisory cannot be reached in the app:** only Rust needs this path, because `govulncheck` fails only when the app's code reaches the vulnerable function. The pull request shows why the advisory cannot be reached. For example, the affected feature is off (`cargo tree -e features`), or the affected type or call is unused in the source of the pinned version. The advisory's ID is then ignored with that reason in `helpers/device/deny.toml` (`[advisories] ignore`), naming the day the fix reaches seven days. The pinned version stays and nothing new is installed. The pull request that moves to the fix after the seven days removes the entry in the same commit.
     - **The advisory can be reached:** only a patch release of the same publisher may fix it earlier, on Matěj's word for that one pull request and after Pablo's review of the full diff. This path is for crates only. For a Go module neither the proxy nor the checksum database names who published a version, so its fix waits the seven days.
       - Matěj's word: the author sends the Lazurio App coordinator, in its hub issue (now HumanAndMachine-ai/Machines#1870), the analysis of the advisory and a ready sentence for Matěj about that one pull request. The coordinator passes it to Buddy, and the pull request quotes Matěj's answer word for word with its source.
       - The same publisher: crates.io's `published_by` names the same account as for the pinned version, and the checksum in `Cargo.lock` is crates.io's.
       - One package: a patch release of the same line, and `Cargo.lock` changes for that crate only.
       - The full diff: before anything is pushed (CI builds and tests the pull request, so a build script would already run there), the author diffs the full contents of the old and the new package, manifest and build scripts included, and puts the diff in the pull request. Pablo reviews it with the pull request on its exact head.
     - Each such pull request names the advisory, both versions, the release's time and the day it reaches seven days. Nothing of it stays in the configuration after that day.
   - GitHub Actions are pinned to commits.
6. **Licenses.** The repository is under the Elastic License 2.0, like Lazurio Platform and Lazurio Agent Desktop. Code taken from T3 Code keeps its MIT license and notice ([THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).
7. **CI.**
   - Linux runs on every pull request: format, lint, types, knip, tests, the protocol, Go, Rust and end-to-end with the operating system's sandbox, plus packaging and fuses.
   - macOS and Windows build, run end-to-end and check the fuses when a pull request changes the app, the helpers, the protocol or their tools, and before every release.

## Deviations from the fork, and why

- **Type checks run the stable TypeScript 7.0.2 (`effect-tsgo tsc@7.0.2`), not the fork's `tsrs`,** which is a TypeScript 7.1 beta. Both run the same Effect language service. This repository moves to `tsrs` when it leaves beta.
- **The lint is stricter.** Correctness and suspicious rules are errors, and `any` and non-null assertions are refused. Code that passes here also passes the fork's lint, but not the other way round. Vendored code is exempt from the stricter rules.
- **Import boundaries are enforced:**
  - the local windows import neither Electron nor Node;
  - the main process imports no React;
  - Electron's renderer IPC lives only in the preload.

## Deviations from Lazurio's stack profiles (F69), and why

F69 pins Bun, Biome, TypeScript and Zod for Modules, which Lazurio runs with its pinned Bun. It postponed Vite+ only because Vite+ runs on Node. An Electron app runs on Electron's own Node, so that reason does not apply here. Following F69 would mean rewriting every package into Effect Schema, oxlint and vitest when it moves to GEN5. F69 itself is unchanged.

## Alternatives considered

| Alternative                                   | Why not                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tauri, continuing Lazurio Agent Desktop       | Tauri 2.12.5 gives a web view a proxy only on macOS 14+ and without a password (wry's proxy is host and port), and several web views in one window only behind `unstable`. A proxy without a password would let any local process or user enter the tailnet as the person. GEN5 would also mean a change of runtime. |
| Lazurio's stack profile F69 (Bun, Biome, Zod) | A rewrite of every package on the way to GEN5 (above).                                                                                                                                                                                                                                                               |
| JSON-RPC with JSON Schema between processes   | Readable on the wire, but three code generators and weaker checks of backward compatibility.                                                                                                                                                                                                                         |
| MIT for the repository                        | Moving code into the MIT fork would carry no license seam, but the app's own code, including the Device's capabilities, would be free for anyone to take.                                                                                                                                                            |

## Verification (2026-11-14, Linux x64)

- **`pnpm check`** ran:
  - no JavaScript;
  - format;
  - lint (0 errors, 187 rules);
  - types in 5 packages;
  - knip;
  - `buf lint`;
  - tests: 1 framing, 6 navigation and 196 for the vendored lint rules.
- **Go:** `go vet` and `go test -race` passed. **Rust:** `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` (3 tests) passed.
- **End-to-end (6 tests):**
  - both helpers pass their handshake;
  - the local window has the bridge and no Node;
  - a remote page has no bridge, no Node and no Electron, opens no window, gets no permission, cannot navigate away, cannot load a foreign page into a frame even directly, and hands the web to the system's browser.
  - On the developer's Linux machine these ran with Electron's isolation but without Chromium's operating system sandbox (Playwright adds `--no-sandbox` on Linux). CI turns that sandbox on.
- **Packaging:** `electron-builder --dir` for Linux put both helpers in `resources/helpers`, and `check:fuses` read all seven fuses in their safe state. The packaged app started both helpers.
- **Review found two gaps,** both closed with tests: subframes were not guarded, because `will-navigate` covers only the main frame (the new end-to-end case fails without the fix), and HTTP addresses with credentials went to the system's browser.
- **The tests found a real defect** before it shipped: the main process compared URL origins, which Node gives as `"null"` for a custom scheme, and so refused the app's own window.
- **Not yet verified:** macOS and Windows, which the first CI run covers; signing; updates.
