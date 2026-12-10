// End-to-end: the strip label's bubble in the unified window's top bar (StripBubbles.ts). Its view
// grows over Chat while the bubble is open, the bubble's action works, and it shrinks back after.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let app: ElectronApplication | undefined;
let userData: string | undefined;

afterAll(async () => {
  await app?.close();
  if (userData !== undefined) removeUserData(userData);
});

// The top bar's view height in the unified window; each ask is a round trip until it is `wanted`.
const topbarHeight = async (running: ElectronApplication, wanted: (height: number) => boolean) => {
  for (;;) {
    const height = await running.evaluate(({ BaseWindow }) => {
      for (const window of BaseWindow.getAllWindows()) {
        for (const child of window.contentView.children) {
          if (
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar")
          ) {
            return child.getBounds().height;
          }
        }
      }
      return null;
    });
    if (height !== null && wanted(height)) return height;
  }
};

describe("the unified window's top bar", () => {
  it("grows over Chat for its status bubble, whose action works, and shrinks back", async () => {
    userData = temporaryUserData();
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_NATIVE_CHAT: "true",
        // The Organization's network is missing: the label has something to say, and its bubble
        // an action.
        LAZURIO_APP_E2E_NETWORK_MISSING: "true",
      },
    });
    // The system's dialog is recorded instead of shown.
    await app.evaluate(({ dialog }) => {
      const first = Promise.withResolvers<unknown>();
      Reflect.set(globalThis, "lazurioE2eDialog", first.promise);
      Reflect.set(dialog, "showMessageBox", async (...args: Array<unknown>) => {
        first.resolve(args.at(-1));
        return { response: 0, checkboxChecked: false };
      });
    });

    const bar = await localPage(app, "view=unified-topbar");
    await bar.locator('[data-strip-label="network"]').waitFor();
    assert.strictEqual(await topbarHeight(app, () => true), 46);

    await bar.locator('[data-action="status-bubble"]').click();
    await bar.locator("[data-status-bubble]").waitFor({ state: "visible" });
    const grown = await topbarHeight(app, (height) => height > 46);
    assert.isAbove(grown, 46);

    await bar.locator('[data-status-bubble] [data-action="network-help"]').click();
    const said = (await app.evaluate(() => Reflect.get(globalThis, "lazurioE2eDialog"))) as {
      readonly message?: string;
    };
    assert.match(said.message ?? "", /not set up yet|zatím není nastavená/u);

    // Escape closes the bubble, and the bar shrinks back to itself.
    await bar.keyboard.press("Escape");
    assert.strictEqual(await topbarHeight(app, (height) => height === 46), 46);

    // A window lower than the bubble: it keeps within the room below the bar and scrolls there, and
    // its action stays in reach.
    await app.evaluate(({ BaseWindow }) => {
      for (const window of BaseWindow.getAllWindows()) {
        if (window.contentView.children.length >= 2) {
          window.setMinimumSize(100, 100);
          window.setContentSize(390, 150);
        }
      }
    });
    await bar.locator('[data-action="status-bubble"]').click();
    await bar.locator("[data-status-bubble]").waitFor({ state: "visible" });
    const small = await topbarHeight(app, (height) => height > 46);
    assert.isAtMost(small, 150);
    const bottom = await bar
      .locator("[data-status-bubble]")
      .evaluate((element) => element.getBoundingClientRect().bottom);
    assert.isAtMost(bottom, 150);
    await bar.locator('[data-status-bubble] [data-action="network-help"]').click();
  });
});
