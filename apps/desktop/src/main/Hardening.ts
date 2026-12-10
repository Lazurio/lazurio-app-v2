import * as Effect from "effect/Effect";

import * as Electron from "electron";

import { APP_NAME } from "../shared/appName.ts";
import { localeOf, messages } from "../ui/messages.ts";

import {
  destinationOf,
  step,
  track,
  type Frame,
  type NavigationStep,
  type SignInRefusal,
  type Tracked,
  type ViewKind,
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
export const browserFailed = (url: string) => {
  const text = messages[localeOf(Electron.app.getLocale())].browser;
  void Electron.dialog
    .showMessageBox({
      type: "warning",
      title: APP_NAME,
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

export const electronObserver: NavigationObserver = {
  openExternally: (url) => {
    Electron.shell.openExternal(url).catch(() => browserFailed(url));
  },
  refused: () => {},
};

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

// Who opens a tab for a window a view's page opens (MainWindow). Electron gives the new page's
// web contents in the options, already created and so already guarded; the opener puts it in a
// view of its own and registers it as a page of Lazurio before it loads anything.
export interface TabRequest {
  readonly address: string;
  // A middle click opens the tab behind the one in front.
  readonly background: boolean;
  readonly options: Electron.BrowserWindowConstructorOptions;
}
const tabOpeners = new WeakMap<
  Electron.WebContents,
  (request: TabRequest) => Electron.WebContents
>();

export const onOpenTab = (
  contents: Electron.WebContents,
  opener: (request: TabRequest) => Electron.WebContents,
): void => {
  tabOpeners.set(contents, opener);
};

export const onMainFrameRefused = (
  contents: Electron.WebContents,
  listener: (refusal: MainFrameRefusal) => void,
): void => {
  refusalListeners.set(contents, listener);
};

// An address's host for a log line, never its path, query or fragment.
export const hostOf = (address: string): string => URL.parse(address)?.hostname ?? "";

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
  contents.setWindowOpenHandler(({ url, disposition }) => {
    const open = windowOpenOf(views.get(contents)?.shown, url);
    if (open === "SystemBrowser") observer.openExternally(url);
    if (open === "SignInProvider") {
      observer.refused(url, "main");
      refusalListeners.get(contents)?.({
        address: url,
        step: "WindowOpen",
        signInRefusal: "provider",
      });
      Effect.runFork(
        Effect.logWarning("navigation refused", {
          host: hostOf(url),
          frame: "main",
          step: "WindowOpen",
        }),
      );
      return { action: "deny" };
    }
    const opener = tabOpeners.get(contents);
    if (open !== "Tab" || opener === undefined) return { action: "deny" };
    return {
      action: "allow",
      // The tab lives on when its opener's tab closes, as in a browser.
      outlivesOpener: true,
      createWindow: (options) =>
        opener({ address: url, background: disposition === "background-tab", options }),
    };
  });
  const frameOf = (isMainFrame: boolean): Frame => (isMainFrame ? "main" : "sub");
  // Moves the view's state on by one of Electron's reports and says whether it may proceed.
  const advance = (event: NavigationStep) => {
    const tracked = views.get(contents);
    if (tracked === undefined) return { allowed: false, signInRefusal: undefined };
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
    const outcome = advance(request);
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
    Effect.runFork(
      Effect.logWarning("navigation refused", {
        host: hostOf(request.address),
        frame: request.frame,
        step: request._tag,
      }),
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
    advance({ _tag: "Start", address: event.url, frame: frameOf(event.isMainFrame) });
  });
  contents.on("will-frame-navigate", (event) =>
    check(event, { _tag: "Navigate", address: event.url, frame: frameOf(event.isMainFrame) }),
  );
  contents.on("will-redirect", (event) =>
    check(event, { _tag: "Redirect", address: event.url, frame: frameOf(event.isMainFrame) }),
  );
  contents.on("did-navigate", (_event, url) => {
    advance({ _tag: "Show", address: url });
  });
  contents.on("did-fail-provisional-load", (_event, _code, _description, url, isMainFrame) => {
    if (isMainFrame) advance({ _tag: "ShowError", address: url });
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
