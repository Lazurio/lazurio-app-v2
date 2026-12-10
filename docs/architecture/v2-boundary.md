# Unified Lazurio App — Two-Repo Architecture & Boundary (`Lazurio/lazurio-app-v2`)

This document states the binding architectural boundary for **`Lazurio/lazurio-app-v2`** under decisions `0200`, `0241`, `0248`, and `0252` in `Lazurio/LazurioPlatform:docs/decision-register.md`.

## 1. Repository Ownership (`Option 1`)

| Layer                                                                                                                                                                                                                                  | Owning Repository                           | Boundary & Invariants                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Electron main process, `AuthClient`, `Tailnet` (`helpers/tailnet`), `DeviceService` (`helpers/device`), `NativeChat*` transport/session/catalog, isolated Chromium right panel, installers, signing, notarization, fuses, release feed | `Lazurio/lazurio-app-v2`                    | Keeps `appId: io.lazurio.app` so macOS Accessibility / Screen Recording permissions and Keychain entries carry over. Hard **`Local environment: OFF` by construction**: never bundles or loads `t3code/apps/desktop` local backend spawners, `LoopbackTunnel`, or `BrowserImport`. |
| Thin fork of T3 Code: Environment Chat (`apps/server`, `apps/web`), Chat renderer & narrow client-runtime bridge, mobile app (`apps/mobile-nitro`)                                                                                     | `Lazurio/t3code` (`→ Lazurio/lazurio-chat`) | Stays a thin fork against upstream T3 Code with minimal overlay budget. `Lazurio/lazurio-app-v2` consumes pinned renderer/contract artifacts rather than duplicating T3 Code source.                                                                                               |
| Frozen legacy web-wrapper (`Lazurio App (Alpha)`)                                                                                                                                                                                      | `Lazurio/lazurio-app`                       | Critical pilot maintenance only; tab-strip web-wrapper UI is frozen and full-browser Alpha direction is deprecated.                                                                                                                                                                |

## 2. Session & Trust Isolation

1. **Dedicated Electron partitions:**
   - `persist:lazurio-chat`: Native Chat view with its own minimal `chat-preload.ts` bridge; every IPC handler verifies sender `webContents.id` and frame strictly.
   - `persist:lazurio-remote` / per-Environment right-panel partitions: Launchpad, MausBot, and Module applications, isolated from DEV `PreviewTunnel` origins and from temporary ephemeral in-memory service views.
   - Public internet right-panel partition: socket-level isolated with zero `tsnet` access, zero tailnet DNS resolution, and zero Lazurio cookies.
2. **Main-process secret custody:** Refresh tokens, single-scope pairing tokens (`lazurio-native-chat-pairing`), DPoP private keys, tailnet node keys, and Device keys stay exclusively in the main process / OS keystore — never exposed to any renderer or web view.
3. **Authoritative Environment resolution:** Never construct `t3code.<env>` from a string template; resolve Environment origins from Lazurio Auth's Environment directory, validate TLS hostname and exact origin, and bind credentials to that exact Environment identity.

## 3. Helper-Backed Tailnet Transport & `0252` Revocation

- All four native chat hops — (1) `POST /.lazurio/native/chat/pairing`, (2) T3 bootstrap/DPoP exchange, (3) WS ticket issuance, and (4) Chat WebSocket upgrade — run exclusively through the helper-backed tailnet transport (`NativeChatTransport`), with TLS hostname verification ON, zero cookies, zero `Origin` on pairing, redirects rejected, URL query secrets redacted from logs (`LogFile`), and zero direct-network fallback.
- Server-side revocation within `<= 300 s` (`0252`) is enforced by Lazurio Auth leases and target Environment revocation (`t3 auth session revoke`). Client-side `<8h` silent re-pairing (`NativeChatSession`) uses serialized, generation-checked credential swaps with explicit revocation of the superseded server session and hard fail-closed teardown on `401`/`403`/`409` or sign-out.

## 4. Transitional Scaffolding Rule

The initial seed of `Lazurio/lazurio-app-v2` preserves full Git history from `Lazurio/lazurio-app` so `helpers/tailnet`, `helpers/device`, `proto/`, `AuthClient`, `Tailnet`, `DeviceService`, `Updates`, and Wave 4 `NativeChat*` retain full provenance and green CI from commit 1. Legacy web-wrapper tab UI files (`Tabs.ts`, `TabStrip.tsx`, `Waiting.tsx`) are transitional scaffolding scheduled for removal as the unified Chat + right-panel shell replaces the main window host; do not add new Alpha web-wrapper features to them.
