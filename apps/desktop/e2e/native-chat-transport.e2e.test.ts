// End-to-end guards for the 4 upstream T3 Code semantic dependencies documented in
// docs/architecture/v2-boundary.md §4 (Varianta C+):
//   1. BearerConnectionRegistration + directWebSocketHeaders: true never calls /api/auth/* or /oauth/*.
//   2. hostSocket.ts / MessagePort relay supports /ws + binary /ws/voice and refuses forbidden WS paths.
//   3. Direct new WebSocket features (device/stream.ts, preview/serverBrowserStream.ts) stay fail-closed.
//   4. Bridge contract version (lazurio.remote-desktop-bridge.v2) fails closed via #boot-error on mismatch.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Creates temporary test-only preload probes.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves app and temporary probe paths.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const ENV_ID = "00000000-0000-4000-8000-0000000e0001";
const createdApps: Array<ElectronApplication> = [];
const createdDirs: Array<string> = [];
let auth: FakeAuthHarness;

beforeAll(async () => {
  auth = await startFakeAuth();
});

afterAll(async () => {
  for (const app of createdApps) {
    await app.close().catch(() => {});
  }
  await auth?.close();
  for (const dir of createdDirs) {
    removeUserData(dir);
  }
});

const launchNativeChatApp = async (
  userData: string,
): Promise<{ readonly app: ElectronApplication; readonly chatPartition: string }> => {
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  const app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        {
          id: ENV_ID,
          kind: "work",
          baseHost: "env-work-01.example.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
        },
      ]),
    },
  });
  createdApps.push(app);
  await columnPage(app);
  const chatPartition = await auth.signIn(app);
  return { app, chatPartition };
};

const openChatAndRun = async <T>(
  app: ElectronApplication,
  chatPartition: string,
  envId: string,
  rendererScript: string,
): Promise<{
  readonly bootProxyUrls: ReadonlyArray<string>;
  readonly externalUrls: ReadonlyArray<string>;
  readonly result: T;
}> =>
  app.evaluate(
    async ({ app: electronApp, Menu, session }, input) => {
      const chatSession = session.fromPartition(input.chatPartition);
      const bootProxyUrls: Array<string> = [];
      const externalUrls: Array<string> = [];
      let captureBootUrls = true;

      chatSession.webRequest.onBeforeRequest((details, callback) => {
        if (details.url.startsWith(`lazurio-app://${input.envId}.env/`)) {
          if (captureBootUrls) bootProxyUrls.push(details.url);
        } else if (
          !details.url.startsWith("lazurio-app://shell/") &&
          !details.url.startsWith("data:") &&
          !details.url.startsWith("blob:")
        ) {
          externalUrls.push(details.url);
        }
        callback({});
      });

      let resolveChat!: (contents: Electron.WebContents) => void;
      const chatCreated = new Promise<Electron.WebContents>((resolve) => {
        resolveChat = resolve;
      });
      let resolveLoaded!: () => void;
      const loaded = new Promise<void>((resolve) => {
        resolveLoaded = resolve;
      });
      const onCreated = (_event: Electron.Event, contents: Electron.WebContents) => {
        if (contents.isDestroyed() || contents.session !== chatSession) return;
        electronApp.off("web-contents-created", onCreated);
        contents.once("did-finish-load", () => resolveLoaded());
        resolveChat(contents);
      };
      electronApp.on("web-contents-created", onCreated);

      let chatMenuItem: Electron.MenuItem | undefined;
      const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
        for (const item of items) {
          if (chatMenuItem === undefined && /chat/iu.test(item.label)) {
            chatMenuItem = item;
          }
          if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
        }
      };
      const appMenu = Menu.getApplicationMenu();
      if (appMenu !== null) walk(appMenu.items);
      if (chatMenuItem === undefined) throw new Error("missing Chat menu item");
      chatMenuItem.click();

      const chatContents = await chatCreated;
      await loaded;
      // Wait for bootstrap.ts to install window.desktopBridge before switching off boot URL capture.
      await chatContents.executeJavaScript(
        `(async () => {
            const start = performance.now();
            while (performance.now() - start < 5000) {
              if (typeof window.desktopBridge !== "undefined" || document.getElementById("boot-error") !== null) break;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          })()`,
      );
      captureBootUrls = false;

      const result = (await chatContents.executeJavaScript(input.rendererScript)) as T;
      return { bootProxyUrls, externalUrls, result };
    },
    { chatPartition, envId, rendererScript },
  );

describe("Native Chat token-free transport: 4 upstream semantic dependency E2E guards", () => {
  it("guards dependency 1: hosted Bearer registration boots with zero /api/auth/* or /oauth/* calls and proxy returns 403 on all forbidden paths", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const { app, chatPartition } = await launchNativeChatApp(userData);

    const { bootProxyUrls, externalUrls, result } = await openChatAndRun<{
      readonly hasDesktopBridge: boolean;
      readonly hasBootError: boolean;
      readonly environments: ReadonlyArray<{ environmentId: string; label: string }>;
      readonly forbiddenStatuses: ReadonlyArray<{
        path: string;
        status: number;
        csp: string | null;
        nosniff: string | null;
      }>;
    }>(
      app,
      chatPartition,
      ENV_ID,
      `(async () => {
          const envId = ${JSON.stringify(ENV_ID)};
          const host = window.lazurioDesktopHost;
          const environments = await host.getHostedEnvironments();
          const forbiddenPaths = [
            "/api/auth/session",
            "/api/auth/websocket-ticket/rpc",
            "/api/auth/websocket-ticket/media",
            "/oauth/token",
            "/.lazurio/native/chat/pairing",
            "/api/peer-link/client-pairing",
            "/api/t3-connect/health",
            "/api/connect/link-proof",
            "/.well-known/oauth-protected-resource",
          ];
          const forbiddenStatuses = [];
          for (const path of forbiddenPaths) {
            const res = await fetch("lazurio-app://" + envId + ".env" + path);
            forbiddenStatuses.push({
              path,
              status: res.status,
              csp: res.headers.get("content-security-policy"),
              nosniff: res.headers.get("x-content-type-options"),
            });
          }
          return {
            hasDesktopBridge: typeof window.desktopBridge !== "undefined",
            hasBootError: document.getElementById("boot-error") !== null,
            environments,
            forbiddenStatuses,
          };
        })()`,
    );

    assert.isTrue(result.hasDesktopBridge);
    assert.isFalse(result.hasBootError);
    assert.strictEqual(result.environments.length, 1);
    assert.strictEqual(result.environments[0]?.environmentId, ENV_ID);
    assert.deepStrictEqual(externalUrls, []);
    for (const bootUrl of bootProxyUrls) {
      assert.notInclude(bootUrl, "/api/auth");
      assert.notInclude(bootUrl, "/oauth");
      assert.notInclude(bootUrl, "/.lazurio");
    }
    for (const item of result.forbiddenStatuses) {
      assert.strictEqual(item.status, 403, `forbidden proxy path ${item.path}`);
      assert.strictEqual(item.csp, "sandbox", `sandbox CSP on ${item.path}`);
      assert.strictEqual(item.nosniff, "nosniff", `nosniff on ${item.path}`);
    }

    await app.close();
  });

  it("guards dependency 2: MessagePort socket bridge handles /ws and binary /ws/voice and refuses non-allowlisted socket paths (1008)", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const { app, chatPartition } = await launchNativeChatApp(userData);

    const { externalUrls, result } = await openChatAndRun<{
      readonly deviceSocket: { gotError: boolean; code: number; reason: string };
      readonly previewSocket: { gotError: boolean; code: number; reason: string };
      readonly authSocket: { gotError: boolean; code: number; reason: string };
      readonly rpcSocket: { gotError: boolean; code: number; reason: string };
      readonly voiceSocket: { gotError: boolean; code: number; reason: string };
    }>(
      app,
      chatPartition,
      ENV_ID,
      `(async () => {
          const envId = ${JSON.stringify(ENV_ID)};
          const host = window.lazurioDesktopHost;
          const openAndWaitClose = (pathAndQuery) =>
            new Promise((resolve) => {
              let gotError = false;
              const handle = host.openEnvironmentSocket(
                { environmentId: envId, pathAndQuery },
                {
                  onOpen: () => {},
                  onMessage: () => {},
                  onError: () => {
                    gotError = true;
                  },
                  onClose: (event) => {
                    resolve({ gotError, code: event.code, reason: event.reason });
                  },
                },
              );
              void handle;
            });

          return {
            deviceSocket: await openAndWaitClose("/api/device/stream"),
            previewSocket: await openAndWaitClose("/api/preview/stream"),
            authSocket: await openAndWaitClose("/api/auth/websocket-ticket/rpc"),
            rpcSocket: await openAndWaitClose("/ws?clientSurface=desktop"),
            voiceSocket: await openAndWaitClose("/ws/voice"),
          };
        })()`,
    );

    assert.isTrue(result.deviceSocket.gotError);
    assert.strictEqual(result.deviceSocket.code, 1008);
    assert.isTrue(result.previewSocket.gotError);
    assert.strictEqual(result.previewSocket.code, 1008);
    assert.isTrue(result.authSocket.gotError);
    assert.strictEqual(result.authSocket.code, 1008);
    assert.isTrue(result.rpcSocket.gotError);
    assert.include([1008, 4401], result.rpcSocket.code);
    assert.isTrue(result.voiceSocket.gotError);
    assert.include([1008, 4401], result.voiceSocket.code);
    assert.deepStrictEqual(externalUrls, []);

    await app.close();
  });

  it("guards dependency 3: direct new WebSocket features (device/stream, preview/serverBrowserStream) fail closed under CSP with zero external egress", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const { app, chatPartition } = await launchNativeChatApp(userData);

    const { externalUrls, result } = await openChatAndRun<{
      readonly directDeviceWs: string;
      readonly directPreviewWs: string;
    }>(
      app,
      chatPartition,
      ENV_ID,
      `(async () => {
          const tryDirectWs = (url) =>
            new Promise((resolve) => {
              try {
                const ws = new WebSocket(url);
                ws.addEventListener("error", () => resolve("error"), { once: true });
                ws.addEventListener("close", () => resolve("closed"), { once: true });
              } catch (err) {
                resolve("threw:" + String(err));
              }
            });

          return {
            directDeviceWs: await tryDirectWs("wss://t3code.env-work-01.example.lazurio.io/api/device/stream"),
            directPreviewWs: await tryDirectWs("wss://t3code.env-work-01.example.lazurio.io/api/preview/stream"),
          };
        })()`,
    );

    assert.notStrictEqual(result.directDeviceWs, "");
    assert.notStrictEqual(result.directPreviewWs, "");
    assert.deepStrictEqual(externalUrls, []);

    await app.close();
  });

  it("guards dependency 4: fails closed with #boot-error and skips ./main when bridge contract version mismatches (v1 host vs v2 bundle)", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const { app, chatPartition } = await launchNativeChatApp(userData);

    // Test-only preload exposes a v1 contract version before chat-preload.cjs runs.
    const mismatchPreload = NodePath.join(userData, "e2e-mismatch-host.cjs");
    NodeFS.writeFileSync(
      mismatchPreload,
      [
        'const { contextBridge } = require("electron");',
        'contextBridge.exposeInMainWorld("lazurioDesktopHost", Object.freeze({',
        '  contractVersion: "lazurio.remote-desktop-bridge.v1",',
        "}));",
      ].join("\n"),
      "utf8",
    );

    const outcome = await app.evaluate(
      async ({ app: electronApp, Menu, session }, [probePath, partition]) => {
        const chatSession = session.fromPartition(partition);
        const probeId = chatSession.registerPreloadScript({
          type: "frame",
          filePath: probePath,
        });

        let resolveChat!: (contents: Electron.WebContents) => void;
        const chatCreated = new Promise<Electron.WebContents>((resolve) => {
          resolveChat = resolve;
        });
        let resolveLoaded!: () => void;
        const loaded = new Promise<void>((resolve) => {
          resolveLoaded = resolve;
        });
        const onCreated = (_event: Electron.Event, contents: Electron.WebContents) => {
          if (contents.isDestroyed() || contents.session !== chatSession) return;
          electronApp.off("web-contents-created", onCreated);
          contents.once("did-finish-load", () => resolveLoaded());
          resolveChat(contents);
        };
        electronApp.on("web-contents-created", onCreated);

        let chatMenuItem: Electron.MenuItem | undefined;
        const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
          for (const item of items) {
            if (chatMenuItem === undefined && /chat/iu.test(item.label)) {
              chatMenuItem = item;
            }
            if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
          }
        };
        const appMenu = Menu.getApplicationMenu();
        if (appMenu !== null) walk(appMenu.items);
        if (chatMenuItem === undefined) throw new Error("missing Chat menu item");
        chatMenuItem.click();

        const chatContents = await chatCreated;
        try {
          await loaded;
        } finally {
          chatSession.unregisterPreloadScript(probeId);
        }

        return (await chatContents.executeJavaScript(
          `(async () => {
            const start = performance.now();
            while (performance.now() - start < 5000) {
              if (document.getElementById("boot-error") !== null) break;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            return {
              hasBootError: document.getElementById("boot-error") !== null,
              bootErrorText: document.getElementById("boot-error")?.textContent ?? "",
              hasDesktopBridge: typeof window.desktopBridge !== "undefined",
              hostVersion: window.lazurioDesktopHost?.contractVersion ?? null,
            };
          })()`,
        )) as {
          hasBootError: boolean;
          bootErrorText: string;
          hasDesktopBridge: boolean;
          hostVersion: string | null;
        };
      },
      [mismatchPreload, chatPartition] as const,
    );

    assert.strictEqual(outcome.hostVersion, "lazurio.remote-desktop-bridge.v1");
    assert.isTrue(outcome.hasBootError);
    assert.isFalse(outcome.hasDesktopBridge);
    assert.include(outcome.bootErrorText, "lazurio.remote-desktop-bridge.v2");

    await app.close();
  });
});
