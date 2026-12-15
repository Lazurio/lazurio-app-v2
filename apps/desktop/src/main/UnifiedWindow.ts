import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import { APP_NAME } from "../shared/appName.ts";
import {
  STATUS_CHANNEL,
  type AppStatus,
  type DownloadNote,
  type PageOutcome,
  type ShellView,
} from "../shared/bridge.ts";
import type { FirstPageTarget } from "../shared/pageProblem.ts";
import {
  choiceMade,
  nextShown,
  NOTE_AFTER_END_MS,
  type DownloadEvent,
  type DownloadShown,
  type DownloadState,
} from "./Downloads.ts";
import { FRAME_COLOR, FRAME_WIDTH } from "./EnvironmentFrame.ts";
import {
  hardenSession,
  hostOf,
  onOpenInView,
  registerIsolatedLocalView,
  registerView,
} from "./Hardening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import type { NativeChatRelay } from "./NativeChatRelay.ts";
import { chatViewOptions } from "./NativeChatView.ts";
import { destinationOf } from "./Navigation.ts";
import { makePanelOpenings } from "./PanelRequests.ts";
import { panelViewOptions } from "./PanelSessions.ts";
import {
  liveContents,
  loadRemote,
  STALLED_NAVIGATION_AFTER,
  watchPage,
  type PageWatch,
} from "./RemotePageWatch.ts";
import { unifiedWindowLayout } from "./UnifiedLayout.ts";

// Single main window of Lazurio App (round 7.3): optional left Status column (`local`), unified
// 46 px top bar (`?view=unified-topbar`), optional per-account Native Chat (`LAZURIO_APP_NATIVE_CHAT`),
// and the remote page host (full-width Overview by default, or toggleable right panel over Chat).

// The session of the Overview remote view; the tailnet gives it its PAC script (Tailnet.ts).
export const REMOTE_PARTITION = "persist:lazurio-remote";
const TOPBAR_PAGE = `${LOCAL_ENTRY}?view=unified-topbar`;
const WINDOW_BACKGROUND = "#111318";
const WIDTH = 1280;
const HEIGHT = 800;
const MIN_WIDTH = 390;
const MIN_HEIGHT = 420;
// The most the top bar's bubble may take over the page or Chat.
const BUBBLE_MAX = 480;

// What the right panel shows: the page, its session, and what its Waiting "First page" button targets.
interface PanelPage {
  readonly session: Electron.Session;
  readonly address: string;
  readonly firstTarget?: FirstPageTarget;
}

export interface UnifiedWindowNativeChat {
  readonly preloadPath: string;
  readonly relay: Pick<NativeChatRelay, "registerChatView" | "unregisterChatView">;
  // Starts in Chat mode (`--show-native-chat`, skipping Overview); Chat itself mounts only once
  // main verifies an account and supplies its per-account partition via `openChat(partition)`.
  readonly startInChat: boolean;
  // Requests mounting Chat (e.g. when toggling the right panel from Overview); mounts only when
  // main has a verified account.
  readonly requestChat: () => void;
  // Initial 0248 frame tone around the Environment shown when Chat mounts.
  readonly initialFrame: "blue" | "red" | null;
  // The page of the Environment the right panel opens on; none when no Environment can be opened.
  readonly panelPage: () => Promise<Option.Option<PanelPage>>;
  // The panel's page could not be had: the panel stays closed, and the app logs why.
  readonly panelFailed: (cause: unknown) => void;
}

export interface UnifiedWindowOptions {
  // Unpackaged e2e runs only. The last window event can fire inside destroy().
  readonly quitStep?: (step: string) => void;
  readonly preloadPath: string;
  readonly title?: string;
  // Reads the app's current status whenever a local window asks.
  readonly status: () => AppStatus;
  readonly remoteUrl: Option.Option<string>;
  readonly nativeChat?: UnifiedWindowNativeChat;
  // Waits until a remote page's tailnet can reach it (Tailnet.Tailnets.whenReachable).
  readonly whenReachable: (url: string) => Effect.Effect<void>;
  // Learns each page a remote view's main frame shows (`main` for Overview, `panel` for right panel).
  readonly pageShown: (url: string, session: Electron.Session, source: "main" | "panel") => void;
  // The page's history changed, so the View menu's Back and Forward follow it.
  readonly historyChanged: () => void;
  // How the active remote page's navigation ended, for Copy status.
  readonly pageOutcome: (outcome: PageOutcome) => void;
  // Whether a tailnet serves the address (Tailnet.Tailnets.proxyFor).
  readonly servedByTailnet: (address: string) => boolean;
  // The tailnet whose domains serve the address (Tailnet.servingTailnet), for the waiting page.
  readonly servingTailnet: (address: string) => string | undefined;
  // Whether the Organization's network is missing (#81).
  readonly networkMissing: () => boolean;
  // The window, as soon as it exists, so the tray, a second start or the Dock can show it.
  readonly created: (window: Electron.BaseWindow) => void;
  // The top bar's page, which alone may ask ShellBridge, and state notifications for ShellBridge.
  readonly topbarCreated: (contents: Electron.WebContents) => void;
  readonly shellChanged: () => void;
  // Whether the window shows once its page loaded: not at a start with --hidden, unless a second
  // start or the tray asked for it meanwhile.
  readonly showOnLoad: () => boolean;
  // What closing the window does (Lifecycle.closeStep), and what follows when it hides.
  readonly closeStep: () => "hide" | "close" | "keep";
  readonly hidden: () => void;
  // Windows ends the person's session (log off, restart): the app quits.
  readonly sessionEnds: () => void;
  // Whether the app's status column shows beside the workspace; hidden by default (2026-11-18).
  readonly statusShown: () => boolean;
  // Notified when the status panel switches between full-width (below 640 px) and side-column layout.
  readonly statusLayoutChanged?: (fullWidth: boolean) => void;
  // Whether the strip's label says something (shared/agentBar.stripLabelShown): without a page or
  // Chat the top bar then spans the window over the column, so Stop and the sign-in stay in reach.
  readonly labelShown: () => boolean;
  // The window's controls once its views exist.
  readonly controls: (controls: UnifiedWindowControls) => void;
  // End-to-end tests only: where a download goes, by its file's name, without the Save dialog.
  readonly downloadPath?: (name: string) => string;
  // Shows a file in the system's file manager (Finder, File Explorer); a test records it instead.
  readonly revealFile?: (path: string) => void;
  // End-to-end tests only: how long a pending main-frame navigation waits before the slow cover.
  readonly navigationStallAfter?: Duration.Duration;
}

export interface UnifiedWindowControls {
  // Lays the views out again, after the status column or the strip's label showed or hid.
  readonly relayout: () => void;
  readonly focusStatus: () => void;
  readonly reloadPage: () => void;
  readonly goBack: () => void;
  readonly goForward: () => void;
  readonly history: () => { readonly canGoBack: boolean; readonly canGoForward: boolean };
  readonly retryPage: () => Promise<void>;
  readonly firstPage: () => Promise<void>;
  // ShellBridge state and actions for the unified top bar.
  readonly panelState: () => ShellView["panel"];
  readonly download: () => DownloadNote | undefined;
  readonly showDownload: () => void;
  readonly bubbleRoom: (senderId: number) => number | undefined;
  readonly setBubble: (senderId: number, height: number) => void;
  // Native Chat controls (no-ops when nativeChat is absent).
  readonly chatMounted: () => boolean;
  readonly openChat: (partition: string, focus?: boolean) => void;
  readonly togglePanel: () => void;
  readonly setFrame: (tone: "blue" | "red" | null) => void;
  readonly environmentChanged: () => void;
  readonly clearPanel: () => void;
  // The Environment switcher's dialog opened or closed: the top bar takes the keys while it is
  // open, also from Chat, where its shortcut came from; Chat gets them back once it closes.
  readonly switcherShown: (open: boolean) => void;
  readonly clearChatAccount: () => void;
}

// The sender's frame must be a local window of the app. Compared through destinationOf, not URL
// origins: Node's URL gives a custom scheme the opaque origin "null".
const isLocalSender = (event: Electron.IpcMainInvokeEvent): boolean => {
  const url = event.senderFrame?.url;
  return url !== undefined && destinationOf(url)._tag === "Local";
};

const serveStatus = (status: () => AppStatus) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Electron.ipcMain.handle(STATUS_CHANNEL, (event) => {
        if (!isLocalSender(event)) throw new Error("refused: not a local window of the app");
        return status();
      }),
    ),
    () => Effect.sync(() => Electron.ipcMain.removeHandler(STATUS_CHANNEL)),
  );

// A view of the app's own pages with the bridge: sandboxed, isolated, no Node (DevicePanel.ts).
export const localViewOptions = (preloadPath: string): Electron.WebContentsViewConstructorOptions =>
  viewOptions({ preload: preloadPath });

const viewOptions = (
  preferences: Electron.WebPreferences,
): Electron.WebContentsViewConstructorOptions => ({
  webPreferences: {
    ...preferences,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: false,
  },
});

// A view and its page live as long as the scope; a closed window does not close a view's page.
const acquireView = (options: Electron.WebContentsViewConstructorOptions) =>
  Effect.acquireRelease(
    Effect.sync(() => new Electron.WebContentsView(options)),
    (view) => Effect.sync(() => liveContents(view)?.close()),
  );

// An active remote page (either the initial Overview view or the right panel beside Chat).
interface ActiveRemotePage {
  readonly view: Electron.WebContentsView;
  readonly session: Electron.Session;
  readonly scope: Scope.Closeable;
  readonly source: "main" | "panel";
  watch: PageWatch | undefined;
  cover: string | undefined;
  waiting: Electron.WebContentsView | undefined;
  coverLoaded: string | undefined;
  coverLoading: string | undefined;
  microphone: boolean;
}

export const open = Effect.fn("UnifiedWindow.open")(function* (options: UnifiedWindowOptions) {
  yield* serveStatus(options.status);
  const managerScope = yield* Scope.Scope;
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const runFork = Effect.runForkWith(context);

  let chatView: Electron.WebContentsView | undefined;
  let chatPartition: string | undefined;
  let chatWebContentsId: number | undefined;
  let frame: "blue" | "red" | null = options.nativeChat?.initialFrame ?? null;
  const activeFrame = (): "blue" | "red" | null => (chatView !== undefined ? frame : null);
  const frameColor = () => {
    const tone = activeFrame();
    return tone === null ? WINDOW_BACKGROUND : FRAME_COLOR[tone];
  };

  const window = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Electron.BaseWindow({
          width: WIDTH,
          height: HEIGHT,
          minWidth: MIN_WIDTH,
          minHeight: MIN_HEIGHT,
          show: false,
          title: options.title ?? APP_NAME,
          backgroundColor: WINDOW_BACKGROUND,
        }),
    ),
    (win) =>
      Effect.sync(() => {
        if (!win.isDestroyed()) {
          options.quitStep?.("window destroy start");
          win.destroy();
          options.quitStep?.("window destroy returned");
        }
      }),
  );
  options.created(window);

  // Closing the window hides it, so the app and Agent Desktop run on (Tray.ts); only a quit closes it.
  // While an agent works it stays where it is.
  window.on("close", (event) => {
    const step = options.closeStep();
    if (step === "close") return;
    event.preventDefault();
    if (step === "keep") return;
    window.hide();
    options.hidden();
  });
  window.on("session-end", options.sessionEnds);

  const local = yield* acquireView(localViewOptions(options.preloadPath));
  local.setBackgroundColor(WINDOW_BACKGROUND);
  registerView(local.webContents, "Local");
  window.contentView.addChildView(local);

  // The unified top bar: see-through below its 46 px, where its bubble lies over the page or Chat.
  const topbar = yield* acquireView(localViewOptions(options.preloadPath));
  topbar.setBackgroundColor("#00000000");
  registerView(topbar.webContents, "Local");
  const topbarId = topbar.webContents.id;
  options.topbarCreated(topbar.webContents);
  window.contentView.addChildView(topbar);
  const raiseTopbar = () => {
    if (!window.isDestroyed()) window.contentView.addChildView(topbar);
  };

  let bubbleHeight = 0;
  let bubbleRoom = 0;
  let panelVisible = true;
  let lastStatusFullWidth = false;
  let overviewPage: ActiveRemotePage | undefined;
  let rightPanel = Option.none<ActiveRemotePage>();
  const firstAddress = Option.getOrUndefined(options.remoteUrl);

  const activePage = (): ActiveRemotePage | undefined =>
    Option.isSome(rightPanel) ? rightPanel.value : overviewPage;

  // The sentence in the top bar about the last download a page started, and when it goes.
  let download: DownloadNote | undefined;
  let downloadShown: DownloadShown | undefined;
  let downloadClears: Fiber.Fiber<void> | undefined;
  let nextDownload = 1;

  const notifyShell = () => {
    options.shellChanged();
  };

  const removeWaitingView = (target: ActiveRemotePage) => {
    const waiting = target.waiting;
    if (waiting === undefined) return;
    target.waiting = undefined;
    target.coverLoaded = undefined;
    target.coverLoading = undefined;
    if (!window.isDestroyed() && window.contentView.children.includes(waiting)) {
      window.contentView.removeChildView(waiting);
    }
    liveContents(waiting)?.close();
  };

  const catchReloadKey = (contents: Electron.WebContents) => {
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.key !== "F5") return;
      if (input.control || input.alt || input.meta || input.shift) return;
      event.preventDefault();
      reloadPage();
    });
  };

  const syncPageCover = (target: ActiveRemotePage) => {
    if (window.isDestroyed() || activePage() !== target) return;
    const want = target.cover;
    if (want === undefined) {
      if (target.source === "panel") {
        removeWaitingView(target);
      } else {
        target.waiting?.setVisible(false);
      }
      target.view.setVisible(panelVisible);
      return;
    }
    if (target.waiting === undefined) {
      const waiting = new Electron.WebContentsView(localViewOptions(options.preloadPath));
      waiting.setBackgroundColor(WINDOW_BACKGROUND);
      registerView(waiting.webContents, "Local");
      catchReloadKey(waiting.webContents);
      waiting.setVisible(false);
      target.waiting = waiting;
      window.contentView.addChildView(waiting, window.contentView.children.indexOf(topbar));
      layout();
    }
    const waiting = target.waiting;
    if (target.coverLoaded === want) {
      if (!window.contentView.children.includes(waiting)) {
        window.contentView.addChildView(waiting, window.contentView.children.indexOf(topbar));
      }
      waiting.setVisible(panelVisible);
      target.view.setVisible(false);
      raiseTopbar();
      layout();
      return;
    }
    target.view.setVisible(panelVisible);
    waiting.setVisible(false);
    if (target.coverLoading === want) return;
    target.coverLoading = want;
    const contents = liveContents(waiting);
    if (contents === undefined) return;
    const loaded = () => {
      if (activePage() !== target || target.coverLoading !== want) return;
      target.coverLoading = undefined;
      target.coverLoaded = want;
      syncPageCover(target);
    };
    if (contents.getURL() === want) loaded();
    else void contents.loadURL(want).then(loaded, loaded);
  };

  const layout = () => {
    if (window.isDestroyed()) return;
    const { width, height } = window.contentView.getBounds();
    const active = activePage();
    const laid = unifiedWindowLayout({
      width,
      height,
      chatShown: chatView !== undefined,
      panelOpen: active !== undefined,
      statusShown: options.statusShown(),
      labelShown: options.labelShown(),
      inset: activeFrame() === null ? 0 : FRAME_WIDTH,
      bubble: bubbleHeight,
    });
    if (laid.bubbleRoom !== bubbleRoom) {
      bubbleRoom = laid.bubbleRoom;
      notifyShell();
    }
    // Hiding a focused sign-in column drops keyboard focus. Return it to the visible
    // Overview or its cover, without taking it from another view.
    const leavingSignIn =
      !laid.localVisible &&
      local.getVisible() &&
      active?.source === "main" &&
      local.webContents.isFocused() &&
      options.status().chatSignInRequired === true;
    local.setVisible(laid.localVisible);
    local.setBounds(laid.local);
    topbar.setVisible(laid.topbarVisible);
    topbar.setBounds(laid.topbar);
    if (chatView !== undefined) {
      chatView.setVisible(laid.chatVisible);
      chatView.setBounds(laid.chat);
    }
    if (active !== undefined && laid.panel !== undefined) {
      active.view.setBounds(laid.panel);
      active.waiting?.setBounds(laid.panel);
    }
    if (laid.panelVisible !== panelVisible) {
      panelVisible = laid.panelVisible;
      if (active !== undefined) syncPageCover(active);
    }
    if (leavingSignIn) {
      const shown = active.waiting?.getVisible() ? active.waiting : active.view;
      if (shown.getVisible()) liveContents(shown)?.focus();
    }
    if (laid.statusFullWidth !== lastStatusFullWidth) {
      lastStatusFullWidth = laid.statusFullWidth;
      options.statusLayoutChanged?.(laid.statusFullWidth);
    }
  };

  const unregisterChat = () => {
    if (chatWebContentsId !== undefined && options.nativeChat !== undefined) {
      const id = chatWebContentsId;
      chatWebContentsId = undefined;
      options.nativeChat.relay.unregisterChatView(id);
    }
  };

  const disposeOverviewPage = () => {
    const existing = overviewPage;
    if (existing === undefined) return;
    overviewPage = undefined;
    runFork(Scope.close(existing.scope, Exit.void));
    removeWaitingView(existing);
    if (!window.isDestroyed() && window.contentView.children.includes(existing.view)) {
      window.contentView.removeChildView(existing.view);
    }
    liveContents(existing.view)?.close();
    options.pageOutcome({ outcome: "none" });
  };

  const closeRightPanel = () => {
    if (Option.isNone(rightPanel)) return;
    const active = rightPanel.value;
    rightPanel = Option.none();
    runFork(Scope.close(active.scope, Exit.void));
    removeWaitingView(active);
    if (!window.isDestroyed() && window.contentView.children.includes(active.view)) {
      window.contentView.removeChildView(active.view);
    }
    liveContents(active.view)?.close();
    layout();
    options.pageOutcome({ outcome: "none" });
    notifyShell();
    options.historyChanged();
  };

  const disposeChatView = () => {
    const previous = chatView;
    if (previous === undefined) return;
    unregisterChat();
    chatView = undefined;
    chatPartition = undefined;
    if (!window.isDestroyed() && window.contentView.children.includes(previous)) {
      window.contentView.removeChildView(previous);
    }
    liveContents(previous)?.close();
  };

  const mountChat = (partition: string, focusWindow: boolean) => {
    const nativeChat = options.nativeChat;
    if (nativeChat === undefined || window.isDestroyed()) return;
    if (chatView !== undefined && chatPartition === partition) {
      if (focusWindow) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      }
      return;
    }
    if (chatView !== undefined) {
      disposeChatView();
    }
    disposeOverviewPage();
    const view = new Electron.WebContentsView(chatViewOptions(nativeChat.preloadPath, partition));
    view.setBackgroundColor(WINDOW_BACKGROUND);
    registerIsolatedLocalView(view.webContents);
    chatWebContentsId = view.webContents.id;
    nativeChat.relay.registerChatView(view.webContents);
    const mountedId = chatWebContentsId;
    view.webContents.once("destroyed", () => {
      if (chatWebContentsId === mountedId) unregisterChat();
    });
    catchReloadKey(view.webContents);
    chatView = view;
    chatPartition = partition;
    window.contentView.addChildView(view, window.contentView.children.indexOf(topbar));
    window.setBackgroundColor(frameColor());
    raiseTopbar();
    layout();
    notifyShell();
    options.historyChanged();
    void view.webContents.loadURL(LOCAL_ENTRY);
    if (focusWindow) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  };

  // Remote session hardening & downloads on REMOTE_PARTITION whenever RemoteUrl is configured.
  if (firstAddress !== undefined) {
    const remoteSession = Electron.session.fromPartition(REMOTE_PARTITION);
    yield* hardenSession(remoteSession, {
      microphoneRefused: (requesting) => {
        const current = activePage();
        if (
          current === undefined ||
          liveContents(current.view) !== requesting ||
          current.microphone
        ) {
          return;
        }
        current.microphone = true;
        runFork(Effect.logInfo("microphone refused", { host: hostOf(requesting.getURL()) }));
        notifyShell();
      },
    });

    const downloadEvent = (event: DownloadEvent) => {
      const next = nextShown(downloadShown, event);
      if (next === downloadShown) return;
      downloadShown = next;
      if (downloadClears !== undefined) runFork(Fiber.interrupt(downloadClears));
      downloadClears = undefined;
      download = next?.note;
      notifyShell();
      if (next === undefined || !next.ended || next.note === undefined) return;
      downloadClears = runFork(
        Effect.sleep(Duration.millis(NOTE_AFTER_END_MS)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              downloadClears = undefined;
              downloadShown = undefined;
              download = undefined;
              notifyShell();
            }),
          ),
        ),
      );
    };

    const onDownload = (
      _event: Electron.Event,
      item: Electron.DownloadItem,
      requesting: Electron.WebContents,
    ) => {
      const current = activePage();
      if (current !== undefined && liveContents(current.view) === requesting) {
        current.watch?.downloadStarted();
      }
      const host = hostOf(item.getURL());
      const id = nextDownload++;
      if (options.downloadPath !== undefined) {
        item.setSavePath(options.downloadPath(item.getFilename()));
      }
      runFork(Effect.logInfo("download started", { host }));
      let chosen = false;
      const chose = (ended: boolean) => {
        if (chosen || !choiceMade(item.getSavePath(), ended)) return;
        chosen = true;
        downloadEvent({ _tag: "Chosen", id, savePath: item.getSavePath() });
      };
      item.on("updated", () => chose(false));
      item.once("done", (_done, state: Exclude<DownloadState, "progressing">) => {
        chose(true);
        // Not "state": the log hides every value under that name (LogFile.ts).
        runFork(Effect.logInfo("download ended", { host, outcome: state }));
        downloadEvent({ _tag: "Ended", id, state, savePath: item.getSavePath() });
      });
    };

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        remoteSession.on("will-download", onDownload);
        return remoteSession;
      }),
      (session) =>
        Effect.sync(() => {
          session.off("will-download", onDownload);
        }),
    );
  }

  // Initial Overview remote view when not starting directly in Chat mode.
  if (firstAddress !== undefined && options.nativeChat?.startInChat !== true) {
    const overviewScope = yield* Scope.fork(managerScope, "sequential");
    const remoteSession = Electron.session.fromPartition(REMOTE_PARTITION);
    const remote = new Electron.WebContentsView(viewOptions({ partition: REMOTE_PARTITION }));
    const contents = remote.webContents;
    registerView(contents, "Lazurio");
    const waiting = new Electron.WebContentsView(localViewOptions(options.preloadPath));
    waiting.setBackgroundColor(WINDOW_BACKGROUND);
    registerView(waiting.webContents, "Local");
    waiting.setVisible(false);
    catchReloadKey(waiting.webContents);

    const active: ActiveRemotePage = {
      view: remote,
      session: remoteSession,
      scope: overviewScope,
      source: "main",
      watch: undefined,
      cover: undefined,
      waiting,
      coverLoaded: undefined,
      coverLoading: undefined,
      microphone: false,
    };
    overviewPage = active;
    contents.on("did-navigate", () => {
      active.microphone = false;
      syncPageCover(active);
      const currentContents = liveContents(active.view);
      if (currentContents !== undefined) {
        options.pageShown(currentContents.getURL(), remoteSession, "main");
      }
      options.historyChanged();
      notifyShell();
    });
    contents.on("did-navigate-in-page", () => {
      options.historyChanged();
      notifyShell();
    });
    contents.on("did-start-loading", notifyShell);
    contents.on("did-stop-loading", notifyShell);
    catchReloadKey(contents);
    onOpenInView(contents, (address) => {
      if (!contents.isDestroyed()) void contents.loadURL(address).catch(() => {});
    });
    // Preserve child order [local (0), remote (1), waiting (2), topbar (last)] for Overview mode.
    window.contentView.addChildView(remote, window.contentView.children.indexOf(topbar));
    window.contentView.addChildView(waiting, window.contentView.children.indexOf(topbar));

    active.watch = yield* Scope.provide(overviewScope)(
      watchPage({
        remote,
        startAddress: firstAddress,
        firstAddress,
        firstTarget: "overview",
        servedByTailnet: options.servedByTailnet,
        servingTailnet: options.servingTailnet,
        networkMissing: options.networkMissing,
        outcome: options.pageOutcome,
        coverChanged: (address) => {
          active.cover = address;
          syncPageCover(active);
        },
        historyCleared: () => {
          options.historyChanged();
          notifyShell();
        },
        stallAfter: options.navigationStallAfter ?? STALLED_NAVIGATION_AFTER,
      }),
    );
  }

  // Right panel host when Native Chat is enabled.
  const openings =
    options.nativeChat === undefined
      ? undefined
      : makePanelOpenings({
          shown: () => Option.isSome(rightPanel),
          page: options.nativeChat.panelPage,
          starting: () => options.nativeChat?.requestChat(),
          show: (page) => {
            if (window.isDestroyed() || chatView === undefined) return;
            const panelScope = runSync(Scope.fork(managerScope, "sequential"));
            const view = new Electron.WebContentsView(panelViewOptions(page.session));
            view.setBackgroundColor(WINDOW_BACKGROUND);
            const contents = view.webContents;
            registerView(contents, "Lazurio");
            onOpenInView(contents, (address) => {
              if (!contents.isDestroyed()) void contents.loadURL(address).catch(() => {});
            });
            const active: ActiveRemotePage = {
              view,
              session: page.session,
              scope: panelScope,
              source: "panel",
              watch: undefined,
              cover: undefined,
              waiting: undefined,
              coverLoaded: undefined,
              coverLoading: undefined,
              microphone: false,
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
                    syncPageCover(active);
                  },
                  historyCleared: () => {
                    options.historyChanged();
                    notifyShell();
                  },
                  stallAfter: options.navigationStallAfter ?? STALLED_NAVIGATION_AFTER,
                }),
              ),
            );
            active.watch = watch;
            contents.on("did-navigate", (_event, address, responseCode) => {
              active.microphone = false;
              if (Option.isNone(rightPanel) || rightPanel.value !== active) return;
              if (responseCode > 0) options.pageShown(address, page.session, "panel");
              options.historyChanged();
              notifyShell();
            });
            contents.on("did-navigate-in-page", () => {
              options.historyChanged();
              notifyShell();
            });
            contents.on("did-start-loading", notifyShell);
            contents.on("did-stop-loading", notifyShell);
            catchReloadKey(contents);
            rightPanel = Option.some(active);
            view.setVisible(panelVisible);
            window.contentView.addChildView(view, window.contentView.children.indexOf(topbar));
            raiseTopbar();
            layout();
            notifyShell();
            options.historyChanged();
            runFork(
              Scope.provide(panelScope)(
                loadRemote(window, view, page.address, options.whenReachable, (url) =>
                  active.watch?.waitsForNetwork(url),
                ),
              ),
            );
          },
          close: () => closeRightPanel(),
          failed: options.nativeChat.panelFailed,
        });

  layout();
  window.contentView.on("bounds-changed", layout);
  catchReloadKey(local.webContents);
  catchReloadKey(topbar.webContents);

  function reloadPage(): void {
    activePage()?.watch?.reload();
  }

  function goBack(): void {
    const history = liveContents(activePage()?.view)?.navigationHistory;
    if (history?.canGoBack() === true) history.goBack();
  }

  function goForward(): void {
    const history = liveContents(activePage()?.view)?.navigationHistory;
    if (history?.canGoForward() === true) history.goForward();
  }

  const panelState = (): ShellView["panel"] => {
    const toggles = openings === undefined ? {} : { toggles: true as const };
    const active = activePage();
    if (active === undefined) return { open: false, ...toggles };
    const shown = liveContents(active.view);
    return {
      ...toggles,
      open: true,
      loading: shown?.isLoading() ?? false,
      canGoBack: shown?.navigationHistory.canGoBack() ?? false,
      canGoForward: shown?.navigationHistory.canGoForward() ?? false,
      ...(active.microphone ? { microphone: true as const } : {}),
    };
  };

  const setFrame = (tone: "blue" | "red" | null) => {
    if (tone === frame) return;
    frame = tone;
    if (window.isDestroyed() || chatView === undefined) return;
    window.setBackgroundColor(frameColor());
    layout();
    notifyShell();
  };

  let switcherOpen = false;
  const switcherShown = (open: boolean) => {
    if (open === switcherOpen) return;
    switcherOpen = open;
    if (window.isDestroyed() || topbar.webContents.isDestroyed()) return;
    if (open) {
      topbar.webContents.focus();
      return;
    }
    // Only from the top bar: a click into the panel that closed the dialog keeps its focus there.
    const chat = liveContents(chatView);
    if (chat !== undefined && topbar.webContents.isFocused()) chat.focus();
  };

  options.controls({
    relayout: layout,
    focusStatus: () => {
      if (!window.isDestroyed() && local.getVisible()) liveContents(local)?.focus();
    },
    reloadPage,
    goBack,
    goForward,
    history: () => {
      const history = liveContents(activePage()?.view)?.navigationHistory;
      return {
        canGoBack: history?.canGoBack() ?? false,
        canGoForward: history?.canGoForward() ?? false,
      };
    },
    retryPage: () => activePage()?.watch?.retry() ?? Promise.resolve(),
    firstPage: () => activePage()?.watch?.first() ?? Promise.resolve(),
    panelState,
    download: () => download,
    showDownload: () => {
      if (downloadShown?.note?.phase !== "saved") return;
      (options.revealFile ?? Electron.shell.showItemInFolder)(downloadShown.savePath);
    },
    bubbleRoom: (senderId) => (senderId === topbarId ? bubbleRoom : undefined),
    setBubble: (senderId, height) => {
      if (senderId !== topbarId) return;
      const wanted = Number.isFinite(height) ? height : 0;
      bubbleHeight = Math.max(0, Math.min(BUBBLE_MAX, Math.round(wanted)));
      raiseTopbar();
      layout();
    },
    chatMounted: () => chatView !== undefined,
    openChat: (partition, focus = true) => mountChat(partition, focus),
    togglePanel: () => openings?.toggle(),
    setFrame,
    environmentChanged: () => openings?.environmentChanged(),
    clearPanel: () => openings?.clear(),
    switcherShown,
    clearChatAccount: () => {
      openings?.clear();
      setFrame(null);
      // A sign-out or account change must close the previous document and keep Chat closed
      // until a verified account opens its own per-account partition.
      if (chatView === undefined || window.isDestroyed()) return;
      disposeChatView();
      window.setBackgroundColor(WINDOW_BACKGROUND);
      layout();
      notifyShell();
      options.historyChanged();
    },
  });

  // A BaseWindow does not close its views' pages; they close here or with the scope.
  window.on("closed", () => {
    unregisterChat();
    openings?.reset();
    const activePanel = Option.getOrUndefined(rightPanel);
    rightPanel = Option.none();
    if (activePanel !== undefined) {
      runFork(Scope.close(activePanel.scope, Exit.void));
      liveContents(activePanel.waiting)?.close();
      liveContents(activePanel.view)?.close();
    }
    const existingOverview = overviewPage;
    overviewPage = undefined;
    if (existingOverview !== undefined) {
      runFork(Scope.close(existingOverview.scope, Exit.void));
      liveContents(existingOverview.waiting)?.close();
      liveContents(existingOverview.view)?.close();
    }
    const chat = chatView;
    chatView = undefined;
    chatPartition = undefined;
    for (const view of [local, topbar, chat]) {
      liveContents(view)?.close();
    }
  });

  if (options.quitStep !== undefined) {
    const step = options.quitStep;
    yield* Effect.addFinalizer(() => Effect.sync(() => step("ending the unified window's views")));
  }
  yield* Effect.promise(() => local.webContents.loadURL(LOCAL_ENTRY));
  if (overviewPage?.waiting !== undefined) {
    const waiting = overviewPage.waiting;
    yield* Effect.promise(() => waiting.webContents.loadURL(`${LOCAL_ENTRY}#waiting`));
    overviewPage.coverLoaded = `${LOCAL_ENTRY}#waiting`;
  }
  yield* Effect.promise(() => topbar.webContents.loadURL(TOPBAR_PAGE));
  if (options.showOnLoad()) window.show();
  if (overviewPage !== undefined && firstAddress !== undefined) {
    const currentOverview = overviewPage;
    yield* Scope.provide(currentOverview.scope)(
      loadRemote(window, currentOverview.view, firstAddress, options.whenReachable, (url) =>
        currentOverview.watch?.waitsForNetwork(url),
      ),
    );
  }
  return window;
});
