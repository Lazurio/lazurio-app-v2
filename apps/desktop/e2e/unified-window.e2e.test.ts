// End-to-end: the unified window of Native Chat's flag (round 6, docs/prototype/unified-window): the
// top bar, a local page of the app in defaultSession; Chat in the verified account's partition; and
// the right panel, opened and closed from the menu, in an Environment's panel session beside Chat,
// or over Chat's right side in a narrow window (UnifiedLayout.ts).
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const ENVIRONMENT = "00000000-0000-4000-8000-0000000e0001";
let auth: FakeAuthHarness;
let app: ElectronApplication | undefined;
let userData: string | undefined;

beforeAll(async () => {
  auth = await startFakeAuth();
});

afterAll(async () => {
  await app?.close();
  if (userData !== undefined) removeUserData(userData);
  await auth.close();
});

// The unified window's views as the main process holds them: each one's address, session and
// bounds, the window's content size, and whether the panel shows.
const views = (running: ElectronApplication, chatPartition: string) =>
  running.evaluate(({ BaseWindow, session }, partition) => {
    const window = BaseWindow.getAllWindows().find((each) =>
      each.contentView.children.some(
        (child) =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar"),
      ),
    );
    if (window === undefined) return null;
    const chat = session.fromPartition(partition);
    return {
      visible: window.isVisible(),
      size: window.contentView.getBounds(),
      views: window.contentView.children
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        // Exclude the right panel's Waiting cover (local defaultSession view other than topbar).
        .filter(
          (view) =>
            view.webContents.session !== session.defaultSession ||
            view.webContents.getURL().includes("view=unified-topbar"),
        )
        .map((view) => {
          const contents = view.webContents;
          const storage = (contents.session.getStoragePath() ?? "").replaceAll("\\", "/");
          const kind =
            contents.session === session.defaultSession
              ? "default"
              : contents.session === chat
                ? "chat"
                : storage.includes("/lazurio-panel-")
                  ? "panel"
                  : contents.session.storagePath === null
                    ? "memory"
                    : "other";
          // The test's Launchpad has no host to load from, so the address it started with.
          const started = (globalThis as { started?: Record<number, string> }).started;
          const url = contents.getURL() || started?.[contents.id] || "";
          return { url, kind, bounds: view.getBounds() };
        }),
    };
  }, chatPartition);

// Asks the main process until the unified window's views satisfy `ready`; each ask is a round trip.
const viewsWhen = async (
  running: ElectronApplication,
  chatPartition: string,
  ready: (found: NonNullable<Awaited<ReturnType<typeof views>>>) => boolean,
) => {
  for (;;) {
    const found = await views(running, chatPartition);
    if (found !== null && ready(found)) return found;
  }
};

type Views = NonNullable<Awaited<ReturnType<typeof views>>>["views"];
// The views by their role, not their order: the top bar stands over the others for its bubble.
const topbarOf = (found: Views) => found.find((view) => view.url.includes("view=unified-topbar"));
const chatOf = (found: Views) => found.find((view) => view.kind === "chat");
const panelOf = (found: Views) => found.find((view) => view.kind === "panel");

const toggleRightPanel = (running: ElectronApplication) =>
  running.evaluate(({ Menu }) => {
    const walk = (items: ReadonlyArray<Electron.MenuItem>): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (item.label === "Right panel" || item.label === "Pravý panel") return item;
        const found =
          item.submenu === null || item.submenu === undefined
            ? undefined
            : walk(item.submenu.items);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    const item = walk(Menu.getApplicationMenu()?.items ?? []);
    if (item === undefined) throw new Error("no right panel's menu item");
    item.click();
  });

const resize = (running: ElectronApplication, width: number, height: number) =>
  running.evaluate(
    ({ BaseWindow }, [w, h]) => {
      for (const window of BaseWindow.getAllWindows()) {
        if (window.contentView.children.length >= 2) window.setContentSize(w, h);
      }
    },
    [width, height] as const,
  );

describe("the unified window", () => {
  it("shows the top bar and Chat, and the right panel beside Chat or over it when narrow", async () => {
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
        LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
        LAZURIO_APP_NATIVE_CHAT: "true",
        LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
          {
            id: ENVIRONMENT,
            kind: "work",
            baseHost: "env-work-01.example.lazurio.io",
            apps: ["launchpad", "t3code"],
            state: "active",
          },
        ]),
      },
    });
    const chatPartition = await auth.signIn(app);

    // Wait until the window is actually shown before resizing: macOS clamps a hidden window to its
    // 1024×768 runner display on first show, and 1000×600 fits inside every CI display while staying
    // above the 780 px wide/narrow breakpoint.
    await viewsWhen(app, chatPartition, (found) => found.views.length === 2 && found.visible);
    await resize(app, 1000, 600);
    const closed = await viewsWhen(
      app,
      chatPartition,
      (found) => found.views.length === 2 && found.size.width === 1000 && found.size.height === 600,
    );
    const topbar = topbarOf(closed.views);
    const chat = chatOf(closed.views);
    assert.include(topbar?.url, "lazurio-app://shell/index.html?view=unified-topbar");
    assert.strictEqual(topbar?.kind, "default");
    assert.deepStrictEqual(topbar?.bounds, { x: 0, y: 0, width: 1000, height: 46 });
    assert.strictEqual(chat?.kind, "chat");
    assert.deepStrictEqual(chat?.bounds, { x: 0, y: 46, width: 1000, height: 554 });

    // The panel opens beside Chat, on the Environment's Launchpad, in the own Environment's panel
    // partition (distinct from defaultSession and the verified account's Chat partition).
    await app.evaluate(({ app: electronApp }) => {
      const started: Record<number, string> = {};
      (globalThis as { started?: Record<number, string> }).started = started;
      electronApp.on("web-contents-created", (_event, contents) => {
        contents.on("did-start-navigation", (details) => {
          if (details.isMainFrame) started[contents.id] ??= details.url;
        });
      });
    });
    await toggleRightPanel(app);
    const wide = await viewsWhen(
      app,
      chatPartition,
      (found) => found.views.length === 3 && (panelOf(found.views)?.url ?? "") !== "",
    );
    assert.strictEqual(wide.size.width, 1000);
    assert.strictEqual(wide.size.height, 600);
    const panel = panelOf(wide.views);
    assert.strictEqual(panel?.url, "https://launchpad.env-work-01.example.lazurio.io/");
    assert.strictEqual(panel?.kind, "panel");
    assert.deepStrictEqual(panel?.bounds, { x: 530, y: 46, width: 470, height: 554 });
    assert.deepStrictEqual(chatOf(wide.views)?.bounds, { x: 0, y: 46, width: 530, height: 554 });

    // Narrow, the panel lies over Chat's right side and Chat keeps the window's width.
    await resize(app, 700, 600);
    const narrow = await viewsWhen(
      app,
      chatPartition,
      (found) => found.size.width === 700 && found.size.height === 600,
    );
    assert.deepStrictEqual(chatOf(narrow.views)?.bounds, { x: 0, y: 46, width: 700, height: 554 });
    assert.deepStrictEqual(panelOf(narrow.views)?.bounds, {
      x: 320,
      y: 46,
      width: 380,
      height: 554,
    });

    // A second toggle closes it, and Chat takes the window again.
    await toggleRightPanel(app);
    const again = await viewsWhen(app, chatPartition, (found) => found.views.length === 2);
    assert.deepStrictEqual(chatOf(again.views)?.bounds, { x: 0, y: 46, width: 700, height: 554 });

    // Closing the window with the panel open leaves no page of the panel running.
    await toggleRightPanel(app);
    await viewsWhen(app, chatPartition, (found) => found.views.length === 3);
    const left = await app.evaluate(async ({ BaseWindow, webContents }) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .includes("view=unified-topbar"),
        ),
      );
      if (window === undefined) throw new Error("no unified window");
      // The panel's page and any Waiting cover it opened must both end with the window.
      const views = window.contentView.children.filter(
        (child): child is Electron.WebContentsView => "webContents" in child,
      );
      const panel = views.find((view) =>
        (view.webContents.session.getStoragePath() ?? "")
          .replaceAll("\\", "/")
          .includes("/lazurio-panel-"),
      )?.webContents;
      if (panel === undefined) throw new Error("no right panel to close with the window");
      const waiting = views.find((view) =>
        view.webContents.getURL().includes("#waiting"),
      )?.webContents;
      const watchedIds = [panel.id, ...(waiting === undefined ? [] : [waiting.id])];
      const ended = Promise.all(
        [panel, ...(waiting === undefined ? [] : [waiting])].map(
          (wc) =>
            new Promise<void>((resolve) => {
              if (wc.isDestroyed()) return resolve();
              wc.once("destroyed", () => resolve());
            }),
        ),
      );
      await new Promise<void>((resolve) => {
        window.once("closed", () => resolve());
        // The single main window hides on close (Lifecycle.closeStep); destroy() exercises its
        // real "closed" teardown so panel and Waiting views must end cleanly.
        window.destroy();
      });
      // A page closes on its own time: the panel and its cover must end, or the test times out.
      await ended;
      return watchedIds.filter((id) => {
        const found = webContents.fromId(id);
        return found !== undefined && !found.isDestroyed();
      }).length;
    });
    assert.strictEqual(left, 0);
  });
});
