// End-to-end: the strip's label that says an agent works, and the Agent Desktop window (DevicePanel.ts), with
// a fake Device helper whose agent takes the computer once the test says so. In English and Czech,
// for the screenshots too. The test waits for events, never for time.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test tells the fake helper through a file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the main window's page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its fixture on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const ENVIRONMENT = "https://launchpad.bob.e2e.lazurio.io";

// The strip's place in the main window, as the main process laid it out.
const stripBounds = (app: ElectronApplication) =>
  app.evaluate(({ BaseWindow, WebContentsView }) => {
    const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
    const strip = main?.contentView.children.find(
      (child): child is Electron.WebContentsView =>
        child instanceof WebContentsView &&
        child.webContents.getURL().includes("view=unified-topbar"),
    );
    return strip === undefined ? null : strip.getBounds();
  });

// The main window as the screen shows it: the hidden status column, the strip and the page. Xvfb has
// no window manager, so the screen is captured and cut to the window.
const windowShot = async (app: ElectronApplication, name: string) => {
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory === undefined || directory === "") return;
  const png = await app.evaluate(async ({ BaseWindow, desktopCapturer, screen }) => {
    const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
    if (main === undefined) return null;
    const bounds = main.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const [source] = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: display.size.width, height: display.size.height },
    });
    if (source === undefined) return null;
    return source.thumbnail
      .crop({
        x: bounds.x - display.bounds.x,
        y: bounds.y - display.bounds.y,
        width: Math.min(bounds.width, display.size.width),
        height: Math.min(bounds.height, display.size.height),
      })
      .toPNG()
      .toString("base64");
  });
  if (png !== null)
    NodeFS.writeFileSync(NodePath.join(directory, name), Buffer.from(png, "base64"));
};

const screenshot = async (page: Page, name: string) => {
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory === undefined || directory === "") return;
  await page.screenshot({ path: NodePath.join(directory, name) });
};

describe.each([
  {
    lang: "en-US",
    tag: "en",
    stop: /Stop/u,
    label: /Agent working/u,
    bubbleSentence: /An agent from the Environment Bob is controlling this computer/u,
  },
  {
    lang: "cs",
    tag: "cs",
    stop: /Zastavit/u,
    label: /Agent pracuje/u,
    bubbleSentence: /Agent z Prostředí Bob ovládá tento počítač/u,
  },
])("Agent Desktop's label and window ($tag)", ({ lang, tag, stop, label, bubbleSentence }) => {
  let userData: string;
  let server: NodeHttp.Server;
  let app: ElectronApplication;
  let shell: Page;
  const stderr: Array<string> = [];

  beforeAll(async () => {
    // The main window's page, so the status column hides and the strip lies over the page.
    server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<!doctype html><title>page</title><body style="margin:0;background:#e8eef7"><p style="font:16px system-ui;padding:24px">Lazurio</p>`,
      );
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
      },
    });
    app.process().stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
    shell = await columnPage(app);
    // The status column is hidden by default (#61), and on Windows a hidden view's elements are
    // not visible: its page is waited for as live, not as visible.
    await shell.locator('main[data-status="live"]').waitFor({ state: "attached" });
  });

  afterAll(async () => {
    await app?.close();
    removeUserData(userData);
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it("says nothing and opens no window while no agent works", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    await strip.locator('[data-action="tab-reload"]').waitFor();
    assert.strictEqual(await strip.locator("[data-strip-label]").count(), 0);
    const windows = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    assert.strictEqual(windows, 1);
  });

  it("says in the strip that an agent works, its ? says more over the page, and Agent Desktop opens one window", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    // The fake helper's agent takes the computer: written whole, then moved into place.
    const file = NodePath.join(userData, "agent");
    NodeFS.writeFileSync(`${file}.new`, `${ENVIRONMENT}|Bob`);
    NodeFS.renameSync(`${file}.new`, file);
    const agent = strip.locator('[data-strip-label="agent"]');
    await agent.locator(`[data-agent-environment="${ENVIRONMENT}"]`).waitFor();
    assert.match(await agent.locator(".tabs__state").innerText(), label);
    // No bar over the window any more: the top bar keeps its place over the page.
    assert.deepInclude(await stripBounds(app), { y: 0, height: 46 });
    // The status column does not open for the agent's work (Matěj, 2026-11-23): only the label says it.
    const columnShown = () =>
      app.evaluate(({ BaseWindow }) => {
        const local = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null)
          ?.contentView.children[0];
        return local?.getVisible() === true && (local?.getBounds().width ?? 0) > 0;
      });
    assert.isFalse(await columnShown());
    // Opened by the person in a window narrower than the column, the column takes the window and
    // shows Agent Desktop's section with Stop first.
    await strip.evaluate(() => window.lazurio.setStatusPanel(true));
    assert.isTrue(await columnShown());
    await app.evaluate(({ BaseWindow }) => {
      const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      main?.setMinimumSize(100, 100);
      main?.setContentSize(320, 480);
      main?.contentView.emit("bounds-changed");
    });
    assert.isTrue(await shell.locator('[data-action="device-stop"]').first().isVisible());
    await app.evaluate(({ BaseWindow }) => {
      const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      main?.setContentSize(1280, 800);
      main?.contentView.emit("bounds-changed");
    });
    await strip.evaluate(() => window.lazurio.setStatusPanel(false));
    assert.isFalse(await columnShown());
    await windowShot(app, `adwin61-main-${tag}.png`);
    await screenshot(strip, `adwin61-strip-${tag}.png`);
    // "?" opens the bubble "Status" over the page: the strip's view grows, the page keeps its place.
    const pageTop = () =>
      app.evaluate(({ BaseWindow }) => {
        const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
        return main?.contentView.children[1]?.getBounds().y ?? null;
      });
    await agent.locator('[data-action="status-bubble"]').click();
    const bubble = strip.locator("[data-status-bubble]");
    await bubble.locator('[data-bubble-item="agent"]').waitFor();
    assert.match(await bubble.innerText(), bubbleSentence);
    await expect.poll(async () => (await stripBounds(app))?.height ?? 0).toBeGreaterThan(46);
    assert.strictEqual(await pageTop(), 46);
    await windowShot(app, `adwin61-bubble-${tag}.png`);
    await strip.keyboard.press("Escape");
    await bubble.waitFor({ state: "detached" });
    await expect.poll(async () => (await stripBounds(app))?.height).toBe(46);
    // In a low window the bubble fits the room under the strip and scrolls, so its last line, the
    // way to the app's status, can still be reached.
    const resize = (width: number, height: number) =>
      app.evaluate(
        ({ BaseWindow }, [w, h]) => {
          const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
          main?.setContentSize(w, h);
          main?.contentView.emit("bounds-changed");
        },
        [width, height] as const,
      );
    await resize(760, 140);
    await agent.locator('[data-action="status-bubble"]').click();
    await bubble.locator('[data-action="status-show"]').waitFor({ state: "attached" });
    await expect
      .poll(() =>
        bubble.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
          const link = element.querySelector('[data-action="status-show"]');
          return (link?.getBoundingClientRect().bottom ?? Infinity) <= innerHeight;
        }),
      )
      .toBe(true);
    assert.isAtMost((await stripBounds(app))?.height ?? Infinity, 140);
    await strip.keyboard.press("Escape");
    await bubble.waitFor({ state: "detached" });
    await resize(1280, 800);
    // Agent Desktop's window from the View menu, once however often it is asked for.
    const openAgentDesktop = () =>
      app.evaluate(({ Menu }) => {
        const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []);
        items?.find((item) => item.label === "Agent Desktop…")?.click();
      });
    await openAgentDesktop();
    const panel = await localPage(app, "view=agent-desktop");
    await panel.locator('section[data-device-state="ready"]').waitFor();
    await panel.locator(`[data-device-agent="${ENVIRONMENT}"]`).waitFor();
    await openAgentDesktop();
    const titles = await app.evaluate(({ BaseWindow }) =>
      BaseWindow.getAllWindows().map((each) => each.getTitle()),
    );
    assert.lengthOf(titles, 2);
    assert.include(titles, "Agent Desktop");
    await screenshot(panel, `adwin61-window-${tag}.png`);
  });

  it("stops the agent from the strip, and the label goes", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    assert.match(await strip.locator('[data-action="device-stop"]').innerText(), stop);
    await strip.locator('[data-action="device-stop"]').click();
    await strip.locator('[data-strip-label="agent"]').waitFor({ state: "detached" });
    assert.include(stderr.join(""), "lazurio-fake-device stop-agent");
    assert.deepInclude(await stripBounds(app), { y: 0, height: 46 });
  });

  // Last: it ends the Device helper. Lost in the middle of an agent's work, with the Agent Desktop
  // window closed, the warning still shows there, since the label goes with the agent.
  it("opens the Agent Desktop window with the warning when the helper is lost while an agent works", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    const file = NodePath.join(userData, "agent");
    NodeFS.writeFileSync(`${file}.new`, `${ENVIRONMENT}|Bob`);
    NodeFS.renameSync(`${file}.new`, file);
    await strip.locator(`[data-agent-environment="${ENVIRONMENT}"]`).waitFor();
    // Playwright learns of a closed page over its own connection, later on Windows: the old
    // window's page must be closed for it too, or the lookup below finds that page again.
    const oldPanels = app.windows().filter((page) => page.url().includes("view=agent-desktop"));
    const oldClosed = Promise.all(
      oldPanels.map((page) => (page.isClosed() ? undefined : page.waitForEvent("close"))),
    );
    await app.evaluate(async ({ BaseWindow }) => {
      const panels = BaseWindow.getAllWindows().filter((each) => each.getParentWindow() !== null);
      await Promise.all(
        panels.map(
          (each) =>
            new Promise<void>((resolve) => {
              each.once("closed", () => resolve());
              each.close();
            }),
        ),
      );
    });
    await oldClosed;
    const pid: unknown = await app.evaluate(() =>
      Reflect.get(Reflect.get(globalThis, "lazurioAppE2eHelperPids") ?? {}, "lazurio-device"),
    );
    if (typeof pid !== "number") return assert.fail("the app named no PID of its Device helper");
    process.kill(pid, "SIGKILL");
    const panel = await localPage(app, "view=agent-desktop");
    await panel.locator('[data-device-state="lost"] [data-device-problem="lost"]').waitFor();
    await strip.locator('[data-strip-label="agent"]').waitFor({ state: "detached" });
    const shown = await app.evaluate(({ BaseWindow }) => {
      const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      return {
        window: main?.isVisible() === true,
        column: main?.contentView.children[0]?.getVisible() === true,
        panel: BaseWindow.getAllWindows().some(
          (each) => each.getParentWindow() !== null && each.isVisible(),
        ),
      };
    });
    assert.deepStrictEqual(shown, { window: true, column: false, panel: true });
  });
});
