import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Electron from "electron";

import { TABS_CHANGED_CHANNEL } from "../shared/bridge.ts";

import { registerIsolatedLocalView, registerView } from "./Hardening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import { localViewOptions } from "./MainWindow.ts";
import { FRAME_COLOR, FRAME_WIDTH } from "./EnvironmentFrame.ts";
import { chatViewOptions } from "./NativeChatView.ts";
import { makePanelRequests } from "./PanelRequests.ts";
import { roomView, takeBubble } from "./StripBubbles.ts";
import { panelViewOptions } from "./PanelSessions.ts";
import { TOPBAR_HEIGHT, unifiedLayout } from "./UnifiedLayout.ts";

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
// The most the top bar's bubble takes over Chat, as the main window's strip (MainWindow.ts).
const BUBBLE_MAX = 480;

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
  // The person chose another Environment: a panel shown or opening closes, and opens again on it.
  readonly environmentChanged: () => void;
}

export const make = Effect.fn("NativeChatPanel.make")(function* (options: NativeChatPanelOptions) {
  let current = Option.none<{
    readonly window: Electron.BaseWindow;
    readonly layout: () => void;
    // Keeps the top bar over Chat and the panel, where its bubble opens.
    readonly raiseTopbar: () => void;
  }>();
  // The right panel's view while it shows, and its openings whose page is being had.
  let panel = Option.none<Electron.WebContentsView>();
  const requests = makePanelRequests();
  // The frame's tone: the window's background shows it around the views, inset by FRAME_WIDTH.
  let frame: "blue" | "red" | null = null;
  // The open window's top bar learns its room again when the frame comes or goes.
  let frameChanged = () => {};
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

    // Transparent, so that below its bar Chat shows until the strip label's bubble opens there.
    const topbar = new Electron.WebContentsView(localViewOptions(options.shellPreloadPath));
    topbar.setBackgroundColor("#00000000");
    registerView(topbar.webContents, "Local");
    options.topbarCreated(topbar.webContents);
    window.contentView.addChildView(view);
    window.contentView.addChildView(topbar);
    const raiseTopbar = () => window.contentView.addChildView(topbar);
    let bubble = 0;
    const layout = () => {
      const bounds = unifiedLayout(
        window.contentView.getBounds(),
        Option.isSome(panel),
        frame === null ? 0 : FRAME_WIDTH,
        bubble,
      );
      topbar.setBounds(bounds.topbar);
      view.setBounds(bounds.chat);
      if (Option.isSome(panel) && bounds.panel !== undefined) panel.value.setBounds(bounds.panel);
    };
    layout();
    window.contentView.on("bounds-changed", layout);
    // The strip label's bubble asks for its height and learns its room (StripBubbles.ts): the bar
    // grows over Chat, never past the window, and the bubble scrolls within its room.
    // Inside the 0248 frame the views stand FRAME_WIDTH from each edge.
    const room = () =>
      Math.max(
        0,
        window.contentView.getBounds().height -
          TOPBAR_HEIGHT -
          (frame === null ? 0 : 2 * FRAME_WIDTH),
      );
    let roomSaid = -1;
    const sayRoom = () => {
      const now = room();
      if (now === roomSaid || topbar.webContents.isDestroyed()) return;
      roomSaid = now;
      topbar.webContents.send(TABS_CHANGED_CHANNEL, roomView(now));
    };
    takeBubble(topbar.webContents, {
      resize: (height) => {
        bubble = Number.isFinite(height)
          ? Math.max(0, Math.min(BUBBLE_MAX, Math.round(height)))
          : 0;
        raiseTopbar();
        layout();
      },
      room,
    });
    window.contentView.on("bounds-changed", sayRoom);
    frameChanged = sayRoom;
    window.on("closed", () => {
      // The panel's page goes with the window, as Chat and the top bar do.
      const shown = Option.toArray(panel);
      panel = Option.none();
      requests.reset();
      for (const each of [view, topbar, ...shown]) {
        if (!each.webContents.isDestroyed()) each.webContents.close();
      }
      current = Option.none();
    });
    current = Option.some({ window, layout, raiseTopbar });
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
        current.value.raiseTopbar();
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
    frameChanged();
  };

  const environmentChanged: NativeChatPanel["environmentChanged"] = () => {
    const shown = Option.isSome(panel) || requests.waiting();
    // An opening still waiting would show the earlier Environment's page: it is called off.
    requests.reset();
    closePanel();
    if (shown) togglePanel();
  };

  return {
    open,
    panelOpen,
    removeMenu,
    visible,
    togglePanel,
    setFrame,
    environmentChanged,
  } satisfies NativeChatPanel;
});
