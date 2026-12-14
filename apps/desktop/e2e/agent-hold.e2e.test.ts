// End-to-end: the strip's agent label stays through an agent's quick steps while it holds the
// computer, and goes when the hold ends or at once after Stop. The fake helper's agent holds the
// computer while the test's file exists, and its channel runs quick steps right after it takes it.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test tells the fake helper through a file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the main window's page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its fixture on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

describe("Lazurio App GEN4 while an agent holds the computer", () => {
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
      args: [NodePath.resolve(import.meta.dirname, ".."), "--lang=en-US"],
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
        LAZURIO_FAKE_DEVICE_AGENT_STEPS: "5",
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

  const file = () => NodePath.join(userData, "agent");
  // The tray icon's pixel where the dot's centre is, at 100 %, in BGRA; none on a Mac, which has
  // no tray.
  const trayDot = () =>
    app.evaluate(() => {
      const image = Reflect.get(globalThis, "lazurioAppE2eTrayIcon") as
        | Electron.NativeImage
        | undefined;
      if (image === undefined) return null;
      const width = image.getSize().width;
      const centre = Math.floor(width * 0.78);
      const at = (centre * width + centre) * 4;
      return Array.from(image.toBitmap({ scaleFactor: 1 }).subarray(at, at + 4));
    });
  const ORANGE = [0x08, 0x47, 0xb5, 0xff];
  // The Mac's menu-bar icon, shown only while an agent works: whether it is there, and a template.
  const menuBar = () =>
    app.evaluate(() => {
      const image = Reflect.get(globalThis, "lazurioAppE2eTrayIcon") as
        | Electron.NativeImage
        | undefined;
      return image === undefined || image.isEmpty()
        ? "gone"
        : image.isTemplateImage()
          ? "template"
          : "not a template";
    });
  // Clicks the item of the tray's or menu bar's menu with this label, as the person does.
  const clickMenuItem = (label: string) =>
    app.evaluate((_electron, wanted) => {
      const menu = Reflect.get(globalThis, "lazurioAppE2eTrayMenu") as Electron.Menu | undefined;
      const item = menu?.items.find((each) => each.label === wanted);
      if (item === undefined) return false;
      item.click();
      return true;
    }, label);
  const takeTheComputer = () => {
    NodeFS.writeFileSync(`${file()}.new`, "https://launchpad.bob.e2e.lazurio.io|Bob");
    NodeFS.renameSync(`${file()}.new`, file());
  };

  it("keeps the label through quick steps and takes it away when the hold ends", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    // Counts each time the label goes, after every change of the strip.
    await strip.evaluate(() => {
      let shown = false;
      Reflect.set(window, "labelGone", 0);
      new MutationObserver(() => {
        const now = document.querySelector('[data-strip-label="agent"]') !== null;
        if (shown && !now)
          Reflect.set(window, "labelGone", Number(Reflect.get(window, "labelGone")) + 1);
        shown = now;
      }).observe(document.body, { childList: true, subtree: true });
    });
    const hasTray = !(await strip.evaluate(() => navigator.platform)).startsWith("Mac");
    if (hasTray) assert.notDeepEqual(await trayDot(), ORANGE, "no dot before an agent works");
    else assert.strictEqual(await menuBar(), "gone", "no menu-bar icon before an agent works");
    takeTheComputer();
    const label = strip.locator('[data-strip-label="agent"]');
    await label.waitFor();
    // The tray's icon gets the dot with the label, and loses it with the label.
    if (hasTray) await expect.poll(trayDot).toEqual(ORANGE);
    // A Mac shows its menu-bar icon with the label, a template image, and takes it away with it.
    else await expect.poll(menuBar).toBe("template");
    // The hold ends after the steps, so the label goes once, and only then.
    NodeFS.rmSync(file());
    await label.waitFor({ state: "detached" });
    assert.strictEqual(await strip.evaluate(() => Reflect.get(window, "labelGone")), 1);
    if (hasTray) await expect.poll(trayDot).not.toEqual(ORANGE);
    else await expect.poll(menuBar).toBe("gone");
  });

  it("takes the label away at once after Stop", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    takeTheComputer();
    const label = strip.locator('[data-strip-label="agent"]');
    await label.locator('[data-action="device-stop"]:not([disabled])').click();
    await label.waitFor({ state: "detached" });
    assert.isFalse(NodeFS.existsSync(file()), "the agent's hold is over");
  });

  // The tray's menu (Windows, Linux) and the Mac's menu-bar menu stop the agent the same way.
  it("stops the agent from the tray's or menu bar's Stop", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    const hasTray = !(await strip.evaluate(() => navigator.platform)).startsWith("Mac");
    takeTheComputer();
    const label = strip.locator('[data-strip-label="agent"]');
    await label.waitFor();
    if (!hasTray) await expect.poll(menuBar).toBe("template");
    await expect.poll(() => clickMenuItem("Stop the agent")).toBe(true);
    await label.waitFor({ state: "detached" });
    assert.isFalse(NodeFS.existsSync(file()), "the agent's hold is over");
    if (!hasTray) await expect.poll(menuBar).toBe("gone");
  });
});
