import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Electron from "electron";

import { registerIsolatedLocalView, registerView } from "./Hardening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import { localViewOptions } from "./MainWindow.ts";
import { chatViewOptions, type NativeChatBridge } from "./NativeChatView.ts";
import { FRAME_COLOR, FRAME_WIDTH } from "./EnvironmentFrame.ts";
import { makePanelRequests } from "./PanelRequests.ts";
import { panelViewOptions } from "./PanelSessions.ts";
import { unifiedLayout } from "./UnifiedLayout.ts";

// The unified window of Native Chat's flag (round 6, docs/prototype/unified-window): the top bar, a
// local page with the app's bridge; Chat, pinned to `persist:lazurio-chat` with `chat-preload`; and
// the right panel the person opens, in its Environment's panel session (PanelSessions.ts) without a
// preload.

const NATIVE_CHAT_PAGE = LOCAL_ENTRY;
const TOPBAR_PAGE = `${LOCAL_ENTRY}?view=unified-topbar`;
const WIDTH = 1280;
const HEIGHT = 820;
const MIN_WIDTH = 390;
const MIN_HEIGHT = 420;
const BACKGROUND = "#111318";

// What the right panel shows: the page and the session it gets.
interface PanelPage {
  readonly session: Electron.Session;
  readonly address: string;
}

export interface NativeChatPanelOptions {
  readonly preloadPath: string;
  // The app's own preload, for the top bar.
  readonly shellPreloadPath: string;
  readonly title: string;
  readonly parent: () => Option.Option<Electron.BaseWindow>;
  readonly bridge: NativeChatBridge;
  // The page of the Environment the panel opens on, none without one the person may open.
  readonly panelPage: () => Promise<Option.Option<PanelPage>>;
  // The panel's page could not be had: the panel stays closed, and the app logs why.
  readonly panelFailed: (cause: unknown) => void;
  // The top bar's page, which alone may ask the shell's bridge (ShellBridge.ts), and the panel
  // having opened or closed.
  readonly topbarCreated: (contents: Electron.WebContents) => void;
  readonly panelChanged: () => void;
}

export interface NativeChatPanel {
  readonly open: () => void;
  readonly panelOpen: () => boolean;
  readonly removeMenu: () => void;
  readonly visible: () => boolean;
  // Opens the right panel beside Chat, or closes it; opens the window first.
  readonly togglePanel: () => void;
  // The 0248 frame around the window (EnvironmentFrame.ts), none around the person's own.
  readonly setFrame: (tone: "blue" | "red" | null) => void;
}

export const make = Effect.fn("NativeChatPanel.make")(function* (options: NativeChatPanelOptions) {
  let current = Option.none<{
    readonly window: Electron.BaseWindow;
    readonly webContentsId: number;
    readonly layout: () => void;
  }>();
  // The right panel's view while it shows, and its openings whose page is being had.
  let panel = Option.none<Electron.WebContentsView>();
  const requests = makePanelRequests();
  // The frame's tone: the window's background shows it around the views, inset by FRAME_WIDTH.
  let frame: "blue" | "red" | null = null;
  const frameColor = () => (frame === null ? BACKGROUND : FRAME_COLOR[frame]);
  const closePanel = () => {
    if (Option.isNone(panel)) return;
    const view = panel.value;
    panel = Option.none();
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      current.value.window.contentView.removeChildView(view);
      current.value.layout();
    }
    if (!view.webContents.isDestroyed()) view.webContents.close();
    options.panelChanged();
  };

  const close = () => {
    closePanel();
    if (Option.isSome(current)) {
      options.bridge.unregisterChatView(current.value.webContentsId);
      if (!current.value.window.isDestroyed()) current.value.window.destroy();
    }
    current = Option.none();
  };
  yield* Effect.addFinalizer(() => Effect.sync(close));

  const open: NativeChatPanel["open"] = () => {
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      const { window } = current.value;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return;
    }
    const parent = Option.getOrUndefined(options.parent());
    const window = new Electron.BaseWindow({
      width: WIDTH,
      height: HEIGHT,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      ...(parent === undefined || parent.isDestroyed() ? {} : { parent }),
      show: false,
      title: options.title,
      backgroundColor: frameColor(),
    });
    window.removeMenu();
    const view = new Electron.WebContentsView(chatViewOptions(options.preloadPath));
    view.setBackgroundColor(BACKGROUND);
    registerIsolatedLocalView(view.webContents);
    const webContentsId = view.webContents.id;
    options.bridge.registerChatView(webContentsId);

    const unregister = () => {
      options.bridge.unregisterChatView(webContentsId);
    };
    view.webContents.once("destroyed", unregister);

    const topbar = new Electron.WebContentsView(localViewOptions(options.shellPreloadPath));
    topbar.setBackgroundColor(BACKGROUND);
    registerView(topbar.webContents, "Local");
    options.topbarCreated(topbar.webContents);
    window.contentView.addChildView(topbar);
    window.contentView.addChildView(view);
    const layout = () => {
      const bounds = unifiedLayout(
        window.contentView.getBounds(),
        Option.isSome(panel),
        frame === null ? 0 : FRAME_WIDTH,
      );
      topbar.setBounds(bounds.topbar);
      view.setBounds(bounds.chat);
      if (Option.isSome(panel) && bounds.panel !== undefined) panel.value.setBounds(bounds.panel);
    };
    layout();
    window.contentView.on("bounds-changed", layout);
    window.on("closed", () => {
      unregister();
      // The panel's page goes with the window, as Chat and the top bar do.
      const shown = Option.toArray(panel);
      panel = Option.none();
      requests.reset();
      for (const each of [view, topbar, ...shown]) {
        if (!each.webContents.isDestroyed()) each.webContents.close();
      }
      current = Option.none();
    });
    current = Option.some({ window, webContentsId, layout });
    void topbar.webContents.loadURL(TOPBAR_PAGE);
    view.webContents.once("did-finish-load", () => {
      if (window.isDestroyed()) return;
      window.show();
      window.focus();
    });
    void view.webContents.loadURL(NATIVE_CHAT_PAGE);
  };

  const removeMenu = () => {
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      current.value.window.removeMenu();
    }
  };

  const visible = () =>
    Option.isSome(current) &&
    !current.value.window.isDestroyed() &&
    current.value.window.isVisible() &&
    !current.value.window.isMinimized();

  // A page of Lazurio in the panel session of its Environment, over Chat's right side when the
  // window is narrow (UnifiedLayout.ts); a second toggle closes it.
  const togglePanel: NativeChatPanel["togglePanel"] = () => {
    if (Option.isSome(panel)) return closePanel();
    // A toggle while the page is being had calls the opening off (PanelRequests.ts).
    const id = requests.toggle();
    if (id === undefined) return;
    open();
    void options.panelPage().then(
      (page) => {
        if (!requests.settle(id)) return;
        if (Option.isNone(page) || Option.isNone(current) || current.value.window.isDestroyed())
          return;
        if (Option.isSome(panel)) return;
        const view = new Electron.WebContentsView(panelViewOptions(page.value.session));
        view.setBackgroundColor(BACKGROUND);
        registerView(view.webContents, "Lazurio");
        panel = Option.some(view);
        current.value.window.contentView.addChildView(view);
        current.value.layout();
        options.panelChanged();
        void view.webContents.loadURL(page.value.address);
      },
      (cause: unknown) => {
        requests.fail(id);
        options.panelFailed(cause);
      },
    );
  };

  const panelOpen = () => Option.isSome(panel);

  const setFrame: NativeChatPanel["setFrame"] = (tone) => {
    if (tone === frame) return;
    frame = tone;
    if (Option.isNone(current) || current.value.window.isDestroyed()) return;
    current.value.window.setBackgroundColor(frameColor());
    current.value.layout();
  };

  return {
    open,
    panelOpen,
    removeMenu,
    visible,
    togglePanel,
    setFrame,
  } satisfies NativeChatPanel;
});
