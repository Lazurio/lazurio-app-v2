# Local Overview development renderer

Build only the renderer from the repository root with the pinned tools and dependencies.

```sh
pnpm --filter @lazurio/app-desktop exec vp test run src/main/preview src/ui/preview
pnpm --filter @lazurio/app-desktop exec vp build --config vite.preview.config.ts
```

The output goes to `apps/desktop/dist/preview/`. It stays outside the normal UI, Electron entry and packaging inputs. The build checks its module graph and asset names. The page has a restrictive CSP, including `connect-src 'none'`. No server, account, agent or device is needed for the unit tests. Do not start the desktop app to try this renderer.

## What to check

In an offline renderer test, supply the built HTML, stylesheet and script from memory. Refuse all other requests. Check the following at 390 × 420 and 1280 × 800 in light and dark mode.

1. With Czech or English selected, open Finance. The first invoice is FV-103. Change the fictional Organization and Environment. The detail closes and the second invoice is FV-204.
2. Open the sample MausBot result and return to the overview. Switch languages. The selection stays local. Reloading resets it.
3. Open help with the keyboard. The existing Bubble component should take focus. Escape returns focus to the help button. The document handles its size locally.
4. Check for zero navigation, new windows, unexpected requests and calls to a native bridge.

The Overview tools are page controls. The real UnifiedTopBar is in a separate view at `lazurio-app://shell/index.html?view=unified-topbar` and needs the existing local preload. With neither Chat nor a remote page, UnifiedLayout gives the local view the full window. A genuine agent, network/sign-in or update label reserves the top 46 px. The quiet preview has no such label. The bar is hidden, the native Environment switcher and panel toggle are absent, and no made-up status or bridge is supplied. The artificial positive label case exercises layout only.

## Why native startup is blocked

There is no executable target or launch switch here. The normal entry selects a shared profile and starts services. The trial packaging settings do not preserve all required protections. Neither is an acceptable fallback.

- [Electron's early initialization](https://github.com/electron/electron/blob/7436db97ffc521bcd98707eaa3e057c2b5bb0423/shell/app/electron_main_delegate.cc#L250-L260) can touch a redirected profile before application JavaScript executes. Enforce validation in the only executable entry before handing control to Electron, or prove equivalent OS enforcement. A separate TypeScript launcher leaves direct invocation possible. Reject untrusted arguments, inherited overrides, alternate entry points, path aliases and ownership changes. Recheck all paths before taking a lock in the selected container.
- Keep a distinct bundle identifier, [bundle name](https://github.com/electron/electron/blob/7436db97ffc521bcd98707eaa3e057c2b5bb0423/shell/common/application_info_mac.mm#L17-L31) and matching internal product name. Verify the resulting [Keychain service and account](https://github.com/electron/electron/blob/7436db97ffc521bcd98707eaa3e057c2b5bb0423/shell/browser/electron_browser_main_parts.cc#L646-L691). A bundle ID alone does not separate Safe Storage. Keep encryption enabled.
- Independently verify expected signer, nested signatures, hardened runtime, library validation, fuses, sandbox and denial of network access across every process. Exclude application helpers, updater, sign-in, protocol registration, login items and telemetry from the artifact. Inventory necessary Chromium subprocesses separately.
- Before any document loads, retain the normal sender and navigation checks, use the no-handoff observer and install the restrictive session policy last on every dedicated session. Deny child windows. Verify no later handler replaces these checks. Renderer filters alone cannot exclude native connections.
- In an isolated test environment, check both start orders with disposable profiles, a second instance, restart, direct invocation and failure paths. Trace file, Keychain and network attempts from process creation through exit without contacting live destinations.

The tests use invented observations. They check consistency and refusal cases only. They cannot establish who signed an artifact, detect filesystem aliases, prove process isolation or authorize execution. The session adapters are exercised with test doubles. No application entry installs them yet.

## Relationship to Native Chat

The fictional Overview, page controls, and local request allowlist are test fixtures. They cannot serve as the Chat renderer or its permission policy. In particular, both local views and Chat use the same entry URL in different sessions. Matching the URL does not identify a trusted Chat sender.

The host isolation requirements apply independently of the selected renderer. For Native Chat, retain the pinned renderer, separate `persist:lazurio-chat` partition, Chat preload, sender checks, integrity verification and Chat-specific CSP. The existing session manager also requires authentication, a sealed keystore and transport. None of those flows are wired into the offline fixture. The synthetic checks are reusable for host testing only and cannot enable Chat.
