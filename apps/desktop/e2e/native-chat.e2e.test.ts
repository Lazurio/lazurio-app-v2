// End-to-end: proves Native Chat is completely inert when LAZURIO_APP_NATIVE_CHAT is off
// (default), and when enabled serves the pinned Lazurio/t3code Chat UI bundle strictly inside
// an isolated per-verified-account partition (`persist:lazurio-chat-account-v1-*`, never the
// legacy shared `persist:lazurio-chat`) with narrow 3-channel window.lazurioDesktopHost (Varianta
// C+), pinned 4-hash script CSP (no script unsafe-inline, connect-src 'self' lazurio-app:), Local
// environment OFF, fail-closed connection catalog, zero external requests, and zero IndexedDB.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test checks userData and chat-bundle.lock.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves app and lockfile paths.
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth } from "./fake-auth.ts";
import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const createdApps: Array<ElectronApplication> = [];
const createdDirs: Array<string> = [];

afterAll(async () => {
  for (const app of createdApps) {
    await app.close().catch(() => {});
  }
  for (const dir of createdDirs) {
    removeUserData(dir);
  }
});

describe("Native Chat feature flag and isolated real Chat UI bundle (E2E)", () => {
  it("leaves partitions, preload, IPC, and startup completely unchanged when LAZURIO_APP_NATIVE_CHAT is off", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["LAZURIO_APP_NATIVE_CHAT"];
    delete env["ELECTRON_RUN_AS_NODE"];
    const app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: { ...env, LAZURIO_APP_E2E: "true", LAZURIO_APP_E2E_USER_DATA: userData },
    });
    createdApps.push(app);
    const column = await columnPage(app);

    // Main shell preload never exposes window.lazurioChat or window.lazurioDesktopHost.
    const shellGlobals = await column.evaluate(() => ({
      hasChatBridge: "lazurioChat" in window,
      hasDesktopHost: "lazurioDesktopHost" in window,
    }));
    assert.isFalse(shellGlobals.hasChatBridge);
    assert.isFalse(shellGlobals.hasDesktopHost);

    // No persist:lazurio-chat webContents (checked without calling fromPartition, which would create
    // the partition folder), zero lazurio:chat-* IPC handlers, no Chat menu item, and no partition.
    const mainCheck = await app.evaluate(({ ipcMain, Menu, webContents }) => {
      const allContents = webContents.getAllWebContents();
      const hasChatPartitionContents = allContents.some((wc) => {
        const storage = wc.session.getStoragePath();
        return (
          typeof storage === "string" && storage.replaceAll("\\", "/").includes("/lazurio-chat")
        );
      });
      const handlers = [
        ...((
          ipcMain as unknown as { readonly _invokeHandlers?: ReadonlyMap<string, unknown> }
        )._invokeHandlers?.keys() ?? []),
      ];
      const menuLabels: Array<string> = [];
      const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
        for (const item of items) {
          if (item.label !== "") menuLabels.push(item.label);
          if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
        }
      };
      const appMenu = Menu.getApplicationMenu();
      if (appMenu !== null) walk(appMenu.items);
      return {
        hasChatPartitionContents,
        chatHandlers: handlers.filter((channel) => channel.startsWith("lazurio:chat-")),
        chatMenuLabels: menuLabels.filter((label) => /chat/iu.test(label)),
      };
    });
    assert.isFalse(mainCheck.hasChatPartitionContents);
    assert.deepStrictEqual(mainCheck.chatHandlers, []);
    assert.deepStrictEqual(mainCheck.chatMenuLabels, []);

    const partitionsDir = NodePath.join(userData, "Partitions");
    const chatPartitionDirs = NodeFS.existsSync(partitionsDir)
      ? NodeFS.readdirSync(partitionsDir).filter((name) => name.startsWith("lazurio-chat"))
      : [];
    assert.deepStrictEqual(chatPartitionDirs, []);

    await app.close();
  });

  it("loads the pinned Lazurio Chat bundle strictly inside the verified per-account partition with 3-channel host, pinned script-hash CSP, Local environment OFF, and zero external egress", async () => {
    const lockPath = NodePath.resolve(import.meta.dirname, "..", "chat-bundle.lock");
    const lock = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as {
      readonly bridgeContract: string;
      readonly inlineScriptHashes: ReadonlyArray<string>;
    };

    const auth = await startFakeAuth();
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    try {
      const app = await _electron.launch({
        // Launch WITHOUT --show-native-chat so we install all webRequest, console, and pre-script
        // CDP CSP observers BEFORE the very first Chat navigation on a fresh profile.
        args: [NodePath.resolve(import.meta.dirname, "..")],
        chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
        env: {
          ...env,
          LAZURIO_APP_E2E: "true",
          LAZURIO_APP_E2E_USER_DATA: userData,
          LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
          LAZURIO_APP_NATIVE_CHAT: "true",
          // Hermetic Environment record as Lazurio Auth's read would describe it.
          LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
            {
              id: "00000000-0000-4000-8000-0000000e0001",
              kind: "work",
              baseHost: "env-work-01.example.lazurio.io",
              apps: ["launchpad", "t3code"],
              state: "active",
            },
          ]),
        },
      });
      createdApps.push(app);
      const column = await columnPage(app);
      const chatPartition = await auth.signIn(app);

      // Main shell column still never sees window.lazurioChat or window.lazurioDesktopHost.
      const shellGlobals = await column.evaluate(() => ({
        hasChatBridge: "lazurioChat" in window,
        hasDesktopHost: "lazurioDesktopHost" in window,
      }));
      assert.isFalse(shellGlobals.hasChatBridge);
      assert.isFalse(shellGlobals.hasDesktopHost);

      // Write a tiny test-only session preload inside the temporary userData directory so
      // securitypolicyviolation is armed in the verified account's Chat partition BEFORE the very
      // first script of the initial fresh-profile boot (zero production changes, zero reload).
      const cspProbePath = NodePath.join(userData, "e2e-csp-probe.cjs");
      NodeFS.writeFileSync(
        cspProbePath,
        [
          'window.addEventListener("securitypolicyviolation", (event) => {',
          '  console.error("E2E_CSP_VIOLATION:" + event.effectiveDirective + ":" + event.blockedURI);',
          "}, true);",
          'document.addEventListener("readystatechange", () => {',
          "  if (document.documentElement) {",
          '    document.documentElement.dataset.e2eCspProbeArmed = "true";',
          "  }",
          "});",
        ].join("\n"),
        "utf8",
      );

      // Instrument the verified per-account partition BEFORE opening Chat for the very first time
      // on a fresh profile, then trigger the real Chat menu item and observe initial boot from byte 0.
      const verification = await app.evaluate(
        async (
          { app: electronApp, BaseWindow, Menu, session, webContents },
          [probePath, partition],
        ) => {
          const chatSession = session.fromPartition(partition);
          const remoteSession = session.fromPartition("persist:lazurio-remote");
          const defaultSession = session.defaultSession;

          const existingBeforeOpen = webContents
            .getAllWebContents()
            .filter((wc) => !wc.isDestroyed() && wc.session === chatSession).length;

          const probeId = chatSession.registerPreloadScript({
            type: "frame",
            filePath: probePath,
          });

          const externalRequests: Array<string> = [];
          const consoleErrors: Array<{ readonly message: string; readonly sourceId: string }> = [];
          const cspViolations: Array<string> = [];
          let documentCspHeader = "";

          let resolveChatCreated!: (contents: Electron.WebContents) => void;
          const chatCreated = new Promise<Electron.WebContents>((resolve) => {
            resolveChatCreated = resolve;
          });
          let resolveFirstLoad!: () => void;
          const firstLoad = new Promise<void>((resolve) => {
            resolveFirstLoad = resolve;
          });

          chatSession.webRequest.onBeforeRequest((details, callback) => {
            if (
              !details.url.startsWith("lazurio-app://") &&
              !details.url.startsWith("data:") &&
              !details.url.startsWith("blob:")
            ) {
              externalRequests.push(details.url);
            }
            callback({});
          });

          chatSession.webRequest.onHeadersReceived((details, callback) => {
            if (
              details.resourceType === "mainFrame" &&
              details.url.startsWith("lazurio-app://shell/")
            ) {
              const headers = details.responseHeaders ?? {};
              const key = Object.keys(headers).find(
                (k) => k.toLowerCase() === "content-security-policy",
              );
              documentCspHeader = key !== undefined ? (headers[key]?.[0] ?? "") : "";
            }
            callback({});
          });

          const onCreated = (_event: Electron.Event, contents: Electron.WebContents) => {
            if (contents.isDestroyed() || contents.session !== chatSession) return;
            electronApp.off("web-contents-created", onCreated);
            contents.on("console-message", (details) => {
              if (details.message.startsWith("E2E_CSP_VIOLATION:")) {
                cspViolations.push(details.message.slice("E2E_CSP_VIOLATION:".length));
                return;
              }
              if (details.level === "error") {
                consoleErrors.push({ message: details.message, sourceId: details.sourceId });
              }
            });
            contents.once("did-finish-load", () => resolveFirstLoad());
            resolveChatCreated(contents);
          };
          electronApp.on("web-contents-created", onCreated);

          // Find and click the real application menu item that opens the Native Chat window.
          let chatMenuItem: Electron.MenuItem | undefined;
          const menuLabels: Array<string> = [];
          const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
            for (const item of items) {
              if (item.label !== "") {
                menuLabels.push(item.label);
                if (chatMenuItem === undefined && /chat/iu.test(item.label)) {
                  chatMenuItem = item;
                }
              }
              if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
            }
          };
          const appMenu = Menu.getApplicationMenu();
          if (appMenu !== null) walk(appMenu.items);
          if (chatMenuItem === undefined) {
            throw new Error("Expected Native Chat menu item when LAZURIO_APP_NATIVE_CHAT=true");
          }
          chatMenuItem.click();

          const chatContents = await chatCreated;
          try {
            await firstLoad;
          } finally {
            chatSession.unregisterPreloadScript(probeId);
          }

          const bootState = (await chatContents.executeJavaScript(
            `(async () => {
            const waitFor = async (fn, ms = 10000) => {
              const start = performance.now();
              while (performance.now() - start < ms) {
                const value = fn();
                if (value) return value;
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              return null;
            };
            // Wait until React replaces #boot-shell inside #root (or #boot-error appears).
            await waitFor(() => {
              const root = document.getElementById("root");
              if (!root) return false;
              return document.getElementById("boot-error") !== null || document.getElementById("boot-shell") === null;
            });

            const host = window.lazurioDesktopHost;
            const bridge = window.desktopBridge;
            const catalogRead = bridge ? await bridge.getConnectionCatalog() : "no-bridge";
            const catalogWrite = bridge ? await bridge.setConnectionCatalog("{}") : "no-bridge";
            const settingsRead = bridge ? await bridge.getClientSettings() : "no-bridge";
            const openExternalRefused = bridge
              ? await bridge.openExternal("file:///etc/passwd")
              : "no-bridge";

            // Verify IndexedDB t3code:connection-runtime has zero stored catalog documents.
            const catalogDocsInIdb = await new Promise((resolve) => {
              const req = indexedDB.open("t3code:connection-runtime");
              req.onerror = () => resolve(-1);
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("catalog")) {
                  db.close();
                  resolve(0);
                  return;
                }
                const tx = db.transaction("catalog", "readonly");
                const countReq = tx.objectStore("catalog").count();
                countReq.onsuccess = () => {
                  db.close();
                  resolve(countReq.result);
                };
                countReq.onerror = () => {
                  db.close();
                  resolve(-1);
                };
              };
            });

            return {
              url: window.location.href,
              title: document.title,
              hasLazurio: typeof window.lazurio !== "undefined",
              hasLazurioChat: typeof window.lazurioChat !== "undefined",
              hasDesktopHost: typeof host === "object" && host !== null,
              hostContractVersion: host?.contractVersion ?? null,
              hostFrozen: host ? Object.isFrozen(host) : false,
              hasDesktopBridge: typeof bridge === "object" && bridge !== null,
              localEnvironmentEnabled: bridge?.getLocalEnvironmentEnabled?.() ?? null,
              localBootstraps: bridge?.getLocalEnvironmentBootstraps?.() ?? null,
              hasLocalSetter: typeof bridge?.setLocalEnvironmentEnabled !== "undefined",
              hasPreviewBridge: typeof bridge?.preview !== "undefined",
              catalogRead,
              catalogWrite,
              settingsRead,
              openExternalRefused,
              hasBootError: document.getElementById("boot-error") !== null,
              hasBootShell: document.getElementById("boot-shell") !== null,
              rootChildCount: document.getElementById("root")?.childElementCount ?? 0,
              bodyTextSample: (document.body.textContent ?? "").slice(0, 400),
              cspProbeArmed: document.documentElement.dataset.e2eCspProbeArmed === "true",
              catalogDocsInIdb,
            };
          })()`,
          )) as {
            url: string;
            title: string;
            hasLazurio: boolean;
            hasLazurioChat: boolean;
            hasDesktopHost: boolean;
            hostContractVersion: string | null;
            hostFrozen: boolean;
            hasDesktopBridge: boolean;
            localEnvironmentEnabled: boolean | null;
            localBootstraps: ReadonlyArray<unknown> | null;
            hasLocalSetter: boolean;
            hasPreviewBridge: boolean;
            catalogRead: unknown;
            catalogWrite: unknown;
            settingsRead: unknown;
            openExternalRefused: unknown;
            hasBootError: boolean;
            hasBootShell: boolean;
            rootChildCount: number;
            bodyTextSample: string;
            cspProbeArmed: boolean;
            catalogDocsInIdb: number;
          };

          // Check layout across wide (1100px) and narrow (390px) window widths.
          const win = BaseWindow.getAllWindows().find((candidate) =>
            candidate.contentView.children.some(
              (child) => "webContents" in child && child.webContents === chatContents,
            ),
          );
          const layoutChecks: Array<{ width: number; overflow: boolean }> = [];
          for (const width of [1100, 390]) {
            if (win !== undefined) win.setContentSize(width, 720);
            const overflow = (await chatContents.executeJavaScript(
              `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
              resolve(document.documentElement.scrollWidth > window.innerWidth);
            })))`,
            )) as boolean;
            layoutChecks.push({ width, overflow });
          }

          const chatPath = chatSession.getStoragePath();
          const remotePath = remoteSession.getStoragePath();
          const defaultPath = defaultSession.getStoragePath();
          const nonChatInChatPartition = webContents
            .getAllWebContents()
            .filter((wc) => wc !== chatContents)
            .some((wc) => wc.session === chatSession);

          return {
            existingBeforeOpen,
            distinctFromRemote: chatSession !== remoteSession && chatPath !== remotePath,
            distinctFromDefault: chatSession !== defaultSession && chatPath !== defaultPath,
            chatPathMatchesAccount:
              typeof chatPath === "string" &&
              chatPath.replaceAll("\\", "/").endsWith(`/${partition.replace("persist:", "")}`),
            nonChatInChatPartition,
            hasChatMenuItem: menuLabels.some((label) => /chat/iu.test(label)),
            documentCspHeader,
            externalRequests,
            consoleErrors,
            cspViolations,
            bootState,
            layoutChecks,
          };
        },
        [cspProbePath, chatPartition] as const,
      );

      // First-run proof: zero Chat webContents existed before our observers were installed.
      assert.strictEqual(verification.existingBeforeOpen, 0);

      // Partition isolation (verified per-account partition; legacy shared folder never created).
      assert.isTrue(verification.distinctFromRemote);
      assert.isTrue(verification.distinctFromDefault);
      assert.isTrue(verification.chatPathMatchesAccount);
      assert.isFalse(verification.nonChatInChatPartition);
      assert.isTrue(verification.hasChatMenuItem);
      assert.isFalse(NodeFS.existsSync(NodePath.join(userData, "Partitions", "lazurio-chat")));

      // Preload boundary (Varianta C+: narrow 3-channel lazurioDesktopHost, no lazurio / lazurioChat).
      assert.isFalse(verification.bootState.hasLazurio);
      assert.isFalse(verification.bootState.hasLazurioChat);
      assert.isTrue(verification.bootState.hasDesktopHost);
      assert.isTrue(verification.bootState.hostFrozen);
      assert.strictEqual(verification.bootState.hostContractVersion, lock.bridgeContract);

      // Remote-only DesktopBridge invariants (Local environment OFF, fail-closed catalog).
      assert.isTrue(verification.bootState.hasDesktopBridge);
      assert.strictEqual(verification.bootState.localEnvironmentEnabled, false);
      assert.deepStrictEqual(verification.bootState.localBootstraps, []);
      assert.isFalse(verification.bootState.hasLocalSetter);
      assert.isFalse(verification.bootState.hasPreviewBridge);
      assert.strictEqual(verification.bootState.catalogRead, null);
      assert.strictEqual(verification.bootState.catalogWrite, false);
      assert.strictEqual(verification.bootState.settingsRead, null);
      assert.strictEqual(verification.bootState.openExternalRefused, false);

      // Real Chat UI mounted cleanly with Lazurio Chat title and hash routing.
      assert.isFalse(
        verification.bootState.hasBootError,
        `unexpected boot error: ${verification.bootState.bodyTextSample}`,
      );
      assert.isFalse(
        verification.bootState.hasBootShell,
        `Chat UI stuck on boot shell; errors=${JSON.stringify(verification.consoleErrors)}`,
      );
      assert.isAbove(verification.bootState.rootChildCount, 0);
      assert.match(verification.bootState.title, /^Lazurio Chat\b/u);
      assert.isTrue(
        verification.bootState.url.startsWith("lazurio-app://shell/index.html"),
        `expected hash-routed lazurio-app://shell/index.html URL, got ${verification.bootState.url}`,
      );

      // CSP header enforcement: 4 pinned inline script hashes, no script unsafe-inline, lazurio-app: in connect-src only.
      for (const hash of lock.inlineScriptHashes) {
        assert.include(verification.documentCspHeader, `'${hash}'`);
      }
      assert.notInclude(verification.documentCspHeader, "script-src 'self' 'unsafe-inline'");
      assert.notInclude(verification.documentCspHeader, "script-src 'self' lazurio-app:");
      assert.include(verification.documentCspHeader, "connect-src 'self' lazurio-app:");
      assert.include(verification.documentCspHeader, "frame-ancestors 'none'");
      assert.isTrue(verification.bootState.cspProbeArmed);
      assert.deepStrictEqual(verification.cspViolations, []);
      assert.deepStrictEqual(verification.consoleErrors, []);

      // Zero external network egress and zero IndexedDB catalog documents.
      assert.deepStrictEqual(verification.externalRequests, []);
      assert.strictEqual(verification.bootState.catalogDocsInIdb, 0);

      // Responsive layout check without horizontal overflow.
      for (const check of verification.layoutChecks) {
        assert.isFalse(check.overflow, `horizontal overflow at ${check.width}px`);
      }

      await app.close();
    } finally {
      await auth.close();
    }
  });
});
