// End-to-end: the shell's bridge of the unified window (ShellBridge.ts, round 6) answers only the
// window's top bar, and only with Native Chat's flag. The app's other local page asks in vain, and
// neither Chat's window nor the right panel's page has the bridge at all.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let app: ElectronApplication | undefined;
let userData: string | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (userData !== undefined) removeUserData(userData);
  userData = undefined;
});

const launch = (nativeChat: boolean) => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  delete env["LAZURIO_APP_NATIVE_CHAT"];
  return _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      ...(nativeChat ? ["--show-native-chat"] : []),
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      ...(nativeChat
        ? {
            LAZURIO_APP_NATIVE_CHAT: "true",
            LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
              {
                id: "00000000-0000-4000-8000-0000000e0001",
                kind: "work",
                baseHost: "env-work-01.example.lazurio.io",
                apps: ["launchpad", "t3code"],
                state: "active",
              },
            ]),
          }
        : {}),
    },
  });
};

// Runs a script in the loaded page whose address holds `part`, and gives its result; each ask is a
// round trip until the page is there.
const inPage = async (running: ElectronApplication, part: string, script: string) => {
  for (;;) {
    const result = await running.evaluate(
      async ({ webContents }, [wanted, code]): Promise<{ found: boolean; value?: unknown }> => {
        const page = webContents
          .getAllWebContents()
          .find((each) => each.getURL().includes(wanted) && !each.isLoading());
        if (page === undefined) return { found: false };
        return { found: true, value: await page.executeJavaScript(code, true) };
      },
      [part, script] as const,
    );
    if (result.found) return result.value;
  }
};

const ASK_STATE = `window.lazurio?.shell === undefined ? "no bridge" : window.lazurio.shell.getState().then((state) => ({ switcher: typeof state.switcher, panel: state.panel.open }), () => "refused")`;

describe("the shell's bridge", () => {
  it("answers the unified window's top bar alone, and neither Chat nor the panel has it", async () => {
    app = await launch(true);
    assert.deepStrictEqual(await inPage(app, "view=unified-topbar", ASK_STATE), {
      switcher: "object",
      panel: false,
    });
    // The app's own column is a local page too, but no top bar of the unified window.
    await columnPage(app);
    const column = await app.evaluate(async ({ session, webContents }) => {
      // The main window's column: Chat's bundle has the same address in its own session.
      const page = webContents
        .getAllWebContents()
        .find(
          (each) =>
            each.getURL() === "lazurio-app://shell/index.html" &&
            each.session === session.defaultSession,
        );
      return page?.executeJavaScript(
        `window.lazurio.shell.getState().then(() => "answered", () => "refused")`,
        true,
      );
    });
    assert.strictEqual(column, "refused");
    // Chat's window has its own preload, without the app's bridge.
    assert.strictEqual(
      await app.evaluate(async ({ session, webContents }) => {
        const chat = webContents
          .getAllWebContents()
          .find((each) => each.session === session.fromPartition("persist:lazurio-chat"));
        return chat?.executeJavaScript(`typeof window.lazurio`, true);
      }),
      "undefined",
    );
    // The top bar opens the right panel, whose page has no bridge either.
    assert.strictEqual(
      await inPage(
        app,
        "view=unified-topbar",
        `window.lazurio.shell.command({ _tag: "PanelToggle" }).then(() => "asked")`,
      ),
      "asked",
    );
    // The panel's page, taken from the unified window's views (its Launchpad does not load here);
    // each ask is a round trip until the panel is there.
    let bridgeInPanel: unknown = null;
    while (bridgeInPanel === null) {
      bridgeInPanel = await app.evaluate(({ BaseWindow }) => {
        const window = BaseWindow.getAllWindows().find(
          (each) => each.contentView.children.length === 3,
        );
        const panel = window?.contentView.children[2];
        return panel !== undefined && "webContents" in panel
          ? (panel as Electron.WebContentsView).webContents.executeJavaScript(
              `typeof window.lazurio`,
              true,
            )
          : null;
      });
    }
    assert.strictEqual(bridgeInPanel, "undefined");
    assert.deepStrictEqual(await inPage(app, "view=unified-topbar", ASK_STATE), {
      switcher: "object",
      panel: true,
    });
  });

  it("answers nobody without Native Chat's flag", async () => {
    app = await launch(false);
    await columnPage(app);
    const column = await app.evaluate(async ({ session, webContents }) => {
      // The main window's column: Chat's bundle has the same address in its own session.
      const page = webContents
        .getAllWebContents()
        .find(
          (each) =>
            each.getURL() === "lazurio-app://shell/index.html" &&
            each.session === session.defaultSession,
        );
      return page?.executeJavaScript(
        `window.lazurio.shell.getState().then(() => "answered", () => "refused")`,
        true,
      );
    });
    assert.strictEqual(column, "refused");
  });
});
