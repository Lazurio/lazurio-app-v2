import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import type { PageOutcome } from "../shared/bridge.ts";
import {
  problemQuery,
  waitingQuery,
  withFirstTarget,
  type FirstPageTarget,
  type PageProblem,
} from "../shared/pageProblem.ts";

import { hostOf, isSigningIn, onMainFrameRefused } from "./Hardening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import {
  destinationOf,
  isGitHubLoginForm,
  isGitHubSignIn,
  isOAuthCallback,
  isOrganizationHost,
  isSignInTarget,
} from "./Navigation.ts";

// Shared remote-page loader and tailnet/failure cover watch used by both the legacy main window
// and the unified window's right panel (Waiting.tsx cover, slow-load stall timer, Retry, First).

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

// What the remote page's renderer sees, for the log (visibility, inner size, idle time).
const PAGE_STATE = `({ visibility: document.visibilityState, width: innerWidth, height: innerHeight })`;

interface PageShownRouting {
  readonly source: "main" | "panel";
  readonly url: string;
  readonly frontPage: string | undefined;
  readonly entersOverview: (previous: string | undefined, next: string) => boolean;
  readonly onShellNames: () => void;
  readonly onDevicePageShown: (url: string) => void;
  readonly onOverviewEntered: () => void;
}

// Routes a committed remote-page load: ShellNames runs for both windows, while Agent Desktop's
// addable offer and Overview network-directory refreshes stay scoped to the main window alone.
export const routePageShown = (input: PageShownRouting): string | undefined => {
  input.onShellNames();
  if (input.source !== "main") return input.frontPage;
  input.onDevicePageShown(input.url);
  if (input.entersOverview(input.frontPage, input.url)) input.onOverviewEntered();
  return input.url;
};

// A view's page while it lives; a destroyed view's webContents throws on access during quit.
export const liveContents = (
  view: Electron.WebContentsView | undefined,
): Electron.WebContents | undefined => {
  const contents: Electron.WebContents | undefined = view?.webContents;
  return contents === undefined || contents.isDestroyed() ? undefined : contents;
};

export const loadRemote = Effect.fn("RemotePageWatch.loadRemote")(function* (
  window: Electron.BaseWindow,
  view: Electron.WebContentsView,
  url: string,
  whenReachable: (url: string) => Effect.Effect<void>,
  waitsForNetwork: (url: string) => void,
) {
  // Load only once the page's tailnet runs; if it takes > 500 ms, show the Waiting cover meanwhile.
  const reachable = yield* whenReachable(url).pipe(Effect.timeoutOption(Duration.millis(500)));
  if (Option.isNone(reachable)) {
    waitsForNetwork(url);
    yield* whenReachable(url);
  }
  if (view.webContents.isDestroyed()) return;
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
  if (view.webContents.isDestroyed() || window.isDestroyed()) return;
  const page = yield* Effect.tryPromise({
    try: () => view.webContents.executeJavaScript(PAGE_STATE) as Promise<unknown>,
    catch: (failure) => new RemoteLoadError({ code: codeOf(failure) }),
  }).pipe(Effect.orElseSucceed(() => "unknown"));
  if (view.webContents.isDestroyed() || window.isDestroyed()) return;
  yield* Effect.logInfo("remote view", {
    windowVisible: window.isVisible(),
    viewVisible: view.getVisible(),
    bounds: view.getBounds(),
    page,
    idleSeconds: Electron.powerMonitor.getSystemIdleTime(),
  });
});

// Chromium's errors for a tailnet's page its node cannot reach yet (approval wait or network down).
const UNREACHABLE: ReadonlySet<number> = new Set([-21, -102, -105, -109, -111, -118, -130]);
// How often a waiting page tries its address again.
const RETRY_EVERY = "5 seconds";
// How long a main-frame navigation may stay pending before showing the slow-loading cover.
export const STALLED_NAVIGATION_AFTER = Duration.seconds(20);

export interface PageWatch {
  readonly retry: () => Promise<void>;
  readonly first: () => Promise<void>;
  readonly reload: () => void;
  // The first load waits for its tailnet: the app's page says why, until a page shows.
  readonly waitsForNetwork: (address: string) => void;
  // A download took over the pending navigation: cancel the stall timer so no false cover shows.
  readonly downloadStarted: () => void;
}

// The page never stays blank (#36): an unreachable tailnet's page waits and retries every 5 s;
// other failures, refused redirects, proxy 407, or gone renderers show a Waiting cover with Retry.
export const watchPage = Effect.fn("RemotePageWatch.watchPage")(function* (options: {
  readonly remote: Electron.WebContentsView;
  // Where Retry goes while the view has shown no page yet.
  readonly startAddress: string;
  // The window's first page (Overview, or the Environment's own Launchpad in an Environment panel).
  readonly firstAddress: string;
  readonly firstTarget?: FirstPageTarget;
  readonly servedByTailnet: (address: string) => boolean;
  readonly servingTailnet: (address: string) => string | undefined;
  readonly networkMissing: () => boolean;
  readonly outcome: (outcome: PageOutcome) => void;
  // The app's page that says why the page does not show, to show in its place; none for the page.
  readonly coverChanged: (address: string | undefined) => void;
  // The page cleared a stale /oauth2/callback history entry after recovering from HTTP 403.
  readonly historyCleared: () => void;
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
  // Shown at most once per in-window sign-in; resets once the view leaves sign-in.
  let signInExplained = false;
  // The Environment page a navigation was trying to open before sign-in intercepted it.
  let signInTarget: string | undefined = isSignInTarget(options.startAddress)
    ? options.startAddress
    : undefined;
  // Clear a stale 403 /oauth2/callback history entry once the next non-sign-in page loads.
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
  const firstTarget: FirstPageTarget = options.firstTarget ?? "overview";
  const coverUrl = (query: string) =>
    `${LOCAL_ENTRY}${withFirstTarget(query, firstTarget)}#waiting`;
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
    showCover(coverUrl(problemQuery(problem)));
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
  // A refused navigation leaves an existing page intact unless it left an in-window sign-in
  // or happened in place of nothing / an active cover.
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
      showCover(coverUrl(problemQuery(tailnet === undefined ? problem : { ...problem, tailnet })));
      options.outcome({ outcome: "waiting", code });
      return;
    }
    finishNavigation("failed");
    log(Effect.logWarning("page failed", { host, code, description }));
    // Only a page of the Organization's network fails for want of it; any other failure keeps
    // its own reason (review of #84).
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
  // One attempt at a time: the next waits until the previous load has finished or failed.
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
      // Stop any still-pending load first: Chromium coalesces loadURL to the same pending URL.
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
    // The Environment is left: its address no longer loads again by itself (review of #70).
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
      showCover(coverUrl(waitingQuery(options.servingTailnet(address))));
    },
    downloadStarted: () => {
      finishNavigation("download");
      restoreSlowCover();
    },
  } satisfies PageWatch;
});
