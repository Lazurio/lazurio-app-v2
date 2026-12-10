// End-to-end: proves Native Chat is completely inert when LAZURIO_APP_NATIVE_CHAT is off
// (default), and when enabled serves the pinned Lazurio/t3code Chat UI bundle strictly inside
// isolated persist:lazurio-chat with zero-IPC window.lazurioDesktopHost (Varianta M), pinned
// 4-hash script CSP (no script unsafe-inline, connect-src 'self'), Local environment OFF,
// fail-closed connection catalog, zero external requests, and zero IndexedDB catalog fallback.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test checks userData and chat-bundle.lock.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves app and lockfile paths.
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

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
          typeof storage === "string" && storage.replaceAll("\\", "/").endsWith("/lazurio-chat")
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

    const chatPartitionDir = NodePath.join(userData, "Partitions", "lazurio-chat");
    assert.isFalse(NodeFS.existsSync(chatPartitionDir));

    await app.close();
  });

  it("loads the pinned Lazurio Chat bundle strictly inside persist:lazurio-chat with zero-IPC host, pinned script-hash CSP, Local environment OFF, and zero external egress", async () => {
    const lockPath = NodePath.resolve(import.meta.dirname, "..", "chat-bundle.lock");
    const lock = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as {
      readonly bridgeContract: string;
      readonly inlineScriptHashes: ReadonlyArray<string>;
    };

    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    const app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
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

    // Main shell column still never sees window.lazurioChat or window.lazurioDesktopHost.
    const shellGlobals = await column.evaluate(() => ({
      hasChatBridge: "lazurioChat" in window,
      hasDesktopHost: "lazurioDesktopHost" in window,
    }));
    assert.isFalse(shellGlobals.hasChatBridge);
    assert.isFalse(shellGlobals.hasDesktopHost);

    // Wait for the isolated persist:lazurio-chat WebContents to finish booting the real Chat bundle.
    const verification = await app.evaluate(
      async ({ app: electronApp, BaseWindow, Menu, session, webContents }) => {
        const chatSession = session.fromPartition("persist:lazurio-chat");
        const remoteSession = session.fromPartition("persist:lazurio-remote");
        const defaultSession = session.defaultSession;

        const externalRequests: Array<string> = [];
        chatSession.webRequest.onBeforeRequest((details, callback) => {
          if (
            !details.url.startsWith("lazurio-app://shell/") &&
            !details.url.startsWith("data:") &&
            !details.url.startsWith("blob:")
          ) {
            externalRequests.push(details.url);
          }
          callback({});
        });

        const existingChatContents = webContents
          .getAllWebContents()
          .find((wc) => !wc.isDestroyed() && wc.session === chatSession);
        const chatContents =
          existingChatContents ??
          (await new Promise<Electron.WebContents>((resolve) => {
            const onCreated = (_event: Electron.Event, contents: Electron.WebContents) => {
              if (!contents.isDestroyed() && contents.session === chatSession) {
                electronApp.off("web-contents-created", onCreated);
                resolve(contents);
              }
            };
            electronApp.on("web-contents-created", onCreated);
          }));

        // Wait for the initial boot navigation to settle before attaching CDP + reloading so we
        // observe a full clean reload from byte 0 without aborting an in-flight navigation (-3).
        if (chatContents.isLoading()) {
          await new Promise<void>((resolve) => {
            chatContents.once("did-finish-load", () => resolve());
          });
        }

        // Capture EVERY console error (with sourceId) and EVERY securitypolicyviolation before any
        // page script runs (via CDP Page.addScriptToEvaluateOnNewDocument).
        const consoleErrors: Array<{ readonly message: string; readonly sourceId: string }> = [];
        chatContents.on("console-message", (details) => {
          if (details.level === "error") {
            consoleErrors.push({ message: details.message, sourceId: details.sourceId });
          }
        });

        let documentCspHeader = "";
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

        chatContents.debugger.attach("1.3");
        try {
          await chatContents.debugger.sendCommand("Page.enable");
          await chatContents.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
            source: `(() => {
              const list = [];
              globalThis.__e2eCspViolations = list;
              document.addEventListener("securitypolicyviolation", (event) => {
                list.push(event.effectiveDirective + ":" + event.blockedURI);
              });
            })();`,
          });

          const loaded = new Promise<void>((resolve) => {
            chatContents.once("did-finish-load", () => resolve());
          });
          chatContents.reloadIgnoringCache();
          await loaded;
        } finally {
          if (chatContents.debugger.isAttached()) chatContents.debugger.detach();
        }

        const bootState = (await chatContents.executeJavaScript(
          `(async () => {
          const cspViolations = Array.isArray(globalThis.__e2eCspViolations)
            ? globalThis.__e2eCspViolations
            : ["missing-pre-script-listener"];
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
          const openExternal = bridge ? await bridge.openExternal("https://example.com") : "no-bridge";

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
            openExternal,
            hasBootError: document.getElementById("boot-error") !== null,
            hasBootShell: document.getElementById("boot-shell") !== null,
            rootChildCount: document.getElementById("root")?.childElementCount ?? 0,
            bodyTextSample: (document.body.textContent ?? "").slice(0, 400),
            cspViolations,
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
          openExternal: unknown;
          hasBootError: boolean;
          hasBootShell: boolean;
          rootChildCount: number;
          bodyTextSample: string;
          cspViolations: ReadonlyArray<string>;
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
          distinctFromRemote: chatSession !== remoteSession && chatPath !== remotePath,
          distinctFromDefault: chatSession !== defaultSession && chatPath !== defaultPath,
          chatPathEndsWithChat:
            typeof chatPath === "string" &&
            chatPath.replaceAll("\\", "/").endsWith("/lazurio-chat"),
          nonChatInChatPartition,
          hasChatMenuItem: menuLabels.some((label) => /chat/iu.test(label)),
          documentCspHeader,
          externalRequests,
          consoleErrors,
          bootState,
          layoutChecks,
        };
      },
    );

    // Partition isolation.
    assert.isTrue(verification.distinctFromRemote);
    assert.isTrue(verification.distinctFromDefault);
    assert.isTrue(verification.chatPathEndsWithChat);
    assert.isFalse(verification.nonChatInChatPartition);
    assert.isTrue(verification.hasChatMenuItem);

    // Preload boundary (Varianta M: 0 IPC channels exposed to Chat bundle).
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
    assert.strictEqual(verification.bootState.openExternal, false);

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

    // CSP header enforcement: 4 pinned inline script hashes, no script unsafe-inline, connect-src 'self'.
    for (const hash of lock.inlineScriptHashes) {
      assert.include(verification.documentCspHeader, `'${hash}'`);
    }
    assert.notInclude(verification.documentCspHeader, "script-src 'self' 'unsafe-inline'");
    assert.include(verification.documentCspHeader, "connect-src 'self'");
    assert.include(verification.documentCspHeader, "frame-ancestors 'none'");
    assert.deepStrictEqual(verification.bootState.cspViolations, []);
    assert.deepStrictEqual(verification.consoleErrors, []);

    // Zero external network egress and zero IndexedDB catalog documents.
    assert.deepStrictEqual(verification.externalRequests, []);
    assert.strictEqual(verification.bootState.catalogDocsInIdb, 0);

    // Responsive layout check without horizontal overflow.
    for (const check of verification.layoutChecks) {
      assert.isFalse(check.overflow, `horizontal overflow at ${check.width}px`);
    }

    await app.close();
  });
});
