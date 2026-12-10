import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import type { PageOutcome } from "../shared/bridge.ts";
import type { FirstPageTarget } from "../shared/pageProblem.ts";

import { onOpenInView, registerIsolatedLocalView, registerView } from "./Hardening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import { localViewOptions } from "./MainWindow.ts";
import { FRAME_COLOR, FRAME_WIDTH } from "./EnvironmentFrame.ts";
import type { NativeChatRelay } from "./NativeChatRelay.ts";
import { chatViewOptions } from "./NativeChatView.ts";
import { makePanelOpenings } from "./PanelRequests.ts";
import { panelViewOptions } from "./PanelSessions.ts";
import {
  liveContents,
  loadRemote,
  STALLED_NAVIGATION_AFTER,
  watchPage,
  type PageWatch,
} from "./RemotePageWatch.ts";
import { TOPBAR_HEIGHT, unifiedLayout } from "./UnifiedLayout.ts";

// The unified window (round 6 + round 7.2): the top bar (`ShellBridge`), optional Chat in
// `persist:lazurio-chat` with `chat-preload`, and the right panel with `watchPage`/`loadRemote`,
// `Waiting` tailnet cover, `Hardening.onOpenInView` (including `about:blank`), and `pageShown`.

const NATIVE_CHAT_PAGE = LOCAL_ENTRY;
const TOPBAR_PAGE = `${LOCAL_ENTRY}?view=unified-topbar`;
const WIDTH = 1280;
const HEIGHT = 820;
const MIN_WIDTH = 390;
const MIN_HEIGHT = 420;
const BACKGROUND = "#111318";
// The most the top bar's bubble takes over Chat/panel, matching MainWindow.
const BUBBLE_MAX = 480;

// What the right panel shows: the page, its session, and what its Waiting "First page" button targets.
interface PanelPage {
  readonly session: Electron.Session;
  readonly address: string;
  readonly firstTarget?: FirstPageTarget;
}

interface ActiveRightPanel {
  readonly view: Electron.WebContentsView;
  readonly session: Electron.Session;
  readonly scope: Scope.Closeable;
  watch: PageWatch | undefined;
  cover: string | undefined;
  waiting: Electron.WebContentsView | undefined;
  coverLoaded: string | undefined;
  coverLoading: string | undefined;
}

export interface NativeChatPanelOptions {
  readonly preloadPath: string;
  // The app's own preload, for the top bar and the panel's Waiting cover.
  readonly shellPreloadPath: string;
  readonly title: string;
  // When false, Chat is omitted and the right panel fills the full window width on Overview.
  readonly chatEnabled?: boolean;
  readonly parent: () => Option.Option<Electron.BaseWindow>;
  readonly relay: Pick<NativeChatRelay, "registerChatView" | "unregisterChatView">;
  // The page of the Environment the panel opens on, or Overview fallback when catalog is empty.
  readonly panelPage: () => Promise<Option.Option<PanelPage>>;
  // The panel's page could not be had: the panel stays closed, and the app logs why.
  readonly panelFailed: (cause: unknown) => void;
  // The top bar's page, which alone may ask ShellBridge, and state changes for ShellBridge.
  readonly topbarCreated: (contents: Electron.WebContents) => void;
  readonly panelChanged: () => void;
  // Remote-page lifecycle hooks shared with the main window.
  readonly whenReachable: (url: string) => Effect.Effect<void>;
  readonly servedByTailnet: (address: string) => boolean;
  readonly servingTailnet: (address: string) => string | undefined;
  readonly networkMissing: () => boolean;
  readonly navigationStallAfter?: Duration.Duration;
  readonly pageShown: (url: string, session: Electron.Session) => void;
  readonly pageOutcome: (outcome: PageOutcome) => void;
  readonly historyChanged: () => void;
}

export interface NativeChatPanel {
  readonly open: () => void;
  readonly panelOpen: () => boolean;
  readonly removeMenu: () => void;
  readonly visible: () => boolean;
  readonly focused: () => boolean;
  // Opens the right panel beside Chat (or full width without Chat), or closes it; opens window first.
  readonly togglePanel: () => void;
  // The 0248 frame around the window (EnvironmentFrame.ts), none around the person's own.
  readonly setFrame: (tone: "blue" | "red" | null) => void;
  // The person chose another Environment: a panel shown or opening closes, and opens again on it.
  readonly environmentChanged: () => void;
  // Height under the unified top bar for its status bubble (served by ShellBridge).
  readonly bubbleRoom: (senderId: number) => number | undefined;
  readonly setBubble: (senderId: number, height: number) => void;
  // Whether `senderId` is a local view of this window (top bar or Waiting cover, for status/Copy).
  readonly ownsLocalSender: (senderId: number) => boolean;
  // Whether `senderId` is this window's active Waiting cover (for WindowIpc retry/first routing).
  readonly ownsWaitingSender: (senderId: number) => boolean;
  readonly retryPage: () => Promise<void>;
  readonly firstPage: () => Promise<void>;
  readonly history: () => { readonly canGoBack: boolean; readonly canGoForward: boolean };
  readonly goBack: () => void;
  readonly goForward: () => void;
  readonly reloadPage: () => void;
}

export const make = Effect.fn("NativeChatPanel.make")(function* (options: NativeChatPanelOptions) {
  const managerScope = yield* Scope.Scope;
  const services = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(services);
  const runFork = Effect.runForkWith(services);
  const chatShown = options.chatEnabled ?? true;

  let current = Option.none<{
    readonly window: Electron.BaseWindow;
    readonly topbarId: number;
    readonly room: () => number;
    readonly setBubble: (height: number) => void;
    readonly layout: () => void;
    // Keeps the top bar over Chat and the panel, where its bubble opens.
    readonly raiseTopbar: () => void;
    readonly webContentsId: number | undefined;
  }>();
  // The right panel's view, its cover watch, and any active Waiting cover.
  let panel = Option.none<ActiveRightPanel>();
  // The frame's tone: the window's background shows it around the views, inset by FRAME_WIDTH.
  let frame: "blue" | "red" | null = null;
  // The open window's top bar learns its room again when the frame comes or goes.
  let frameChanged = () => {};
  const frameColor = () => (frame === null ? BACKGROUND : FRAME_COLOR[frame]);

  const removeWaitingView = (active: ActiveRightPanel) => {
    const waiting = active.waiting;
    if (waiting === undefined) return;
    active.waiting = undefined;
    active.coverLoaded = undefined;
    active.coverLoading = undefined;
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      if (current.value.window.contentView.children.includes(waiting)) {
        current.value.window.contentView.removeChildView(waiting);
      }
    }
    liveContents(waiting)?.close();
  };

  const catchReloadKey = (contents: Electron.WebContents, active: ActiveRightPanel) => {
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.key !== "F5") return;
      if (input.control || input.alt || input.meta || input.shift) return;
      event.preventDefault();
      active.watch?.reload();
    });
  };

  const syncPanelCover = (active: ActiveRightPanel) => {
    if (Option.isNone(current) || current.value.window.isDestroyed()) return;
    if (Option.isNone(panel) || panel.value !== active) return;
    const { window, layout, raiseTopbar } = current.value;
    const want = active.cover;
    if (want === undefined) {
      removeWaitingView(active);
      active.view.setVisible(true);
      return;
    }
    if (active.waiting === undefined) {
      const waiting = new Electron.WebContentsView(localViewOptions(options.shellPreloadPath));
      waiting.setBackgroundColor(BACKGROUND);
      registerView(waiting.webContents, "Local");
      catchReloadKey(waiting.webContents, active);
      waiting.setVisible(false);
      active.waiting = waiting;
      window.contentView.addChildView(waiting);
      raiseTopbar();
      layout();
    }
    const waiting = active.waiting;
    if (active.coverLoaded === want) {
      if (!window.contentView.children.includes(waiting)) {
        window.contentView.addChildView(waiting);
      }
      waiting.setVisible(true);
      active.view.setVisible(false);
      raiseTopbar();
      layout();
      return;
    }
    if (active.coverLoading === want) return;
    active.coverLoading = want;
    const contents = liveContents(waiting);
    if (contents === undefined) return;
    const loaded = () => {
      if (Option.isNone(panel) || panel.value !== active || active.coverLoading !== want) return;
      active.coverLoading = undefined;
      active.coverLoaded = want;
      syncPanelCover(active);
    };
    if (contents.getURL() === want) loaded();
    else void contents.loadURL(want).then(loaded, loaded);
  };
  const closePanel = () => {
    if (Option.isNone(panel)) return;
    const active = panel.value;
    panel = Option.none();
    runFork(Scope.close(active.scope, Exit.void));
    removeWaitingView(active);
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      if (current.value.window.contentView.children.includes(active.view)) {
        current.value.window.contentView.removeChildView(active.view);
      }
      current.value.layout();
    }
    liveContents(active.view)?.close();
    options.pageOutcome({ outcome: "none" });
    options.panelChanged();
    options.historyChanged();
  };

  const close = () => {
    closePanel();
    if (Option.isSome(current)) {
      if (current.value.webContentsId !== undefined) {
        options.relay.unregisterChatView(current.value.webContentsId);
      }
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

    let chatView: Electron.WebContentsView | undefined;
    let webContentsId: number | undefined;
    const unregister = () => {
      if (webContentsId !== undefined) options.relay.unregisterChatView(webContentsId);
    };
    if (chatShown) {
      chatView = new Electron.WebContentsView(chatViewOptions(options.preloadPath));
      chatView.setBackgroundColor(BACKGROUND);
      registerIsolatedLocalView(chatView.webContents);
      webContentsId = chatView.webContents.id;
      options.relay.registerChatView(chatView.webContents);
      chatView.webContents.once("destroyed", unregister);
      window.contentView.addChildView(chatView);
    }

    // Transparent, so below its bar Chat/panel shows until the strip label's bubble opens there.
    const topbar = new Electron.WebContentsView(localViewOptions(options.shellPreloadPath));
    topbar.setBackgroundColor("#00000000");
    registerView(topbar.webContents, "Local");
    const topbarId = topbar.webContents.id;
    options.topbarCreated(topbar.webContents);
    window.contentView.addChildView(topbar);
    const raiseTopbar = () => window.contentView.addChildView(topbar);
    let bubble = 0;
    const layout = () => {
      if (window.isDestroyed()) return;
      const bounds = unifiedLayout(
        window.contentView.getBounds(),
        Option.isSome(panel),
        frame === null ? 0 : FRAME_WIDTH,
        bubble,
        chatShown,
      );
      topbar.setBounds(bounds.topbar);
      chatView?.setBounds(bounds.chat);
      if (Option.isSome(panel) && bounds.panel !== undefined) {
        panel.value.view.setBounds(bounds.panel);
        panel.value.waiting?.setBounds(bounds.panel);
      }
    };
    // Inside the 0248 frame the views stand FRAME_WIDTH from each edge.
    const room = () =>
      Math.max(
        0,
        window.contentView.getBounds().height -
          TOPBAR_HEIGHT -
          (frame === null ? 0 : 2 * FRAME_WIDTH),
      );
    const setBubble = (height: number) => {
      bubble = Number.isFinite(height) ? Math.max(0, Math.min(BUBBLE_MAX, Math.round(height))) : 0;
      raiseTopbar();
      layout();
    };
    layout();
    let roomSaid = room();
    const sayRoom = () => {
      const now = room();
      if (now !== roomSaid && !topbar.webContents.isDestroyed()) {
        roomSaid = now;
        options.panelChanged();
      }
    };
    window.contentView.on("bounds-changed", () => {
      layout();
      sayRoom();
    });
    frameChanged = sayRoom;
    window.on("closed", () => {
      frameChanged = () => {};
      unregister();
      const active = Option.getOrUndefined(panel);
      panel = Option.none();
      openings.reset();
      if (active !== undefined) {
        runFork(Scope.close(active.scope, Exit.void));
        liveContents(active.waiting)?.close();
        liveContents(active.view)?.close();
      }
      for (const each of [chatView, topbar]) {
        liveContents(each)?.close();
      }
      current = Option.none();
      options.pageOutcome({ outcome: "none" });
      options.panelChanged();
      options.historyChanged();
    });
    window.on("focus", () => options.historyChanged());
    window.on("blur", () => options.historyChanged());
    current = Option.some({
      window,
      topbarId,
      room,
      setBubble,
      layout,
      raiseTopbar,
      webContentsId,
    });
    const showWhenReady = chatView ?? topbar;
    showWhenReady.webContents.once("did-finish-load", () => {
      if (window.isDestroyed()) return;
      window.show();
      window.focus();
    });
    void topbar.webContents.loadURL(TOPBAR_PAGE);
    if (chatView !== undefined) {
      void chatView.webContents.loadURL(NATIVE_CHAT_PAGE);
    } else {
      openings.toggle();
    }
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

  const focused = () =>
    Option.isSome(current) &&
    !current.value.window.isDestroyed() &&
    current.value.window.isFocused();

  // Right panel host: loads a page of Lazurio with tailnet Waiting cover, same-view `window.open`
  // (including Launchpad's `about:blank`), and `pageShown` hooks; a second toggle closes it.
  const openings = makePanelOpenings({
    shown: () => Option.isSome(panel),
    page: options.panelPage,
    starting: () => open(),
    show: (page) => {
      if (Option.isNone(current) || current.value.window.isDestroyed()) return;
      const { window, layout, raiseTopbar } = current.value;
      const panelScope = runSync(Scope.fork(managerScope, "sequential"));
      const view = new Electron.WebContentsView(panelViewOptions(page.session));
      view.setBackgroundColor(BACKGROUND);
      const contents = view.webContents;
      registerView(contents, "Lazurio");
      onOpenInView(contents, (address) => {
        if (!contents.isDestroyed()) void contents.loadURL(address).catch(() => {});
      });
      const active: ActiveRightPanel = {
        view,
        session: page.session,
        scope: panelScope,
        watch: undefined,
        cover: undefined,
        waiting: undefined,
        coverLoaded: undefined,
        coverLoading: undefined,
      };
      const watch = runSync(
        Scope.provide(panelScope)(
          watchPage({
            remote: view,
            startAddress: page.address,
            // Return to this panel's own starting page so an Environment session never loads Overview.
            firstAddress: page.address,
            firstTarget: page.firstTarget ?? "environment",
            servedByTailnet: options.servedByTailnet,
            servingTailnet: options.servingTailnet,
            networkMissing: options.networkMissing,
            outcome: options.pageOutcome,
            coverChanged: (address) => {
              active.cover = address;
              syncPanelCover(active);
            },
            historyCleared: () => options.historyChanged(),
            stallAfter: options.navigationStallAfter ?? STALLED_NAVIGATION_AFTER,
          }),
        ),
      );
      active.watch = watch;
      contents.on("did-navigate", (_event, address, responseCode) => {
        if (responseCode > 0) options.pageShown(address, page.session);
        options.historyChanged();
      });
      contents.on("did-navigate-in-page", () => {
        options.historyChanged();
      });
      catchReloadKey(contents, active);
      panel = Option.some(active);
      window.contentView.addChildView(view);
      raiseTopbar();
      layout();
      options.panelChanged();
      options.historyChanged();
      runFork(
        Scope.provide(panelScope)(
          loadRemote(window, view, page.address, options.whenReachable, (url) =>
            active.watch?.waitsForNetwork(url),
          ),
        ),
      );
    },
    close: () => closePanel(),
    failed: options.panelFailed,
  });

  const panelOpen = () => Option.isSome(panel);

  const setFrame: NativeChatPanel["setFrame"] = (tone) => {
    if (tone === frame) return;
    frame = tone;
    if (Option.isNone(current) || current.value.window.isDestroyed()) return;
    current.value.window.setBackgroundColor(frameColor());
    current.value.layout();
    frameChanged();
  };

  const bubbleRoom = (senderId: number): number | undefined =>
    Option.isSome(current) && current.value.topbarId === senderId
      ? current.value.room()
      : undefined;

  const setBubble = (senderId: number, height: number): void => {
    if (Option.isSome(current) && current.value.topbarId === senderId) {
      current.value.setBubble(height);
    }
  };

  const ownsWaitingSender = (senderId: number): boolean =>
    Option.isSome(panel) && liveContents(panel.value.waiting)?.id === senderId;

  const ownsLocalSender = (senderId: number): boolean =>
    (Option.isSome(current) && current.value.topbarId === senderId) || ownsWaitingSender(senderId);

  const retryPage = (): Promise<void> =>
    Option.isSome(panel) && panel.value.watch !== undefined
      ? panel.value.watch.retry()
      : Promise.resolve();

  const firstPage = (): Promise<void> =>
    Option.isSome(panel) && panel.value.watch !== undefined
      ? panel.value.watch.first()
      : Promise.resolve();

  const history = () => {
    const contents = Option.isSome(panel) ? liveContents(panel.value.view) : undefined;
    return {
      canGoBack: contents?.navigationHistory.canGoBack() ?? false,
      canGoForward: contents?.navigationHistory.canGoForward() ?? false,
    };
  };

  const goBack = () => {
    const contents = Option.isSome(panel) ? liveContents(panel.value.view) : undefined;
    if (contents?.navigationHistory.canGoBack() === true) contents.navigationHistory.goBack();
  };

  const goForward = () => {
    const contents = Option.isSome(panel) ? liveContents(panel.value.view) : undefined;
    if (contents?.navigationHistory.canGoForward() === true) contents.navigationHistory.goForward();
  };

  const reloadPage = () => {
    if (Option.isSome(panel)) panel.value.watch?.reload();
  };

  return {
    open,
    panelOpen,
    removeMenu,
    visible,
    focused,
    togglePanel: openings.toggle,
    setFrame,
    environmentChanged: openings.environmentChanged,
    bubbleRoom,
    setBubble,
    ownsLocalSender,
    ownsWaitingSender,
    retryPage,
    firstPage,
    history,
    goBack,
    goForward,
    reloadPage,
  } satisfies NativeChatPanel;
});
