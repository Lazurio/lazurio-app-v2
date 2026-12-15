// Where an address opens (decision 0248: the app opens in itself only Lazurio's addresses and
// hands every other address to the system's browser; ADR 0002 for the sign-in). Pure, so every
// case is a unit test.

export const LOCAL_SCHEME = "lazurio-app";
export const LOCAL_HOST = "shell";
export const LOCAL_ORIGIN = `${LOCAL_SCHEME}://${LOCAL_HOST}`;

export type Destination =
  // A window of the app itself, served from the app's own files.
  | { readonly _tag: "Local" }
  // A page of the web Lazurio, shown in a remote view without any access to the app.
  | { readonly _tag: "Lazurio" }
  // Anything else on the web, which the system's browser opens.
  | { readonly _tag: "SystemBrowser" }
  // An address the app never opens anywhere (credentials, file:, javascript:, data:, unknown).
  | {
      readonly _tag: "Blocked";
      readonly reason:
        | "parse-type"
        | "parse-range"
        | "parse-error"
        | "parse-other"
        | "local-host"
        | "scheme"
        | "credentials";
    };

// What a view of the app shows, fixed when the app creates the view.
export type ViewKind = "Local" | "Lazurio";

export type Frame = "main" | "sub";

// A view as the guard sees it: what it is for, and whether a page or a navigation of its main
// frame is inside a sign-in that Lazurio Auth started.
export interface ViewState {
  readonly kind: ViewKind;
  readonly signingIn: boolean;
}

export const newView = (kind: ViewKind): ViewState => ({ kind, signingIn: false });

const LAZURIO_DOMAIN = "lazurio.io";
// An Organization's production applications (`<application>.<organization>.lazurio.app`,
// decision 0239), which a tab shows without a frame (decision 0248, addendum 2026-11-15).
const LAZURIO_APPS_DOMAIN = "lazurio.app";
// Lazurio Auth, which signs a person in to Environments, and the Dashboard. Nothing else on
// lazurio.ai is Lazurio's page for the app.
const LAZURIO_AUTH_HOST = "auth.lazurio.ai";
// The issuer of the app's own public client (docs/adr/0008, point 7), and of nothing else.
export const LAZURIO_AUTH_ISSUER = `https://${LAZURIO_AUTH_HOST}/realms/workspace`;
// Lazurio's Overview, the Dashboard: the window's first page (RemoteUrl.ts).
export const OVERVIEW_HOST = "dashboard.lazurio.ai";
const LAZURIO_HOSTS: ReadonlySet<string> = new Set([LAZURIO_AUTH_HOST, OVERVIEW_HOST]);
// Lazurio Auth signs in with GitHub. When GitHub does not know the person yet, they sign in on
// these pages of github.com: the sign-in form, its POST, two-factor, passkeys, device checks and
// the OAuth authorization.
const GITHUB_HOST = "github.com";
const isGitHubSignInPath = (path: string): boolean =>
  path === "/login" ||
  path.startsWith("/login/") ||
  path === "/session" ||
  path.startsWith("/sessions/");

// A name may end with the root's dot and is still the same name.
const nameOf = (hostname: string): string => hostname.replace(/\.+$/u, "");

// The domain itself or a name below it, never a look-alike such as `evil-lazurio.io`.
const isUnder = (name: string, domain: string): boolean =>
  name === domain || name.endsWith(`.${domain}`);

const isLazurioHost = (hostname: string): boolean => {
  const name = nameOf(hostname);
  return (
    isUnder(name, LAZURIO_DOMAIN) || isUnder(name, LAZURIO_APPS_DOMAIN) || LAZURIO_HOSTS.has(name)
  );
};

const httpsUrl = (address: string): URL | undefined => {
  try {
    const url = new URL(address);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? url
      : undefined;
  } catch {
    return undefined;
  }
};

// A name in an Organization's network (`*.lazurio.io`), which only that network reaches: its
// Environments. The Dashboard and Auth on lazurio.ai, and lazurio.app, are on the public internet.
export const isOrganizationHost = (hostname: string): boolean =>
  isUnder(nameOf(hostname.toLowerCase()), LAZURIO_DOMAIN);

// The origin `https://<host>` of a page of an Environment's Lazurio, for Agent Desktop's list: HTTPS
// on the default port, a `launchpad.` name below lazurio.io; never lazurio.app, Auth or
// the Dashboard. Only Lazurio Auth's hand-over says whether it is the person's Environment (404,
// 403).
export const environmentOriginOf = (address: string): string | undefined => {
  const url = httpsUrl(address);
  if (url === undefined || url.port !== "") return undefined;
  const name = nameOf(url.hostname);
  // An Environment's Lazurio is its `launchpad.` host; a module's app on another host of the same
  // Environment would only get Auth's 404.
  return name.startsWith("launchpad.") &&
    isUnder(name, LAZURIO_DOMAIN) &&
    /^[a-z0-9.-]+$/u.test(name)
    ? `https://${name}`
    : undefined;
};

// Every other service, Composio's connection of an Integration among them, opens in the system's
// browser: the person is signed in there, providers such as Google refuse embedded browsers, and
// the connection lives at the service, not in the app's session.
export const destinationOf = (address: string): Destination => {
  let url: URL;
  try {
    url = new URL(address);
  } catch (error) {
    // Keep only a fixed category. A parser error can contain the entire input.
    if (!Error.isError(error)) return { _tag: "Blocked", reason: "parse-other" };
    if (error instanceof TypeError) return { _tag: "Blocked", reason: "parse-type" };
    if (error instanceof RangeError) return { _tag: "Blocked", reason: "parse-range" };
    return { _tag: "Blocked", reason: "parse-error" };
  }
  if (url.protocol === `${LOCAL_SCHEME}:`) {
    return url.host === LOCAL_HOST ? { _tag: "Local" } : { _tag: "Blocked", reason: "local-host" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return { _tag: "Blocked", reason: "scheme" };
  if (url.username !== "" || url.password !== "") return { _tag: "Blocked", reason: "credentials" };
  if (url.protocol === "https:" && isLazurioHost(url.hostname)) return { _tag: "Lazurio" };
  return { _tag: "SystemBrowser" };
};

const isLazurioAuth = (address: string): boolean => {
  const url = httpsUrl(address);
  return url !== undefined && url.port === "" && nameOf(url.hostname) === LAZURIO_AUTH_HOST;
};

export const isGitHubSignIn = (address: string): boolean => {
  const url = httpsUrl(address);
  return (
    url !== undefined &&
    url.port === "" &&
    nameOf(url.hostname) === GITHUB_HOST &&
    isGitHubSignInPath(url.pathname)
  );
};

// Whether an address is GitHub's sign-in form itself (never /session, /sessions/…, or OAuth
// authorize), over HTTPS on the default port without credentials.
export const isGitHubLoginForm = (address: string): boolean => {
  const url = httpsUrl(address);
  return (
    url !== undefined &&
    url.port === "" &&
    nameOf(url.hostname) === GITHUB_HOST &&
    (url.pathname === "/login" || url.pathname === "/login/")
  );
};

const isOAuthEndpointPath = (path: string): boolean => {
  const lower = path.toLowerCase();
  return (
    lower === "/oauth2/start" ||
    lower === "/oauth2/start/" ||
    lower === "/oauth2/callback" ||
    lower === "/oauth2/callback/"
  );
};

// Whether an address is an Environment's oauth2-proxy callback over HTTPS on the default port.
export const isOAuthCallback = (address: string): boolean => {
  const url = httpsUrl(address);
  if (url === undefined || url.port !== "") return false;
  if (!isOrganizationHost(url.hostname)) return false;
  const lower = url.pathname.toLowerCase();
  return lower === "/oauth2/callback" || lower === "/oauth2/callback/";
};

// Whether an address is an Environment page outside oauth2-proxy endpoints, suitable as the
// target Retry reloads if /oauth2/callback returns HTTP 403.
export const isSignInTarget = (address: string): boolean => {
  const url = httpsUrl(address);
  if (url === undefined || url.port !== "") return false;
  return isOrganizationHost(url.hostname) && !isOAuthEndpointPath(url.pathname);
};

// An empty frame a page creates for itself; it shares the page's origin and loads nothing.
const isEmptyFrame = (address: string): boolean =>
  address === "about:blank" || address === "about:srcdoc";

type LoadDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly destination: Destination };

const allowed = { allowed: true } as const;

// Whether a frame of a view may load the address: only what the view is for, in every frame. A
// subframe may also be an empty frame of its page. The main frame of a Lazurio view may also show
// GitHub's sign-in pages, but only inside a sign-in of Lazurio Auth. Everything else is refused,
// in the main frame and in every subframe alike.
const decideLoad = (view: ViewState, address: string, frame: Frame): LoadDecision => {
  if (frame === "sub" && isEmptyFrame(address)) return allowed;
  const destination = destinationOf(address);
  if (destination._tag === view.kind) return allowed;
  if (frame === "main" && view.kind === "Lazurio" && view.signingIn && isGitHubSignIn(address))
    return allowed;
  return { allowed: false, destination };
};

export const mayLoad = (view: ViewState | undefined, address: string, frame: Frame): boolean =>
  view !== undefined && decideLoad(view, address, frame).allowed;

const GOOGLE_SIGN_IN_HOST = "accounts.google.com";
const APPLE_SIGN_IN_HOST = "appleid.apple.com";

const isGoogleSignInPath = (path: string): boolean => {
  const lower = path.toLowerCase();
  return (
    lower.startsWith("/o/oauth2/") ||
    lower === "/signin" ||
    lower.startsWith("/signin/") ||
    lower === "/v3/signin" ||
    lower.startsWith("/v3/signin/") ||
    lower === "/servicelogin" ||
    lower === "/accountchooser"
  );
};

const isAppleSignInPath = (path: string): boolean => {
  const lower = path.toLowerCase();
  return lower === "/auth" || lower.startsWith("/auth/");
};

const isGitHubHost = (hostname: string): boolean =>
  isUnder(nameOf(hostname.toLowerCase()), GITHUB_HOST);

// Whether an address is a Google or Apple social sign-in handoff inside an in-window sign-in.
// Ordinary pages on those hosts (such as help or privacy links) and other external destinations
// stay normal system-browser opens.
export const isExternalSignInProvider = (address: string): boolean => {
  const url = httpsUrl(address);
  if (url === undefined || url.port !== "") return false;
  const host = nameOf(url.hostname.toLowerCase());
  if (host === GOOGLE_SIGN_IN_HOST) return isGoogleSignInPath(url.pathname);
  if (host === APPLE_SIGN_IN_HOST) return isAppleSignInPath(url.pathname);
  return false;
};

// Whether a server redirect left an allowed GitHub sign-in page for a foreign HTTP(S) host
// outside GitHub and outside Google/Apple social sign-in.
const isExternalSignInRedirect = (
  fromAddress: string | undefined,
  targetAddress: string,
): boolean => {
  if (fromAddress === undefined || !isGitHubSignIn(fromAddress)) return false;
  if (isExternalSignInProvider(targetAddress)) return false;
  if (destinationOf(targetAddress)._tag !== "SystemBrowser") return false;
  const host = URL.parse(targetAddress)?.hostname;
  return host !== undefined && !isGitHubHost(host);
};

// A window a page opens: a tab for a page of Lazurio, or an empty tab its page navigates
// under the tab's own guard (the Launchpad's start of an app); the system's browser for any other
// page, except a Google or Apple social sign-in handoff during an in-window sign-in; nothing else.
// Inside a sign-in no page opens a tab (ADR 0002).
export type WindowOpen = "Tab" | "SystemBrowser" | "SignInProvider" | "Refused";

export const windowOpenDecision = (
  opener: ViewState | undefined,
  address: string,
): {
  readonly action: WindowOpen;
  readonly destination: Destination | undefined;
} => {
  if (opener?.kind === "Lazurio" && opener.signingIn && isExternalSignInProvider(address)) {
    return { action: "SignInProvider", destination: undefined };
  }
  const destination = destinationOf(address);
  if (destination._tag === "SystemBrowser") return { action: "SystemBrowser", destination };
  if (opener?.kind !== "Lazurio" || opener.signingIn) return { action: "Refused", destination };
  return {
    action: destination._tag === "Lazurio" || address === "about:blank" ? "Tab" : "Refused",
    destination,
  };
};

export const windowOpenOf = (opener: ViewState | undefined, address: string): WindowOpen =>
  windowOpenDecision(opener, address).action;

// The view after its main frame was allowed to go to the address. A sign-in starts on Lazurio
// Auth, continues on GitHub's sign-in pages and ends on any other page.
export const afterNavigation = (view: ViewState, address: string, frame: Frame): ViewState => {
  if (frame === "sub" || view.kind !== "Lazurio") return view;
  const signingIn = isLazurioAuth(address) || (view.signingIn && isGitHubSignIn(address));
  return signingIn === view.signingIn ? view : { ...view, signingIn };
};

const notSigningIn = (view: ViewState): ViewState =>
  view.signingIn ? { ...view, signingIn: false } : view;

// The page a view's main frame shows, and its navigation under way from start through redirects.
// A sign-in exists only where Lazurio Auth answered (ADR 0002). Electron reports nothing for a
// navigation that ends without a page, so its state lives only until the next Start; Chromium
// runs one cross-document navigation per frame at a time.
export interface Tracked {
  readonly shown: ViewState;
  readonly underWay: { readonly address: string; readonly view: ViewState } | undefined;
}

export const track = (kind: ViewKind): Tracked => ({ shown: newView(kind), underWay: undefined });

// What Electron reports of a view's navigations, in its own order: a navigation's Start comes
// before a page's request to navigate (Navigate), then every Redirect, then its page.
export type NavigationStep =
  // A frame's cross-document navigation starts, whoever started it (did-start-navigation).
  | { readonly _tag: "Start"; readonly address: string; readonly frame: Frame }
  // A page asks to navigate a frame (will-frame-navigate). The guard may refuse it.
  | { readonly _tag: "Navigate"; readonly address: string; readonly frame: Frame }
  // A server redirects a frame's navigation (will-redirect). The guard may refuse it.
  | { readonly _tag: "Redirect"; readonly address: string; readonly frame: Frame }
  // The main frame shows the page at the address (did-navigate).
  | { readonly _tag: "Show"; readonly address: string }
  // The main frame shows an error page for the address (did-fail-provisional-load).
  | { readonly _tag: "ShowError"; readonly address: string };

// Why the main frame was refused while leaving an in-window sign-in:
// - "provider": Google or Apple social sign-in handoff
// - "external": server redirect from GitHub's sign-in to another foreign HTTP(S) domain
export type SignInRefusal = "provider" | "external";

export type StepOutcome = LoadDecision & {
  readonly tracked: Tracked;
  // The main frame left a sign-in for another page; the view forgets the sign-in's pages.
  readonly signInEnded: boolean;
  // Set when the main frame was refused while leaving an in-window sign-in for another domain.
  readonly signInRefusal: SignInRefusal | undefined;
};

export const step = (tracked: Tracked, event: NavigationStep): StepOutcome => {
  const outcome = (
    decision: LoadDecision,
    next: Tracked,
    signInEnded = false,
    signInRefusal?: SignInRefusal,
  ): StepOutcome => ({
    ...decision,
    tracked: next,
    signInEnded,
    signInRefusal,
  });
  switch (event._tag) {
    case "Start":
      if (event.frame === "sub") return outcome(allowed, tracked);
      return outcome(allowed, {
        ...tracked,
        underWay: {
          address: event.address,
          view: afterNavigation(tracked.shown, event.address, "main"),
        },
      });
    case "Navigate": {
      // A page navigates from the page its view shows, never from a navigation under way.
      const decision = decideLoad(tracked.shown, event.address, event.frame);
      if (decision.allowed) return outcome(decision, tracked);
      // Its Start came just before; a refused navigation never runs.
      const refusedStart = event.frame === "main" && tracked.underWay?.address === event.address;
      return outcome(
        decision,
        refusedStart ? { ...tracked, underWay: undefined } : tracked,
        false,
        event.frame === "main" && tracked.shown.signingIn && isExternalSignInProvider(event.address)
          ? "provider"
          : undefined,
      );
    }
    case "Redirect": {
      if (event.frame === "sub")
        return outcome(decideLoad(tracked.shown, event.address, "sub"), tracked);
      // A redirect continues the navigation under way. Without one, no sign-in carries over.
      const from = tracked.underWay?.view ?? notSigningIn(tracked.shown);
      const decision = decideLoad(from, event.address, "main");
      if (!decision.allowed) {
        const refusal: SignInRefusal | undefined = !from.signingIn
          ? undefined
          : isExternalSignInProvider(event.address)
            ? "provider"
            : isExternalSignInRedirect(tracked.underWay?.address, event.address)
              ? "external"
              : undefined;
        return outcome(decision, { ...tracked, underWay: undefined }, false, refusal);
      }
      return outcome(allowed, {
        ...tracked,
        underWay: { address: event.address, view: afterNavigation(from, event.address, "main") },
      });
    }
    case "Show": {
      // The page is the navigation's only if the navigation under way ended at its address.
      const view =
        tracked.underWay?.address === event.address
          ? tracked.underWay.view
          : afterNavigation(notSigningIn(tracked.shown), event.address, "main");
      return outcome(
        allowed,
        { shown: view, underWay: undefined },
        tracked.shown.signingIn && !view.signingIn,
      );
    }
    case "ShowError":
      return outcome(
        allowed,
        {
          shown: notSigningIn(tracked.shown),
          underWay: tracked.underWay?.address === event.address ? undefined : tracked.underWay,
        },
        tracked.shown.signingIn,
      );
  }
};
