// End-to-end (Round 7.2): the unified right panel falls back to Overview (`RemoteUrl`) when the
// catalog is empty, routes async `window.open("about:blank")` in-panel, shows the `Waiting` cover
// with `WindowIpc` routing, and exposes `bubbleRoom` over `ShellBridge`.

// @effect-diagnostics-next-line nodeBuiltinImport:off - HTTP request/response types for test server.
import type * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Local HTTPS server playing Overview & apps.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the desktop app path on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const LAUNCHPAD = "https://launchpad.env.example.lazurio.io/";
const STAGING = "https://notes.env.example.lazurio.io/";
const BROKEN = "https://broken.env.example.lazurio.io/";
const HOSTS = ["launchpad.env.example.lazurio.io", "notes.env.example.lazurio.io"];
const COOKIE = "__Secure-lazurio-workspace=panel-e2e";

let server: NodeHttps.Server;
let userData: string;
let app: ElectronApplication;
const requests: Array<string> = [];

const serve = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  request.resume();
  const host = request.headers.host ?? "";
  const path = new URL(request.url ?? "/", `https://${host}`).pathname;
  if (path === "/favicon.ico") {
    response.writeHead(404);
    response.end();
    return;
  }
  requests.push(`${host}${path} ${request.headers.cookie ?? "-"}`);
  if (host.startsWith("launchpad.")) {
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${COOKIE}; Domain=env.example.lazurio.io; Path=/; Secure; HttpOnly; SameSite=Lax`,
    });
    response.end(`<!doctype html><title>Launchpad</title>
<a id="broken" href="${BROKEN}">broken</a>
<script>
  window.startThenOpen = (address, delayMs = 50) => {
    const tab = window.open("about:blank", "_blank");
    if (tab === null) return "null";
    tab.opener = null;
    setTimeout(() => { tab.location.href = address; }, delayMs);
    return "opened";
  };
</script>`);
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>${host}</title><p>${host}</p>`);
};

beforeAll(async () => {
  const { cert, key } = selfSigned(HOSTS);
  server = NodeHttps.createServer({ cert, key }, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const rules = [
    ...HOSTS.map((host) => `MAP ${host} 127.0.0.1:${address.port}`),
    "MAP * ~NOTFOUND",
  ];
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--show-native-chat",
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_REMOTE_URL: LAUNCHPAD,
    },
  });
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

const unifiedPanelUrl = () =>
  app.evaluate(({ BaseWindow, session }) => {
    const window = BaseWindow.getAllWindows().find((each) =>
      each.contentView.children.some(
        (child) =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar"),
      ),
    );
    if (window === undefined) return "";
    const remote = session.fromPartition("persist:lazurio-remote");
    const panel = window.contentView.children
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((view) => view.webContents.session === remote);
    return panel?.webContents.getURL() ?? "";
  });

const unifiedWaitingCount = () =>
  app.evaluate(({ BaseWindow }) => {
    const window = BaseWindow.getAllWindows().find((each) =>
      each.contentView.children.some(
        (child) =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar"),
      ),
    );
    if (window === undefined) return 0;
    return window.contentView.children
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .filter((view) => view.getVisible() && view.webContents.getURL().includes("#waiting")).length;
  });

describe("unified right panel host (Round 7.2)", () => {
  it("opens RemoteUrl fallback when catalog is empty, routes about:blank, and recovers from Waiting cover", async () => {
    const bar = await localPage(app, "view=unified-topbar");

    // 1. ShellBridge serves bubbleRoom directly (no TABS_* dependency).
    const initialShell = await bar.evaluate(() => window.lazurio.shell.getState());
    assert.strictEqual(initialShell.panel.open, false);
    assert.isAbove(initialShell.bubbleRoom ?? 0, 0);

    // 2. With an empty catalog, PanelToggle opens RemoteUrl (Overview) in persist:lazurio-remote.
    await bar.evaluate(() => window.lazurio.shell.command({ _tag: "PanelToggle" }));
    await expect.poll(unifiedPanelUrl).toBe(LAUNCHPAD);

    // 3. Async window.open("about:blank") + location.href stays inside the same panel with cookie.
    const opened = await app.evaluate(async ({ BaseWindow, session }, target) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .includes("view=unified-topbar"),
        ),
      );
      const remote = session.fromPartition("persist:lazurio-remote");
      const panel = window?.contentView.children
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.session === remote);
      return (await panel?.webContents.executeJavaScript(
        `window.startThenOpen(${JSON.stringify(target)}, 50)`,
        true,
      )) as string;
    }, STAGING);
    assert.strictEqual(opened, "opened");
    await expect.poll(unifiedPanelUrl).toBe(STAGING);
    assert.include(requests, `notes.env.example.lazurio.io/ ${COOKIE}`);

    // 4. Back navigation returns to Launchpad.
    await app.evaluate(({ BaseWindow, session }) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .includes("view=unified-topbar"),
        ),
      );
      const remote = session.fromPartition("persist:lazurio-remote");
      const panel = window?.contentView.children
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.session === remote);
      panel?.webContents.navigationHistory.goBack();
    });
    await expect.poll(unifiedPanelUrl).toBe(LAUNCHPAD);

    // 5. Navigating to an unreachable host shows the Waiting cover; "First page" recovers to Overview.
    await app.evaluate(({ BaseWindow, session }) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .includes("view=unified-topbar"),
        ),
      );
      const remote = session.fromPartition("persist:lazurio-remote");
      const panel = window?.contentView.children
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.session === remote);
      void panel?.webContents.executeJavaScript(`document.getElementById("broken").click()`, true);
    });
    await expect.poll(unifiedWaitingCount).toBe(1);

    const cover = await localPage(app, "#waiting");
    await expect
      .poll(() => cover.evaluate(() => window.innerWidth > 100 && window.innerHeight > 100))
      .toBe(true);
    await cover.locator('[data-action="page-first"]').waitFor({ state: "visible" });
    await cover.locator('[data-action="page-first"]').click();

    await expect.poll(unifiedPanelUrl).toBe(LAUNCHPAD);
    await expect.poll(unifiedWaitingCount).toBe(0);
  });
});
