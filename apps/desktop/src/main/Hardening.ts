import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as Electron from "electron";

import { APP_NAME } from "../shared/appName.ts";
import { localeOf, messages } from "../ui/messages.ts";

import {
  destinationOf,
  step,
  track,
  type Destination,
  type Frame,
  type NavigationStep,
  type SignInRefusal,
  type Tracked,
  type ViewKind,
  windowOpenDecision,
  windowOpenOf,
} from "./Navigation.ts";
import { popUp } from "./ContextMenu.ts";
import {
  asksForMicrophone,
  mayUseMicrophone,
  mayWriteClipboard,
  mediaTypesOf,
} from "./PagePermissions.ts";

// Pages hold no power (decision 0248): every permission is refused but the clipboard's one write
// (PagePermissions.ts), a page opens no window of its own, only a tab, every frame stays on what its
// view is for (with GitHub's sign-in of ADR 0002), and an address outside Lazurio goes to the
// system's browser.

export interface NavigationObserver {
  // Opens an address outside Lazurio in the system's browser.
  readonly openExternally: (url: string) => void;
  // Learns that a frame was refused an address; only end-to-end tests listen.
  readonly refused: (url: string, frame: Frame) => void;
}

// The system could not open the address (on Windows, for example, an account with no application
// for links): the person gets the address to copy instead of nothing happening.
export const browserFailed = (url: string, title: string = APP_NAME) => {
  const text = messages[localeOf(Electron.app.getLocale())].browser;
  void Electron.dialog
    .showMessageBox({
      type: "warning",
      title,
      message: text.failed,
      detail: url,
      buttons: [text.copy, text.close],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response === 0) Electron.clipboard.writeText(url);
    });
};

export const makeElectronObserver = (title: string = APP_NAME): NavigationObserver => ({
  openExternally: (url) => {
    Electron.shell.openExternal(url).catch(() => browserFailed(url, title));
  },
  refused: () => {},
});

export const electronObserver: NavigationObserver = makeElectronObserver();

// What each view the app created is for, the page it shows and its navigation under way
// (Navigation.step). A web contents the app did not register loads nothing.
const views = new WeakMap<Electron.WebContents, Tracked>();

// Who learns that a view's main frame was refused an address (MainWindow): a refused redirect
// ends the load with ERR_ABORTED, which alone does not say why.
export interface MainFrameRefusal {
  readonly address: string;
  readonly step: "Navigate" | "Redirect" | "WindowOpen";
  // Set when the view left an in-window sign-in for Google/Apple or another foreign domain.
  readonly signInRefusal?: SignInRefusal;
}
const refusalListeners = new WeakMap<Electron.WebContents, (refusal: MainFrameRefusal) => void>();

// When a Lazurio page opens another Lazurio page (e.g. a Module app via target=_blank or
// window.open), the single-page host loads that address in the same remote view instead of
// spawning a second tab or popup window.
const sameViewOpeners = new WeakMap<Electron.WebContents, (address: string) => void>();

// Hidden `about:blank` popups (Launchpad's app start / Chat handoff) stay unattached until their
// first navigation, which routes through `routeWindowOpen` and disposes the blank view; unnavigated
// popups close with the opener or after BLANK_HANDOFF_TTL_MS so no state lingers.
interface BlankHandoff {
  readonly source: Electron.WebContents;
  readonly opener: (address: string) => void;
  readonly view: Electron.WebContentsView;
  readonly dispose: (deferClose?: boolean) => void;
}
const BLANK_HANDOFF_TTL_MS = 60_000;
const MAX_PENDING_BLANK_HANDOFFS = 4;
const blankHandoffs = new WeakMap<Electron.WebContents, BlankHandoff>();
const pendingHandoffsBySource = new WeakMap<Electron.WebContents, Set<BlankHandoff>>();

const isBlankAddress = (url: string): boolean => url === "" || url === "about:blank";

export const onOpenInView = (
  contents: Electron.WebContents,
  opener: (address: string) => void,
): void => {
  sameViewOpeners.set(contents, opener);
};

export const onMainFrameRefused = (
  contents: Electron.WebContents,
  listener: (refusal: MainFrameRefusal) => void,
): void => {
  refusalListeners.set(contents, listener);
};

// An address's host for a log line, never its path, query or fragment.
export const hostOf = (address: string): string => URL.parse(address)?.hostname ?? "";

type RefusedStep = "Navigate" | "Redirect" | "WindowOpen";

// Do not parse the address again. A later parse need not reproduce the guard's decision.
export const refusedNavigationLog = (
  tracked: Tracked | undefined,
  destination: Destination | undefined,
  frame: Frame,
  stepName: RefusedStep,
  signInRefusal?: SignInRefusal,
) => {
  const reason = () => {
    if (tracked === undefined) return "unregistered";
    if (signInRefusal !== undefined) return signInRefusal;
    if (destination?._tag === "Blocked") return destination.reason;
    return stepName === "WindowOpen" ? "window-policy" : "view-mismatch";
  };
  return {
    frame,
    step: stepName,
    view: tracked?.shown.kind ?? "unknown",
    underWay: tracked?.underWay?.view.kind ?? "none",
    destination: destination?._tag ?? "unchecked",
    reason: reason(),
  } as const;
};

// A single bounded record lets the sign-in test discard the rest of the process output.
const warnRefused = (report: ReturnType<typeof refusedNavigationLog>) =>
  Effect.runFork(Effect.logWarning(`navigation refused ${JSON.stringify(report)}`));

// Local views hosted in an isolated partition (such as Native Chat) keep full Local navigation
// hardening but never receive AppStatus / DeviceStatus broadcasts meant for the main shell views.
const isolatedLocalViews = new WeakSet<Electron.WebContents>();

export const registerView = (contents: Electron.WebContents, kind: ViewKind): void => {
  views.set(contents, track(kind));
};

// Whether a view's main frame is currently inside an in-window sign-in (Navigation.Tracked).
export const isSigningIn = (contents: Electron.WebContents): boolean =>
  views.get(contents)?.shown.signingIn === true;

export const registerIsolatedLocalView = (contents: Electron.WebContents): void => {
  views.set(contents, track("Local"));
  isolatedLocalViews.add(contents);
};

// The app's own windows that are still open, the only ones that get the bridge's messages.
export const localViews = (): ReadonlyArray<Electron.WebContents> =>
  Electron.webContents
    .getAllWebContents()
    .filter(
      (contents) =>
        !contents.isDestroyed() &&
        !isolatedLocalViews.has(contents) &&
        views.get(contents)?.shown.kind === "Local",
    );

// When each view last got a person's click or key, for the clipboard's one permission
// (PagePermissions.mayWriteClipboard), until its main frame starts another page. A script's call,
// with or without a gesture, is no input.
const lastInput = new WeakMap<Electron.WebContents, number>();
const PERSON_INPUT: ReadonlySet<string> = new Set(["mouseDown", "keyDown", "rawKeyDown"]);

const sinceInput = (contents: Electron.WebContents): number | undefined => {
  const last = lastInput.get(contents);
  return last === undefined ? undefined : performance.now() - last;
};

export interface HardenOptions {
  // A remote session also tells whose page asked for the microphone in vain (PagePermissions.ts).
  readonly microphoneRefused?: (contents: Electron.WebContents) => void;
  // Only Chat's own session, persist:lazurio-chat: its bundle may dictate (mayUseMicrophone).
  readonly chatMicrophone?: boolean;
}

export const hardenSession = (
  session: Electron.Session,
  options: HardenOptions = {},
): Effect.Effect<void> =>
  Effect.sync(() => {
    const microphone = (
      permission: string,
      details: object,
      page: { readonly address: string | undefined; readonly isMainFrame: boolean },
    ) =>
      options.chatMicrophone === true && mayUseMicrophone(permission, mediaTypesOf(details), page);
    session.setPermissionRequestHandler((contents, permission, callback, details) => {
      const address = "requestingUrl" in details ? details.requestingUrl : undefined;
      const isMainFrame = "isMainFrame" in details && details.isMainFrame;
      const granted =
        mayWriteClipboard(permission, { address, isMainFrame, sinceInput: sinceInput(contents) }) ||
        microphone(permission, details, { address, isMainFrame });
      callback(granted);
      if (!granted && options.microphoneRefused !== undefined) {
        if (asksForMicrophone(permission, details)) options.microphoneRefused(contents);
      }
    });
    session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      const address = details.requestingUrl ?? requestingOrigin;
      return (
        mayWriteClipboard(permission, {
          address,
          isMainFrame: details.isMainFrame,
          sinceInput: contents === null ? undefined : sinceInput(contents),
        }) || microphone(permission, details, { address, isMainFrame: details.isMainFrame })
      );
    });
    session.setDevicePermissionHandler(() => false);
    session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  });

const guard = (observer: NavigationObserver) => (contents: Electron.WebContents) => {
  const routeWindowOpen = (
    source: Electron.WebContents,
    url: string,
    opener: ((address: string) => void) | undefined,
    reportRefused: boolean,
  ): void => {
    const before = views.get(source);
    const { action: open, destination } = windowOpenDecision(before?.shown, url);
    if (open === "SystemBrowser") {
      observer.openExternally(url);
      return;
    }
    if (open === "SignInProvider") {
      observer.refused(url, "main");
      refusalListeners.get(source)?.({
        address: url,
        step: "WindowOpen",
        signInRefusal: "provider",
      });
      warnRefused(refusedNavigationLog(before, destination, "main", "WindowOpen", "provider"));
      return;
    }
    if (open === "Tab" && opener !== undefined && !isBlankAddress(url)) {
      opener(url);
      return;
    }
    if (open === "Refused" && reportRefused) {
      observer.refused(url, "main");
      warnRefused(refusedNavigationLog(before, destination, "main", "WindowOpen"));
    }
  };
  contents.setWindowOpenHandler(({ url }) => {
    const opener = sameViewOpeners.get(contents);
    const open = windowOpenOf(views.get(contents)?.shown, url);
    if (open === "Tab" && opener !== undefined && isBlankAddress(url)) {
      return {
        action: "allow",
        outlivesOpener: false,
        createWindow: (options) => {
          // Electron passes the popup's pre-created webContents beside its preferences; forward it
          // into a hidden, unattached view so `window.open("about:blank")` returns a real WindowProxy.
          const given: Electron.BrowserWindowConstructorOptions & {
            readonly webContents?: Electron.WebContents;
          } = options;
          const view = new Electron.WebContentsView({
            ...(given.webContents === undefined ? {} : { webContents: given.webContents }),
            webPreferences: {
              ...given.webPreferences,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webSecurity: true,
            },
          });
          const child = view.webContents;
          let pending = pendingHandoffsBySource.get(contents);
          if (pending === undefined) {
            pending = new Set<BlankHandoff>();
            pendingHandoffsBySource.set(contents, pending);
            contents.once("destroyed", () => {
              const active = pendingHandoffsBySource.get(contents);
              if (active === undefined) return;
              for (const entry of Array.from(active)) entry.dispose();
              pendingHandoffsBySource.delete(contents);
            });
          }
          const activePending = pending;
          while (activePending.size >= MAX_PENDING_BLANK_HANDOFFS) {
            const oldest = activePending.values().next().value;
            if (oldest === undefined) break;
            oldest.dispose();
          }
          let disposed = false;
          let timerFiber: Fiber.Fiber<void> | undefined;
          const stopTimer = () => {
            if (timerFiber === undefined) return;
            const fiber = timerFiber;
            timerFiber = undefined;
            Effect.runFork(Fiber.interrupt(fiber));
          };
          const handoff: BlankHandoff = {
            source: contents,
            opener,
            view,
            dispose: (deferClose = false) => {
              if (disposed) return;
              disposed = true;
              stopTimer();
              blankHandoffs.delete(child);
              activePending.delete(handoff);
              const closeChild = () => {
                if (!child.isDestroyed()) child.close();
              };
              if (deferClose) {
                Effect.runFork(Effect.yieldNow.pipe(Effect.andThen(Effect.sync(closeChild))));
              } else {
                closeChild();
              }
            },
          };
          timerFiber = Effect.runFork(
            Effect.sleep(Duration.millis(BLANK_HANDOFF_TTL_MS)).pipe(
              Effect.andThen(Effect.sync(() => handoff.dispose())),
            ),
          );
          activePending.add(handoff);
          blankHandoffs.set(child, handoff);
          child.once("destroyed", () => {
            stopTimer();
            blankHandoffs.delete(child);
            activePending.delete(handoff);
            disposed = true;
          });
          return child;
        },
      };
    }
    routeWindowOpen(contents, url, opener, false);
    return { action: "deny" };
  });
  const frameOf = (isMainFrame: boolean): Frame => (isMainFrame ? "main" : "sub");
  // Moves the view's state on by one of Electron's reports and says whether it may proceed.
  const advance = (event: NavigationStep, tracked: Tracked | undefined) => {
    if (tracked === undefined)
      return { allowed: false, signInRefusal: undefined, destination: undefined } as const;
    const outcome = step(tracked, event);
    views.set(contents, outcome.tracked);
    // No page of a finished sign-in stays in the view's history, for a page's history.back().
    if (outcome.signInEnded) contents.navigationHistory.clear();
    return outcome;
  };
  const check = (
    event: Electron.Event,
    request: Extract<NavigationStep, { readonly _tag: "Navigate" | "Redirect" }>,
  ) => {
    const before = views.get(contents);
    const outcome = advance(request, before);
    if (outcome.allowed) return;
    event.preventDefault();
    observer.refused(request.address, request.frame);
    const { signInRefusal } = outcome;
    if (request.frame === "main") {
      refusalListeners.get(contents)?.({
        address: request.address,
        step: request._tag,
        ...(signInRefusal === undefined ? {} : { signInRefusal }),
      });
    }
    warnRefused(
      refusedNavigationLog(before, outcome.destination, request.frame, request._tag, signInRefusal),
    );
    // Suppress opening an external sign-in handoff URL in the system browser: its state belongs to
    // this window's session, so continuing in the browser is a dead end.
    if (
      request.frame === "main" &&
      signInRefusal === undefined &&
      destinationOf(request.address)._tag === "SystemBrowser"
    ) {
      observer.openExternally(request.address);
    }
  };
  // Electron reports a navigation's start before a page's request for it (will-frame-navigate),
  // which covers the main frame and every subframe; will-redirect covers server redirects in any
  // frame. A navigation that ends without a page is never reported (Navigation.Tracked).
  contents.on("did-start-navigation", (event) => {
    if (event.isSameDocument) return;
    // A new page starts without the last page's click or key.
    if (event.isMainFrame) lastInput.delete(contents);
    advance(
      { _tag: "Start", address: event.url, frame: frameOf(event.isMainFrame) },
      views.get(contents),
    );
  });
  contents.on("will-frame-navigate", (event) => {
    const handoff = blankHandoffs.get(contents);
    if (handoff !== undefined) {
      if (!event.isMainFrame) {
        event.preventDefault();
        return;
      }
      if (isBlankAddress(event.url)) return;
      event.preventDefault();
      blankHandoffs.delete(contents);
      routeWindowOpen(handoff.source, event.url, handoff.opener, true);
      handoff.dispose(true);
      return;
    }
    check(event, { _tag: "Navigate", address: event.url, frame: frameOf(event.isMainFrame) });
  });
  contents.on("will-redirect", (event) =>
    check(event, { _tag: "Redirect", address: event.url, frame: frameOf(event.isMainFrame) }),
  );
  contents.on("did-navigate", (_event, url) => {
    advance({ _tag: "Show", address: url }, views.get(contents));
  });
  contents.on("did-fail-provisional-load", (_event, _code, _description, url, isMainFrame) => {
    if (isMainFrame) advance({ _tag: "ShowError", address: url }, views.get(contents));
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("input-event", (_event, input) => {
    if (PERSON_INPUT.has(input.type)) lastInput.set(contents, performance.now());
  });
  // A page of Lazurio gets a browser's menu for editing and links on a right-click (ContextMenu.ts).
  contents.on("context-menu", (_event, place) => {
    if (views.get(contents)?.shown.kind !== "Lazurio") return;
    popUp(
      contents,
      place,
      messages[localeOf(Electron.app.getLocale())].contextMenu,
      observer.openExternally,
    );
  });
};

// Exported for unit tests verifying guard refusal logs without launching Electron.
export const guardWebContents = guard;

// Guards every web contents the app creates, for as long as the scope lives.
export const guardAllWebContents = (observer: NavigationObserver) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (_event: Electron.Event, contents: Electron.WebContents) =>
        guard(observer)(contents);
      Electron.app.on("web-contents-created", listener);
      return listener;
    }),
    (listener) => Effect.sync(() => Electron.app.off("web-contents-created", listener)),
  );
