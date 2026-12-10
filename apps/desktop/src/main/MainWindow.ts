import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Electron from "electron";

import { APP_NAME } from "../shared/appName.ts";
import {
  STATUS_CHANNEL,
  TAB_COMMAND_CHANNEL,
  TABS_CHANGED_CHANNEL,
  TABS_CHANNEL,
  type AppStatus,
  type DownloadNote,
  type PageOutcome,
  type TabCommand,
  type TabsView,
} from "../shared/bridge.ts";
import { problemQuery, waitingQuery, type PageProblem } from "../shared/pageProblem.ts";
import {
  hardenSession,
  hostOf,
  isSigningIn,
  onMainFrameRefused,
  onOpenTab,
  registerView,
  type TabRequest,
} from "./Hardening.ts";
import {
  choiceMade,
  closesTab,
  nextShown,
  NOTE_AFTER_END_MS,
  type DownloadEvent,
  type DownloadShown,
  type DownloadState,
} from "./Downloads.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import { bubbleOf, roomView } from "./StripBubbles.ts";
import { tabTitleOf } from "./TabTitle.ts";
import { windowLayout } from "./windowLayout.ts";
import {
  destinationOf,
  isGitHubLoginForm,
  isGitHubSignIn,
  isOAuthCallback,
  isOrganizationHost,
  isSignInTarget,
} from "./Navigation.ts";
import {
  activated,
  atPosition,
  canClose,
  closed,
  opened,
  single,
  moved,
  shifted,
  stepped,
  tabKeyOf,
  type TabKey,
  type TabList,
} from "./Tabs.ts";

// The main window: the local view with the preload bridge in a column, and beside it the tabs of
// the web Lazurio (#82): a strip the app draws, and under it one remote view per tab, without
// preload and all in the same session of their own. The views of a BaseWindow never overlap, so
// no page is laid out under another; only the front tab's view shows.

// The session of every remote view; the tailnet gives it its PAC script (Tailnet.ts).
export const REMOTE_PARTITION = "persist:lazurio-remote";
// The local page's background, shown before a page paints instead of white.
const WINDOW_BACKGROUND = "#111318";

export interface MainWindowOptions {
  readonly preloadPath: string;
  // Reads the app's current status whenever a local window asks.
  readonly status: () => AppStatus;
  readonly remoteUrl: Option.Option<string>;
  // Waits until the remote page's tailnet can reach it (Tailnet.Tailnets.whenReachable).
  readonly whenReachable: (url: string) => Effect.Effect<void>;
  // Learns each page the remote view's main frame shows (Agent Desktop offers to add its
  // Environment).
  readonly pageShown: (url: string) => void;
  // The page's history changed, so the View menu's Back and Forward follow it.
  readonly historyChanged: () => void;
  // How each navigation of the page ended, for Copy status.
  readonly pageOutcome: (outcome: PageOutcome) => void;
  // Whether a tailnet serves the address (Tailnet.Tailnets.proxyFor): only such a page waits for
  // its Environment to become reachable, for example for the Organization to approve the Device.
  readonly servedByTailnet: (address: string) => boolean;
  // The tailnet whose domains serve the address (Tailnet.servingTailnet), for the waiting page.
  readonly servingTailnet: (address: string) => string | undefined;
  // Whether the Organization's network is missing (a stable build without a setting): a failed
  // load then says that, not a host that cannot be found (#81).
  readonly networkMissing: () => boolean;
  // The window, as soon as it exists, so the tray, a second start or the Dock can show it.
  readonly created: (window: Electron.BaseWindow) => void;
  // Whether the window shows once its page loaded: not at a start with --hidden, unless a second
  // start or the tray asked for it meanwhile.
  readonly showOnLoad: () => boolean;
  // What closing the window does (Lifecycle.closeStep), and what follows when it hides.
  readonly closeStep: () => "hide" | "close" | "keep";
  readonly hidden: () => void;
  // Windows ends the person's session (log off, restart): the app quits.
  readonly sessionEnds: () => void;
  // Whether the app's status column shows beside the page; hidden by default (2026-11-18).
  readonly statusShown: () => boolean;
  // Notified when the status panel switches between full-width (below 640 px) and side-column layout.
  readonly statusLayoutChanged?: (fullWidth: boolean) => void;
  // Whether the strip's label says something (shared/agentBar.stripLabelShown): without a page the
  // strip then spans the window over the column, so Stop and the sign-in stay in reach.
  readonly labelShown: () => boolean;
  // The window's controls once its views exist: lay them out again, reload the page.
  readonly controls: (controls: MainWindowControls) => void;
  // End-to-end tests only: where a download goes, by its file's name, without the Save dialog.
  readonly downloadPath?: (name: string) => string;
  // Shows a file in the system's file manager (Finder, File Explorer); a test records it instead.
  readonly revealFile?: (path: string) => void;
  // End-to-end tests only: how long a pending main-frame navigation waits before the slow cover.
  readonly navigationStallAfter?: Duration.Duration;
}

export interface MainWindowControls {
  // Lays the views out again, after the status column or the strip's label showed or hid.
  readonly relayout: () => void;
  readonly reloadPage: () => void;
  // Back and Forward in the page's history, and where it can go (the View menu).
  readonly goBack: () => void;
  readonly goForward: () => void;
  readonly history: () => { readonly canGoBack: boolean; readonly canGoForward: boolean };
  // Loads the page again from the app's page that says why it did not show; settles once the
  // attempt has shown or failed.
  readonly retryPage: () => Promise<void>;
  // Loads the window's first page, the Overview, instead (#68); settles like retryPage.
  readonly firstPage: () => Promise<void>;
  // Whether the window has tabs (it has a page), for the menu's tab items.
  readonly tabs: () => { readonly open: boolean };
  // What a tab's key or menu item does (Tabs.TabKey).
  readonly tabKey: (key: TabKey) => void;
}

// The first remote page loads again after these failures, which a network that changed or a
// tailnet node that started a moment ago gives (Lazurio/lazurio-app#5), up to three times in all.
const RETRIED_FAILURES: ReadonlySet<string> = new Set([
  "ERR_NETWORK_CHANGED",
  "ERR_TUNNEL_CONNECTION_FAILED",
]);
const codeOf = (failure: unknown): string =>
  typeof failure === "object" &&
  failure !== null &&
  "code" in failure &&
  typeof failure.code === "string"
    ? failure.code
    : "";

class RemoteLoadError extends Schema.TaggedError<RemoteLoadError>()("RemoteLoadError", {
  code: Schema.String,
}) {}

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

// What the remote page's renderer sees, for the log. A page is hidden to it while the system's
// display is off, and the window then stays blank (the trial of 2026-11-17), so the log also gives
// the seconds since the last input, which a long idle time points to.
const PAGE_STATE = `({ visibility: document.visibilityState, width: innerWidth, height: innerHeight })`;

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

// A view's page while it lives. A view whose page was destroyed has no web contents any more, and
// an event of another page may come after that while the app quits: an exception thrown there
// would stop the quit behind Electron's error dialog (review of #96).
const liveContents = (
  view: Electron.WebContentsView | undefined,
): Electron.WebContents | undefined => {
  const contents: Electron.WebContents | undefined = view?.webContents;
  return contents === undefined || contents.isDestroyed() ? undefined : contents;
};

// A view and its page live as long as the scope; a closed window does not close a view's page.
const acquireView = (options: Electron.WebContentsViewConstructorOptions) =>
  Effect.acquireRelease(
    Effect.sync(() => new Electron.WebContentsView(options)),
    (view) => Effect.sync(() => liveContents(view)?.close()),
  );

const loadRemote = Effect.fn("MainWindow.loadRemote")(function* (
  window: Electron.BaseWindow,
  view: Electron.WebContentsView,
  url: string,
  whenReachable: (url: string) => Effect.Effect<void>,
  waitsForNetwork: (url: string) => void,
) {
  // The page loads only once its tailnet runs, so the first load does not fail while the node
  // starts. A node that is not running soon (it needs a sign-in, or waits) leaves no blank window:
  // the app's waiting page says which step it is at.
  const reachable = yield* whenReachable(url).pipe(Effect.timeoutOption(Duration.millis(500)));
  if (Option.isNone(reachable)) {
    waitsForNetwork(url);
    yield* whenReachable(url);
  }
  yield* Effect.void.pipe(
    Effect.andThen(
      Effect.tryPromise({
        try: () => view.webContents.loadURL(url),
        catch: (failure) => new RemoteLoadError({ code: codeOf(failure) }),
      }),
    ),
    Effect.retry({ times: 2, while: (failure) => RETRIED_FAILURES.has(failure.code) }),
    Effect.ignore,
  );
  const page = yield* Effect.tryPromise({
    try: () => view.webContents.executeJavaScript(PAGE_STATE) as Promise<unknown>,
    catch: (failure) => new RemoteLoadError({ code: codeOf(failure) }),
  }).pipe(Effect.orElseSucceed(() => "unknown"));
  yield* Effect.logInfo("remote view", {
    windowVisible: window.isVisible(),
    viewVisible: view.getVisible(),
    bounds: view.getBounds(),
    page,
    idleSeconds: Electron.powerMonitor.getSystemIdleTime(),
  });
});

// Chromium's errors for a tailnet's page its node cannot reach yet (the Device waits for approval,
// or the network is not up): NETWORK_CHANGED, CONNECTION_REFUSED, NAME_NOT_RESOLVED,
// ADDRESS_UNREACHABLE, TUNNEL_CONNECTION_FAILED, CONNECTION_TIMED_OUT, PROXY_CONNECTION_FAILED.
const UNREACHABLE: ReadonlySet<number> = new Set([-21, -102, -105, -109, -111, -118, -130]);
// How often a waiting page tries its address again.
const RETRY_EVERY = "5 seconds";
// How long a main-frame navigation may stay pending without committing or failing before the
// window shows its slow-loading cover in the page's place.
const STALLED_NAVIGATION_AFTER = Duration.seconds(20);

interface PageWatch {
  readonly retry: () => Promise<void>;
  readonly first: () => Promise<void>;
  readonly reload: () => void;
  // The first load waits for its tailnet: the app's page says why, until a page shows.
  readonly waitsForNetwork: (address: string) => void;
  // A download took over the pending navigation: cancel the stall timer so no false cover shows.
  readonly downloadStarted: () => void;
}

// The page never stays blank (#36): an unreachable tailnet's page waits and loads again every few
// seconds (task 648); any other failed load, refused redirect, proxy 407 or gone renderer shows
// the reason and Retry. Each outcome is logged (host and code) and kept for Copy status (code).
// One watch per tab; the window shows the app's page in the tab's place (coverChanged).
const watchPage = Effect.fn("MainWindow.watchPage")(function* (options: {
  readonly remote: Electron.WebContentsView;
  // Where Retry goes while the tab has shown no page yet.
  readonly startAddress: string;
  // The window's first page, the Overview.
  readonly firstAddress: string;
  readonly servedByTailnet: (address: string) => boolean;
  readonly servingTailnet: (address: string) => string | undefined;
  readonly networkMissing: () => boolean;
  readonly outcome: (outcome: PageOutcome) => void;
  // The app's page that says why the page does not show, to show in its place; none for the page.
  readonly coverChanged: (address: string | undefined) => void;
  // The tab cleared a stale /oauth2/callback history entry after recovering from HTTP 403.
  readonly historyCleared: () => void;
  // A tab that a page opened went to the system's browser before it showed any page.
  readonly leftForBrowser?: () => void;
  readonly stallAfter: Duration.Duration;
}) {
  const { remote } = options;
  const contents = remote.webContents;
  const watchScope = yield* Scope.Scope;
  const watchContext = yield* Effect.context<never>();
  const log = Effect.runForkWith(watchContext);
  const nowMs = () => Effect.runSyncWith(watchContext)(Clock.currentTimeMillis);
  // A tailnet's address that waits to become reachable.
  let pending: string | undefined;
  // The address Retry loads, while the app's page shows instead of the page.
  let retryAddress: string | undefined;
  // The address of the app's page in the page's place, while it shows or loads.
  let covered: string | undefined;
  let lastShown: string | undefined;
  let lastShownOutcome: PageOutcome | undefined;
  let slowCovered = false;
  let stoppingToReload = false;
  // When an in-window sign-in shows a cover over GitHub's loaded sign-in page, Retry uncovers
  // that intact page directly instead of reloading it.
  let uncoverOnRetry = false;
  // Shown at most once per in-window sign-in; resets once the tab leaves sign-in.
  let signInExplained = false;
  // The Environment page a navigation was trying to open before sign-in intercepted it, so Retry
  // after an HTTP 403 on /oauth2/callback reloads that page instead of the expired callback.
  let signInTarget: string | undefined = isSignInTarget(options.startAddress)
    ? options.startAddress
    : undefined;
  // Clear a stale 403 /oauth2/callback history entry once the next non-sign-in page loads, so
  // Back never returns to the expired callback URL.
  let clearCallbackHistory = false;
  interface PendingNavigation {
    readonly id: number;
    address: string;
    host: string;
    readonly startedAtMs: number;
    readonly timer: Fiber.Fiber<void>;
  }
  let navigationSeq = 0;
  let activeNavigation: PendingNavigation | undefined;
  const stallWaiters = new Set<() => void>();
  const notifyStallWaiters = () => {
    for (const resolve of stallWaiters) resolve();
    stallWaiters.clear();
  };
  yield* Scope.addFinalizer(
    watchScope,
    Effect.sync(() => {
      if (activeNavigation !== undefined) {
        const timer = activeNavigation.timer;
        activeNavigation = undefined;
        log(Fiber.interrupt(timer));
      }
      notifyStallWaiters();
    }),
  );

  const uncover = () => {
    slowCovered = false;
    uncoverOnRetry = false;
    covered = undefined;
    options.coverChanged(undefined);
  };
  const showCover = (address: string) => {
    slowCovered = false;
    covered = address;
    options.coverChanged(address);
  };
  const showProblem = (problem: PageProblem, outcome: PageOutcome, retry: string) => {
    pending = undefined;
    retryAddress = retry;
    uncoverOnRetry =
      ((problem.kind === "sign-in-provider" || problem.kind === "sign-in-required") &&
        lastShown !== undefined) ||
      (problem.kind === "sign-in-external" && problem.canReturn && lastShown !== undefined);
    showCover(`${LOCAL_ENTRY}${problemQuery(problem)}#waiting`);
    slowCovered = problem.kind === "slow";
    options.outcome(outcome);
  };
  const restoreSlowCover = () => {
    if (!slowCovered || lastShownOutcome === undefined) return;
    const outcome = lastShownOutcome;
    retryAddress = undefined;
    uncover();
    options.outcome(outcome);
  };
  const finishNavigation = (outcome: string) => {
    if (activeNavigation === undefined) return;
    const finished = activeNavigation;
    activeNavigation = undefined;
    log(Fiber.interrupt(finished.timer));
    const waitedMs = Math.max(0, nowMs() - finished.startedAtMs);
    log(Effect.logInfo("navigation ended", { host: finished.host, outcome, waitedMs }));
  };
  const startNavigation = (address: string) => {
    const host = hostOf(address);
    if (host === "") return;
    if (activeNavigation !== undefined) finishNavigation("superseded");
    const id = ++navigationSeq;
    const startedAtMs = nowMs();
    log(Effect.logInfo("navigation started", { host }));
    const timer = log(
      Effect.sleep(options.stallAfter).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (activeNavigation?.id !== id || contents.isDestroyed()) return;
            const waitedMs = Math.max(0, nowMs() - startedAtMs);
            log(Effect.logWarning("navigation stalled", { host: activeNavigation.host, waitedMs }));
            if (pending === undefined) {
              showProblem(
                { kind: "slow", host: activeNavigation.host },
                { outcome: "slow" },
                activeNavigation.address,
              );
            }
            notifyStallWaiters();
          }),
        ),
      ),
    );
    activeNavigation = { id, address, host, startedAtMs, timer };
  };
  // A refused navigation ends without any failure: a page that shows stays as it is, except when
  // an in-window sign-in left for Google/Apple or another foreign domain, or in place of nothing /
  // the app's cover page where the reason must show.
  onMainFrameRefused(contents, (refused) => {
    finishNavigation("refused");
    if (refused.signInRefusal !== undefined) {
      const host = hostOf(refused.address);
      const problem: PageProblem =
        refused.signInRefusal === "provider"
          ? { kind: "sign-in-provider", host }
          : {
              kind: "sign-in-external",
              host,
              canReturn:
                isSigningIn(contents) && lastShown !== undefined && isGitHubSignIn(lastShown),
            };
      showProblem(
        problem,
        { outcome: "refused", inBrowser: false },
        lastShown ?? options.startAddress,
      );
      return;
    }
    const inBrowser = destinationOf(refused.address)._tag === "SystemBrowser";
    if (lastShown === undefined && inBrowser && options.leftForBrowser !== undefined) {
      options.outcome({ outcome: "refused", inBrowser });
      return options.leftForBrowser();
    }
    if (lastShown !== undefined && covered === undefined) {
      return options.outcome({ outcome: "refused", inBrowser });
    }
    showProblem(
      { kind: inBrowser ? "browser" : "refused", host: hostOf(refused.address) },
      { outcome: "refused", inBrowser },
      lastShown ?? options.startAddress,
    );
  });
  contents.on("did-start-navigation", (event) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    if (isSignInTarget(event.url)) signInTarget = event.url;
    startNavigation(event.url);
  });
  contents.on("did-redirect-navigation", (event) => {
    if (!event.isMainFrame || event.isSameDocument || activeNavigation === undefined) return;
    const nextHost = hostOf(event.url);
    if (nextHost === "") return;
    activeNavigation.address = event.url;
    activeNavigation.host = nextHost;
  });
  contents.on("did-navigate", (_event, address, responseCode) => {
    const host = hostOf(address);
    // The tailnet helper's proxy answered instead of the page: never an Environment's own page.
    if (responseCode === 407) {
      finishNavigation("proxy-refused");
      log(Effect.logWarning("page refused by the proxy", { host }));
      showProblem({ kind: "proxy", host }, { outcome: "proxy-refused" }, address);
      return;
    }
    if (responseCode <= 0) return;
    if (responseCode === 403 && isOAuthCallback(address)) {
      finishNavigation("sign-in-callback-refused");
      const retryTarget = signInTarget ?? `https://${host}/`;
      signInExplained = false;
      signInTarget = undefined;
      clearCallbackHistory = true;
      log(Effect.logWarning("sign-in callback refused", { host, responseCode }));
      showProblem(
        { kind: "sign-in-callback-refused" },
        { outcome: "shown", responseCode },
        retryTarget,
      );
      return;
    }
    finishNavigation("shown");
    const signingIn = isSigningIn(contents);
    if (!signingIn) {
      signInExplained = false;
      signInTarget = undefined;
      if (clearCallbackHistory) {
        clearCallbackHistory = false;
        contents.navigationHistory.clear();
        options.historyCleared();
      }
    }
    lastShown = address;
    lastShownOutcome = { outcome: "shown", responseCode };
    pending = undefined;
    retryAddress = undefined;
    log(Effect.logInfo("page shown", { host, responseCode }));
    if (
      signingIn &&
      !signInExplained &&
      responseCode >= 200 &&
      responseCode < 300 &&
      isGitHubLoginForm(address)
    ) {
      signInExplained = true;
      showProblem({ kind: "sign-in-required" }, { outcome: "shown", responseCode }, address);
      return;
    }
    options.outcome({ outcome: "shown", responseCode });
    if (covered !== undefined) uncover();
  });
  contents.on("did-fail-load", (_event, code, description, address, isMainFrame) => {
    if (!isMainFrame) return;
    // An abort follows a newer navigation, a page's stop or a download, or the proxy's 407 above.
    if (code === -3) {
      if (
        activeNavigation !== undefined &&
        activeNavigation.address === address &&
        !contents.isLoadingMainFrame()
      ) {
        finishNavigation("aborted");
        if (!stoppingToReload) restoreSlowCover();
      }
      return;
    }
    signInExplained = false;
    signInTarget = undefined;
    const host = hostOf(address);
    if (UNREACHABLE.has(code) && options.servedByTailnet(address)) {
      finishNavigation("waiting");
      log(Effect.logWarning("page waits for its tailnet", { host, code }));
      pending = address;
      retryAddress = address;
      uncoverOnRetry = false;
      const tailnet = options.servingTailnet(address);
      const problem = { kind: "waiting" as const, code, host };
      showCover(
        `${LOCAL_ENTRY}${problemQuery(tailnet === undefined ? problem : { ...problem, tailnet })}#waiting`,
      );
      options.outcome({ outcome: "waiting", code });
      return;
    }
    finishNavigation("failed");
    log(Effect.logWarning("page failed", { host, code, description }));
    // Only a page of the Organization's network fails for want of it; any other failure, the
    // public Dashboard's for one, keeps its own reason (review of #84).
    const kind = options.networkMissing() && isOrganizationHost(host) ? "network" : "failed";
    showProblem({ kind, code, host }, { outcome: "failed", code }, address);
  });
  contents.on("did-stop-loading", () => {
    if (activeNavigation !== undefined && !contents.isLoadingMainFrame()) {
      finishNavigation("stopped");
      if (!stoppingToReload) restoreSlowCover();
    }
  });
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    finishNavigation("crashed");
    lastShownOutcome = undefined;
    signInExplained = false;
    signInTarget = undefined;
    clearCallbackHistory = false;
    const retry = lastShown ?? options.startAddress;
    const host = hostOf(retry);
    log(Effect.logError("page renderer gone", { reason: details.reason }));
    showProblem(
      host === "" ? { kind: "crashed" } : { kind: "crashed", host },
      { outcome: "crashed", reason: details.reason },
      retry,
    );
  });
  // One attempt at a time: the next waits until the previous load has finished or failed, so a
  // reachable Environment that answers slowly is not cancelled by the next attempt.
  yield* Effect.sleep(RETRY_EVERY).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        const address = pending;
        if (address === undefined || contents.isDestroyed()) return Effect.void;
        return Effect.tryPromise({
          try: () => contents.loadURL(address),
          catch: (failure) => new RemoteLoadError({ code: codeOf(failure) }),
        }).pipe(Effect.ignore);
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  const loadUntilSettledOrStalled = (address: string): Promise<void> =>
    new Promise<void>((resolve) => {
      const done = () => {
        stallWaiters.delete(done);
        resolve();
      };
      // Stop any still-pending load first: Chromium coalesces loadURL to the same pending URL
      // instead of opening a fresh request.
      if (contents.isLoadingMainFrame()) {
        stoppingToReload = true;
        try {
          contents.stop();
        } finally {
          stoppingToReload = false;
        }
      }
      stallWaiters.add(done);
      void contents.loadURL(address).then(done, done);
    });
  const retry = async () => {
    if (contents.isDestroyed()) return;
    if (uncoverOnRetry && lastShown !== undefined) {
      uncover();
      return;
    }
    const address = retryAddress ?? (contents.getURL() || options.startAddress);
    await loadUntilSettledOrStalled(address);
  };
  return {
    retry,
    // The Environment is left: its address no longer loads again by itself, so a slow first page
    // is not cut off by the next attempt (review of #70).
    first: async () => {
      if (contents.isDestroyed()) return;
      pending = undefined;
      retryAddress = undefined;
      uncoverOnRetry = false;
      signInExplained = false;
      signInTarget = undefined;
      await loadUntilSettledOrStalled(options.firstAddress);
    },
    reload: () => {
      if (contents.isDestroyed()) return;
      if (covered !== undefined) void retry();
      else contents.reload();
    },
    waitsForNetwork: (address) => {
      if (covered !== undefined || lastShown !== undefined) return;
      showCover(`${LOCAL_ENTRY}${waitingQuery(options.servingTailnet(address))}#waiting`);
    },
    downloadStarted: () => {
      finishNavigation("download");
      restoreSlowCover();
    },
  } satisfies PageWatch;
});

// What the strip asks for, decoded before it acts (every value from outside goes through Schema).
const TabCommandSchema = Schema.Union([
  Schema.TaggedStruct("Activate", { id: Schema.Number }),
  Schema.TaggedStruct("Close", { id: Schema.Number }),
  Schema.TaggedStruct("Move", { id: Schema.Number, to: Schema.Number }),
  Schema.TaggedStruct("New", {}),
  Schema.TaggedStruct("Back", {}),
  Schema.TaggedStruct("Forward", {}),
  Schema.TaggedStruct("Reload", {}),
  Schema.TaggedStruct("ShowDownload", {}),
  Schema.TaggedStruct("Bubble", { height: Schema.Number }),
]);
// The most the strip's bubble may take over the page.
const BUBBLE_MAX = 480;
const decodeTabCommand = Schema.decodeUnknownEffect(TabCommandSchema);

// One tab: its page's view, the scope its page and watch live in, and the app's page that shows
// in its place while the page cannot.
interface Tab {
  readonly id: number;
  readonly view: Electron.WebContentsView;
  readonly scope: Scope.Closeable;
  watch: PageWatch | undefined;
  cover: string | undefined;
  // How the tab's last navigation ended, for Copy status once the tab comes to the front.
  outcome: PageOutcome;
  // Whether a page of Lazurio opened the tab, and whether it has shown a page since (Downloads.ts).
  readonly fromPage: boolean;
  shown: boolean;
  // Whether its page asked for the microphone, which the app refused (PagePermissions.ts), until
  // the tab shows another page.
  microphone: boolean;
}

export const open = Effect.fn("MainWindow.open")(function* (options: MainWindowOptions) {
  yield* serveStatus(options.status);
  const context = yield* Effect.context<Scope.Scope>();
  const runSync = Effect.runSyncWith(context);
  const runFork = Effect.runForkWith(context);
  const windowScope = yield* Scope.Scope;
  const mac = (yield* HostProcess.Platform) === "darwin";
  const window = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Electron.BaseWindow({
          width: 1280,
          height: 800,
          show: false,
          title: APP_NAME,
          backgroundColor: WINDOW_BACKGROUND,
        }),
    ),
    (window) =>
      Effect.sync(() => {
        if (!window.isDestroyed()) window.destroy();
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
  const local = yield* acquireView(viewOptions({ preload: options.preloadPath }));
  local.setBackgroundColor(WINDOW_BACKGROUND);
  registerView(local.webContents, "Local");
  window.contentView.addChildView(local);
  // The strip, also without a page: its label at the end (TabStrip.tsx) says what the person
  // needs to know, and without a page it is the only place for Stop.
  const strip = yield* acquireView(viewOptions({ preload: options.preloadPath }));
  // See-through below its 40 px, where its bubble lies over the page while open.
  strip.setBackgroundColor("#00000000");
  registerView(strip.webContents, "Local");
  window.contentView.addChildView(strip);

  // The tabs, by id, and their order with the one in front (Tabs.ts). The first tab's page is the
  // window's first page; its view comes right after the column, the app's page for a page that
  // cannot show after it, then every other tab, and the strip last.
  const tabs = new Map<number, Tab>();
  // The height the strip's bubble takes over the page while it is open, and the most it has.
  let bubbleHeight = 0;
  let bubbleRoom = 0;
  let list: TabList | undefined;
  let nextId = 1;
  let waiting: Electron.WebContentsView | undefined;
  // The address the app's page in a tab's place has loaded, and the one it loads now.
  let coverLoaded: string | undefined;
  let coverLoading: string | undefined;
  const firstAddress = Option.getOrUndefined(options.remoteUrl);

  // The sentence beside the tabs about the last download a page started, and when it goes.
  let download: DownloadNote | undefined;
  let downloadShown: DownloadShown | undefined;
  let downloadClears: Fiber.Fiber<void> | undefined;
  let nextDownload = 1;
  const front = (): Tab | undefined => (list === undefined ? undefined : tabs.get(list.active));
  const pageOf = (tab: Tab | undefined): Electron.WebContents | undefined =>
    liveContents(tab?.view);
  const tabsView = (): TabsView => {
    const shown = pageOf(front());
    return {
      tabs: (list?.order ?? []).flatMap((id) => {
        const tab = tabs.get(id);
        const contents = pageOf(tab);
        if (contents === undefined) return [];
        return [
          {
            id,
            title: tabTitleOf(contents.getURL()),
            loading: contents.isLoading(),
            ...(tab?.microphone === true ? { microphone: true as const } : {}),
          },
        ];
      }),
      active: list?.active ?? 0,
      canClose: list !== undefined && canClose(list),
      canGoBack: shown?.navigationHistory.canGoBack() ?? false,
      canGoForward: shown?.navigationHistory.canGoForward() ?? false,
      ...(download === undefined ? {} : { download }),
      bubbleRoom,
    };
  };
  // The strip learns every change of the tabs, their pages and the front tab's history.
  const publish = () => {
    liveContents(strip)?.send(TABS_CHANGED_CHANNEL, tabsView());
  };
  let pageVisible = true;
  let lastStatusFullWidth = false;
  // The front tab's page shows, or the app's page in its place once that has loaded, so a previous
  // reason never flashes; every other tab is hidden.
  const showFront = () => {
    const shown = front();
    const want = shown?.cover;
    const ready = want !== undefined && coverLoaded === want;
    for (const tab of tabs.values()) tab.view.setVisible(pageVisible && tab === shown && !ready);
    waiting?.setVisible(pageVisible && ready);
    const cover = liveContents(waiting);
    if (cover === undefined || want === undefined || ready || coverLoading === want) return;
    coverLoading = want;
    const loaded = () => {
      if (coverLoading !== want) return;
      coverLoading = undefined;
      coverLoaded = want;
      showFront();
    };
    if (cover.getURL() === want) loaded();
    else void cover.loadURL(want).then(loaded, loaded);
  };

  const layout = () => {
    // A page may still report a navigation while the window closes (a front tab's page that answers
    // late): a destroyed window has nothing to lay out.
    if (window.isDestroyed()) return;
    // The content view's own size: on Linux the menu bar takes part of the content size.
    const { width, height } = window.contentView.getBounds();
    const laid = windowLayout({
      width,
      height,
      hasPage: list !== undefined,
      statusShown: options.statusShown(),
      labelShown: options.labelShown(),
      bubbleHeight,
    });
    if (laid.bubbleRoom !== bubbleRoom) {
      bubbleRoom = laid.bubbleRoom;
      publish();
    }
    strip.setVisible(laid.stripVisible);
    strip.setBounds(laid.stripBounds);
    local.setVisible(laid.localVisible);
    local.setBounds(laid.localBounds);
    for (const tab of tabs.values()) tab.view.setBounds(laid.pageBounds);
    waiting?.setBounds(laid.pageBounds);
    if (laid.pageVisible !== pageVisible) {
      pageVisible = laid.pageVisible;
      showFront();
    }
    if (laid.statusFullWidth !== lastStatusFullWidth) {
      lastStatusFullWidth = laid.statusFullWidth;
      options.statusLayoutChanged?.(laid.statusFullWidth);
    }
  };

  // The front tab changed, or its page: the window shows it, the menu follows its history, Agent
  // Desktop learns its page (its offer to add the Environment) and the strip redraws.
  const frontChanged = () => {
    showFront();
    const shown = front();
    const contents = pageOf(shown);
    if (shown !== undefined && contents !== undefined) {
      options.pageOutcome(shown.outcome);
      options.pageShown(contents.getURL());
    }
    options.historyChanged();
    publish();
  };
  const activate = (next: TabList) => {
    const before = list?.active;
    list = next;
    if (next.active === before) return;
    frontChanged();
    pageOf(front())?.focus();
  };

  // A tab leaves the window: its view, and its scope with its page and watch.
  const removeTab = (tab: Tab) => {
    tabs.delete(tab.id);
    window.contentView.removeChildView(tab.view);
    runFork(Scope.close(tab.scope, Exit.void));
  };

  const closeTab = (id: number) => {
    if (list === undefined) return;
    // The window keeps one tab at least: closing the last one closes the window, which hides it.
    if (!canClose(list)) {
      window.close();
      return;
    }
    const tab = tabs.get(id);
    if (tab === undefined) return;
    const before = list.active;
    list = closed(list, id);
    removeTab(tab);
    if (list.active !== before) {
      frontChanged();
      pageOf(front())?.focus();
    } else publish();
  };

  // A new order of the same tabs, the same one in front: only the strip changes.
  const reorder = (next: TabList) => {
    list = next;
    publish();
  };
  const tabKey = (key: TabKey) => {
    if (list === undefined) return;
    switch (key._tag) {
      case "New":
        return newTab();
      case "Close":
        return closeTab(list.active);
      case "Step":
        return activate(stepped(list, key.by));
      case "Move":
        return reorder(shifted(list, key.by));
      case "Position":
        return activate(atPosition(list, key.position));
    }
  };
  const reloadPage = () => front()?.watch?.reload();
  // F5 reloads the page as View > Reload page does, and the tabs' keys act (Tabs.tabKeyOf): a menu
  // item has one accelerator, and a page holds the focus. Every view of the window, Agent
  // Desktop's bar included: its Stop may hold the focus.
  const catchKeys = (contents: Electron.WebContents) => {
    contents.on("before-input-event", (event, input) => {
      const key = tabKeyOf(input, mac);
      if (key !== undefined && list !== undefined) {
        event.preventDefault();
        tabKey(key);
        return;
      }
      if (input.type !== "keyDown" || input.key !== "F5") return;
      if (input.control || input.alt || input.meta || input.shift) return;
      event.preventDefault();
      reloadPage();
    });
  };

  // A tab for the view: registered as a page of Lazurio before it loads anything, with a watch of
  // its page in a scope of its own that closes with the tab or with the window.
  const addTab = (view: Electron.WebContentsView, startAddress: string, fromPage: boolean): Tab => {
    const id = nextId++;
    const contents = view.webContents;
    registerView(contents, "Lazurio");
    const scope = runSync(Scope.fork(windowScope, "sequential"));
    // Set once the app itself closes the tab's page: only a page that closed itself (a window it
    // opened, closed by window.close()) closes its tab.
    let ending = false;
    runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          ending = true;
          if (!contents.isDestroyed()) contents.close();
        }),
      ),
    );
    const tab: Tab = {
      id,
      view,
      scope,
      watch: undefined,
      cover: undefined,
      outcome: { outcome: "none" },
      fromPage,
      shown: false,
      microphone: false,
    };
    tabs.set(id, tab);
    const isFront = () => list?.active === id;
    contents.on("did-navigate", (_event, _address, responseCode) => {
      if (responseCode > 0) tab.shown = true;
      tab.microphone = false;
      if (isFront()) frontChanged();
      else publish();
    });
    contents.on("did-navigate-in-page", () => {
      if (isFront()) options.historyChanged();
      publish();
    });
    contents.on("did-start-loading", publish);
    contents.on("did-stop-loading", publish);
    catchKeys(contents);
    onOpenTab(contents, openFromPage);
    // A page closes its own tab (window.close() of a window it opened), as in a browser.
    // The window's last tab gives its place to a new tab with the window's first page, so the
    // window never keeps a tab without a page (review of #96). After the page is gone: Chromium
    // makes no new page while it tears one down.
    contents.on("destroyed", () => {
      if (ending) return;
      runFork(
        Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (window.isDestroyed() || tabs.get(id) !== tab || list === undefined) return;
              if (canClose(list)) return closeTab(id);
              // The new tab takes the dead one's place in the list (Tabs.opened puts it first).
              removeTab(tab);
              list = { order: [], active: id };
              newTab();
            }),
          ),
        ),
      );
    });
    window.contentView.addChildView(view, window.contentView.children.indexOf(strip));
    tab.watch = runSync(
      Scope.provide(scope)(
        watchPage({
          remote: view,
          startAddress,
          firstAddress: firstAddress ?? startAddress,
          servedByTailnet: options.servedByTailnet,
          servingTailnet: options.servingTailnet,
          networkMissing: options.networkMissing,
          // Copy status tells how the front tab's page ended.
          outcome: (outcome) => {
            tab.outcome = outcome;
            if (isFront()) options.pageOutcome(outcome);
          },
          coverChanged: (address) => {
            tab.cover = address;
            if (isFront()) showFront();
          },
          historyCleared: () => {
            if (isFront()) options.historyChanged();
            publish();
          },
          ...(fromPage ? { leftForBrowser: () => closeTab(id) } : {}),
          stallAfter: options.navigationStallAfter ?? STALLED_NAVIGATION_AFTER,
        }),
      ),
    );
    return tab;
  };

  // A page of Lazurio opened a window (Hardening.onOpenTab): a new tab after the one in front,
  // which Chromium loads with the page's address, or leaves empty for the page to navigate.
  function openFromPage(request: TabRequest): Electron.WebContents {
    // Electron passes the page's new web contents in the options, beside their preferences; its
    // types leave the web contents out.
    const given: Electron.BrowserWindowConstructorOptions & {
      readonly webContents?: Electron.WebContents;
    } = request.options;
    const view = new Electron.WebContentsView({
      ...(given.webContents === undefined ? {} : { webContents: given.webContents }),
      ...(given.webPreferences === undefined ? {} : { webPreferences: given.webPreferences }),
    });
    const start = request.address === "about:blank" ? (firstAddress ?? "") : request.address;
    const tab = addTab(view, start, true);
    if (list !== undefined) {
      const next = opened(list, tab.id, request.background);
      list = next;
      layout();
      if (request.background) {
        showFront();
        publish();
      } else {
        frontChanged();
        view.webContents.focus();
      }
    }
    return view.webContents;
  }

  // A new tab of the person's own (Ctrl/Cmd+T, the strip's +): the window's first page.
  function newTab(): void {
    if (list === undefined || firstAddress === undefined) return;
    const view = new Electron.WebContentsView(viewOptions({ partition: REMOTE_PARTITION }));
    const tab = addTab(view, firstAddress, false);
    list = opened(list, tab.id, false);
    layout();
    frontChanged();
    view.webContents.focus();
    runFork(
      loadRemote(window, view, firstAddress, options.whenReachable, (url) =>
        tab.watch?.waitsForNetwork(url),
      ),
    );
  }

  let first: Tab | undefined;
  if (firstAddress !== undefined) {
    const remote = new Electron.WebContentsView(viewOptions({ partition: REMOTE_PARTITION }));
    first = addTab(remote, firstAddress, false);
    list = single(first.id);
    yield* hardenSession(remote.webContents.session, {
      microphoneRefused: (contents) => {
        const tab = [...tabs.values()].find((candidate) => pageOf(candidate) === contents);
        if (tab === undefined || tab.microphone) return;
        tab.microphone = true;
        runFork(Effect.logInfo("microphone refused", { host: hostOf(contents.getURL()) }));
        publish();
      },
    });
    // The app's own page in a tab's place while its page cannot show. It has the bridge, so it can
    // open the status column.
    waiting = yield* acquireView(viewOptions({ preload: options.preloadPath }));
    waiting.setBackgroundColor(WINDOW_BACKGROUND);
    registerView(waiting.webContents, "Local");
    waiting.setVisible(false);
    window.contentView.addChildView(waiting, window.contentView.children.indexOf(strip));
    // A download a page starts (Downloads.ts): Electron's Save dialog stays; a tab a page opened
    // for it and that shows nothing closes once the person chose, and the strip says where the
    // file goes. The log names the host and how it ended, never the file or its path.
    const downloadEvent = (event: DownloadEvent) => {
      const next = nextShown(downloadShown, event);
      if (next === downloadShown) return;
      downloadShown = next;
      if (downloadClears !== undefined) runFork(Fiber.interrupt(downloadClears));
      downloadClears = undefined;
      download = next?.note;
      publish();
      if (next === undefined || !next.ended || next.note === undefined) return;
      downloadClears = runFork(
        Effect.sleep(Duration.millis(NOTE_AFTER_END_MS)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              downloadClears = undefined;
              downloadShown = undefined;
              download = undefined;
              publish();
            }),
          ),
        ),
      );
    };
    const onDownload = (
      _event: Electron.Event,
      item: Electron.DownloadItem,
      contents: Electron.WebContents,
    ) => {
      const tab = [...tabs.values()].find((candidate) => pageOf(candidate) === contents);
      tab?.watch?.downloadStarted();
      const closes = closesTab(tab);
      const host = hostOf(item.getURL());
      const id = nextDownload++;
      if (options.downloadPath !== undefined) {
        item.setSavePath(options.downloadPath(item.getFilename()));
      }
      runFork(Effect.logInfo("download started", { host, emptyTab: closes }));
      let chosen = false;
      const chose = (ended: boolean) => {
        if (chosen || !choiceMade(item.getSavePath(), ended)) return;
        chosen = true;
        if (closes && tab !== undefined && tabs.get(tab.id) === tab) closeTab(tab.id);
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
        const session = Electron.session.fromPartition(REMOTE_PARTITION);
        session.on("will-download", onDownload);
        return session;
      }),
      (session) =>
        Effect.sync(() => {
          session.off("will-download", onDownload);
        }),
    );
  }
  // Also without a page, whose strip has no tabs: every command but the bubble then has nothing
  // to act on.
  yield* serveTabs({
    view: tabsView,
    command: (command) => {
      if (command._tag === "Bubble") {
        const wanted = Number.isFinite(command.height) ? command.height : 0;
        bubbleHeight = Math.max(0, Math.min(BUBBLE_MAX, Math.round(wanted)));
        return layout();
      }
      if (list === undefined) return;
      switch (command._tag) {
        case "Activate":
          return activate(activated(list, command.id));
        case "Close":
          return closeTab(command.id);
        case "Move":
          return reorder(moved(list, command.id, command.to));
        case "New":
          return newTab();
        case "Back":
          return goBack();
        case "Forward":
          return goForward();
        case "Reload":
          return reloadPage();
        case "ShowDownload":
          if (downloadShown?.note?.phase !== "saved") return;
          return (options.revealFile ?? Electron.shell.showItemInFolder)(downloadShown.savePath);
      }
    },
  });
  layout();
  // The content view changes size with the window and, on Linux, when the menu bar appears.
  window.contentView.on("bounds-changed", layout);
  for (const view of [local, waiting, strip]) {
    if (view !== undefined) catchKeys(view.webContents);
  }
  function goBack(): void {
    const history = pageOf(front())?.navigationHistory;
    if (history?.canGoBack() === true) history.goBack();
  }
  function goForward(): void {
    const history = pageOf(front())?.navigationHistory;
    if (history?.canGoForward() === true) history.goForward();
  }
  options.controls({
    relayout: layout,
    reloadPage,
    goBack,
    goForward,
    history: () => {
      const history = pageOf(front())?.navigationHistory;
      return {
        canGoBack: history?.canGoBack() ?? false,
        canGoForward: history?.canGoForward() ?? false,
      };
    },
    retryPage: () => front()?.watch?.retry() ?? Promise.resolve(),
    firstPage: () => front()?.watch?.first() ?? Promise.resolve(),
    tabs: () => ({ open: list !== undefined }),
    tabKey,
  });
  // A BaseWindow does not close its views' pages; they close here or with the scope.
  window.on("closed", () => {
    const pages = [...tabs.values()].map(pageOf);
    tabs.clear();
    for (const contents of [local, waiting, strip].map(liveContents)) contents?.close();
    for (const contents of pages) contents?.close();
  });

  yield* Effect.promise(() => local.webContents.loadURL(LOCAL_ENTRY));
  if (waiting !== undefined) {
    const view = waiting;
    yield* Effect.promise(() => view.webContents.loadURL(`${LOCAL_ENTRY}#waiting`));
    coverLoaded = `${LOCAL_ENTRY}#waiting`;
  }
  yield* Effect.promise(() => strip.webContents.loadURL(`${LOCAL_ENTRY}?view=tabs`));
  if (options.showOnLoad()) window.show();
  if (first !== undefined && firstAddress !== undefined) {
    const firstTab = first;
    yield* loadRemote(window, first.view, firstAddress, options.whenReachable, (url) =>
      firstTab.watch?.waitsForNetwork(url),
    );
  }
  return window;
});

// The strip's requests: the tabs' state, and what it asks for. Only a frame of the app's own
// files may ask (isLocalSender).
const serveTabs = (handlers: {
  readonly view: () => TabsView;
  readonly command: (command: TabCommand) => void;
}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      Electron.ipcMain.handle(TABS_CHANNEL, (event) => {
        if (!isLocalSender(event)) throw new Error("refused: not a local window of the app");
        // Another strip, the unified window's top bar, has no tabs, only its bubble's room.
        const otherStrip = bubbleOf(event.sender.id);
        if (otherStrip !== undefined) return roomView(otherStrip.room());
        return handlers.view();
      });
      Electron.ipcMain.handle(TAB_COMMAND_CHANNEL, async (event, argument: unknown) => {
        if (!isLocalSender(event)) throw new Error("refused: not a local window of the app");
        const command = await Effect.runPromise(decodeTabCommand(argument));
        // Another strip's bubble, the unified window's top bar's, resizes that strip (StripBubbles).
        const otherStrip = command._tag === "Bubble" ? bubbleOf(event.sender.id) : undefined;
        if (otherStrip !== undefined && command._tag === "Bubble") {
          return otherStrip.resize(command.height);
        }
        handlers.command(command);
      });
    }),
    () =>
      Effect.sync(() => {
        Electron.ipcMain.removeHandler(TABS_CHANNEL);
        Electron.ipcMain.removeHandler(TAB_COMMAND_CHANNEL);
      }),
  );
