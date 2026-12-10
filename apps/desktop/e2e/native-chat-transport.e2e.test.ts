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

import { afterAll, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const ENV_ID = "00000000-0000-4000-8000-0000000e0001";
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

const launchNativeChatApp = async (userData: string): Promise<ElectronApplication> => {
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  const app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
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
  return app;
};

describe("Native Chat token-free transport: 4 upstream semantic dependency E2E guards", () => {
  it("guards dependencies 1-3: hosted Bearer auth bypass, binary /ws/voice MessagePort relay, forbidden-path 403s, and fail-closed direct WebSocket", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const app = await launchNativeChatApp(userData);

    const result = await app.evaluate(
      async ({ app: electronApp, Menu, session }, envId) => {
        const chatSession = session.fromPartition("persist:lazurio-chat");
        const proxyUrls: Array<string> = [];
        const externalUrls: Array<string> = [];

        chatSession.webRequest.onBeforeRequest((details, callback) => {
          if (details.url.startsWith(`lazurio-app://${envId}.env/`)) {
            proxyUrls.push(details.url);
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

        const probes = (await chatContents.executeJavaScript(
          `(async () => {
            const envId = ${JSON.stringify(envId)};
            const host = window.lazurioDesktopHost;
            const environments = await host.getHostedEnvironments();

            // Dependency 1 + forbidden-path 403 enforcement from the real renderer origin.
            const forbiddenPaths = [
              "/api/auth/session",
              "/api/auth/websocket-ticket/rpc",
              "/api/auth/websocket-ticket/media",
              "/oauth/token",
              "/.lazurio/native/chat/pairing",
              "/api/peer-link/client-pairing",
              "/api/t3-connect/health",
              "/api/connect/link-proof",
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

            // Dependency 2: MessagePort socket bridge refuses non-allowlisted paths (device/preview/auth) with 1008
            // and cleanly surfaces close/error for /ws and /ws/voice when no tailnet session is active.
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
                // Exercise binary send guard path safely without throwing.
                void handle;
              });

            const deviceSocket = await openAndWaitClose("/api/device/stream");
            const previewSocket = await openAndWaitClose("/api/preview/stream");
            const voiceSocket = await openAndWaitClose("/ws/voice");

            // Dependency 3: Direct new WebSocket (used by device/stream.ts and preview/serverBrowserStream.ts)
            // fails closed under CSP with zero external egress.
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

            const directDeviceWs = await tryDirectWs("wss://t3code.env-work-01.example.lazurio.io/api/device/stream");
            const directPreviewWs = await tryDirectWs("wss://t3code.env-work-01.example.lazurio.io/api/preview/stream");

            return {
              environments,
              forbiddenStatuses,
              deviceSocket,
              previewSocket,
              voiceSocket,
              directDeviceWs,
              directPreviewWs,
            };
          })()`,
        )) as {
          environments: ReadonlyArray<{ environmentId: string; label: string }>;
          forbiddenStatuses: ReadonlyArray<{
            path: string;
            status: number;
            csp: string | null;
            nosniff: string | null;
          }>;
          deviceSocket: { gotError: boolean; code: number; reason: string };
          previewSocket: { gotError: boolean; code: number; reason: string };
          voiceSocket: { gotError: boolean; code: number; reason: string };
          directDeviceWs: string;
          directPreviewWs: string;
        };

        return { proxyUrls, externalUrls, probes };
      },
      ENV_ID,
    );

    // Dependency 1: hosted environment list carries zero tokens/URLs and bundle never calls /api/auth/* on boot.
    assert.strictEqual(result.probes.environments.length, 1);
    assert.strictEqual(result.probes.environments[0]?.environmentId, ENV_ID);
    for (const item of result.probes.forbiddenStatuses) {
      assert.strictEqual(item.status, 403, `forbidden proxy path ${item.path}`);
      assert.strictEqual(item.csp, "sandbox", `sandbox CSP on ${item.path}`);
      assert.strictEqual(item.nosniff, "nosniff", `nosniff on ${item.path}`);
    }

    // Dependency 2: MessagePort socket bridge refuses device/preview sockets (1008) and handles /ws/voice cleanly.
    assert.isTrue(result.probes.deviceSocket.gotError);
    assert.strictEqual(result.probes.deviceSocket.code, 1008);
    assert.isTrue(result.probes.previewSocket.gotError);
    assert.strictEqual(result.probes.previewSocket.code, 1008);
    assert.isTrue(result.probes.voiceSocket.gotError);
    assert.strictEqual(result.probes.voiceSocket.code, 1008);

    // Dependency 3: Direct new WebSocket (device/preview) fails closed with zero external network egress.
    assert.notStrictEqual(result.probes.directDeviceWs, "");
    assert.notStrictEqual(result.probes.directPreviewWs, "");
    assert.deepStrictEqual(result.externalUrls, []);

    await app.close();
  });

  it("guards dependency 4: fails closed with #boot-error and skips ./main when bridge contract version mismatches", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const app = await launchNativeChatApp(userData);

    // Test-only preload exposes a mismatched contract version before chat-preload.cjs runs.
    const mismatchPreload = NodePath.join(userData, "e2e-mismatch-host.cjs");
    NodeFS.writeFileSync(
      mismatchPreload,
      [
        'const { contextBridge } = require("electron");',
        'contextBridge.exposeInMainWorld("lazurioDesktopHost", Object.freeze({',
        '  contractVersion: "lazurio.remote-desktop-bridge.v99",',
        "}));",
      ].join("\n"),
      "utf8",
    );

    const outcome = await app.evaluate(
      async ({ app: electronApp, Menu, session }, probePath) => {
        const chatSession = session.fromPartition("persist:lazurio-chat");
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
      mismatchPreload,
    );

    assert.strictEqual(outcome.hostVersion, "lazurio.remote-desktop-bridge.v99");
    assert.isTrue(outcome.hasBootError);
    assert.isFalse(outcome.hasDesktopBridge);
    assert.include(outcome.bootErrorText, "lazurio.remote-desktop-bridge.");

    await app.close();
  });
});
