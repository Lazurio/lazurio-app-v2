// End-to-end: a stop the Device helper refuses says so in the strip's label in a wide and in a
// narrow window, where the label otherwise shows only Stop, and Stop stays to try again. The fake
// helper's agent takes the computer once the test writes its file, and it refuses every stop.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test tells the fake helper through a file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the main window's page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its fixture on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

describe.each([
  { lang: "en-US", failed: /Not stopped/u },
  { lang: "cs", failed: /Nezastaveno/u },
])("Lazurio App GEN4 when the Device helper refuses Stop ($lang)", ({ lang, failed: words }) => {
  let userData: string;
  let server: NodeHttp.Server;
  let app: ElectronApplication;

  beforeAll(async () => {
    server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>page</title><p>page</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no server address");
    userData = temporaryUserData();
    app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), `--lang=${lang}`],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...process.env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_E2E_REMOTE_URL: `http://127.0.0.1:${address.port}/`,
        LAZURIO_APP_E2E_NODE: process.execPath,
        LAZURIO_APP_E2E_DEVICE_HELPER: NodePath.resolve(
          import.meta.dirname,
          "..",
          "src",
          "main",
          "fake-device-helper.ts",
        ),
        LAZURIO_FAKE_DEVICE_AGENT_FILE: NodePath.join(userData, "agent"),
        LAZURIO_FAKE_DEVICE_STOP_AGENT: "fail",
      },
    });
    await app.firstWindow();
  });

  afterAll(async () => {
    await app?.close();
    removeUserData(userData);
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it("says the agent is not stopped in a wide and a narrow strip, with Stop to try again", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    const file = NodePath.join(userData, "agent");
    NodeFS.writeFileSync(`${file}.new`, "https://launchpad.bob.e2e.lazurio.io|Bob");
    NodeFS.renameSync(`${file}.new`, file);
    const label = strip.locator('[data-strip-label="agent"]');
    await label.waitFor();
    for (const width of [1280, 420]) {
      await app.evaluate(({ BaseWindow }, wanted) => {
        const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
        main?.setContentSize(wanted, 600);
        main?.contentView.emit("bounds-changed");
      }, width);
      await strip.waitForFunction((wanted) => innerWidth === wanted, width);
      await label.locator('[data-action="device-stop"]:not([disabled])').click();
      const failed = strip.locator('[data-strip-label="agent"][data-stop-failed="true"]');
      await failed.waitFor();
      const state = failed.locator('.tabs__state[role="alert"]');
      assert.isTrue(await state.isVisible(), `the failure at ${width} px`);
      assert.match(await state.innerText(), words);
      assert.isTrue(await failed.locator('[data-action="device-stop"]').isVisible());
      const right = await failed.evaluate((element) => element.getBoundingClientRect().right);
      assert.isAtMost(right, width, `the label inside the window at ${width} px`);
    }
  });
});
