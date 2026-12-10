// Why the window's page did not show, as the address of the app's page in its place says it
// (MainWindow.ts writes it, src/ui/Waiting.tsx reads it). The host is the page's or the refused
// address's, shown to the person; it never goes into Copy status.
export type PageProblem =
  // A tailnet's page its node cannot reach yet: the app loads it again by itself.
  | {
      readonly kind: "waiting";
      readonly code: number;
      readonly host: string;
      // The tailnet that serves the page, whose state the page shows (shared/waitingStep.ts).
      readonly tailnet?: string;
    }
  | { readonly kind: "failed"; readonly code: number; readonly host: string }
  // A main-frame navigation neither committed nor failed within the wait threshold.
  | { readonly kind: "slow"; readonly host: string }
  // A load failed while the Organization's network is not set up (#81): that is the reason.
  | { readonly kind: "network"; readonly code: number; readonly host: string }
  // The tailnet helper's proxy refused the page's tunnel (HTTP 407).
  | { readonly kind: "proxy"; readonly host: string }
  // The app does not open the address, or opened it in the system's browser instead.
  | { readonly kind: "refused"; readonly host: string }
  | { readonly kind: "browser"; readonly host: string }
  // An in-window sign-in tried to leave for Google or Apple social sign-in.
  | { readonly kind: "sign-in-provider"; readonly host: string }
  // GitHub redirected an in-window sign-in to another foreign HTTP(S) host. `canReturn` is true
  // only when a GitHub sign-in page is actually displayed underneath to return to.
  | { readonly kind: "sign-in-external"; readonly host: string; readonly canReturn: boolean }
  // An in-window sign-in reached GitHub's login form; the cover explains why before uncovering it.
  | { readonly kind: "sign-in-required" }
  // An Environment's oauth2-proxy callback returned HTTP 403; Retry reloads the target Environment.
  | { readonly kind: "sign-in-callback-refused" }
  | { readonly kind: "crashed"; readonly host?: string };

// What kind of Lazurio page a host belongs to, for the cover's heading (never a look-alike).
export type PageKind = "environment" | "application" | "overview" | "page";

const SIGN_IN_PROVIDERS: Readonly<Record<string, string>> = {
  "accounts.google.com": "Google",
  "appleid.apple.com": "Apple",
};

const normalizeHost = (host: string): string => host.toLowerCase().replace(/\.+$/u, "");

const isSubdomainOf = (name: string, domain: string): boolean => {
  const suffix = `.${domain}`;
  if (!name.endsWith(suffix)) return false;
  const prefix = name.slice(0, -suffix.length);
  return prefix.length > 0 && !prefix.startsWith(".") && !prefix.endsWith(".");
};

export const pageKindOf = (host: string | undefined): PageKind => {
  if (host === undefined || host === "") return "page";
  const name = normalizeHost(host);
  if (name === "dashboard.lazurio.ai") return "overview";
  if (isSubdomainOf(name, "lazurio.app")) return "application";
  if (isSubdomainOf(name, "lazurio.io")) return "environment";
  return "page";
};

// Human-readable service name for a refused external sign-in provider host.
export const signInProviderName = (host: string): string => {
  const normalized = normalizeHost(host);
  return SIGN_IN_PROVIDERS[normalized] ?? normalized;
};

export const problemQuery = (problem: PageProblem): string => {
  const query = new URLSearchParams({ problem: problem.kind });
  if (problem.kind === "crashed") {
    if (problem.host !== undefined && problem.host !== "") query.set("host", problem.host);
  } else if (problem.kind !== "sign-in-required" && problem.kind !== "sign-in-callback-refused") {
    query.set("host", problem.host);
  }
  if (problem.kind === "failed" || problem.kind === "waiting" || problem.kind === "network") {
    query.set("code", String(problem.code));
  }
  if (problem.kind === "waiting" && problem.tailnet !== undefined) {
    query.set("tailnet", problem.tailnet);
  }
  if (problem.kind === "sign-in-external" && problem.canReturn) {
    query.set("back", "1");
  }
  return `?${query.toString()}`;
};

// The address's query of the app's page while a first load waits for its tailnet, before any failure.
export const waitingQuery = (tailnet: string | undefined): string =>
  tailnet === undefined ? "" : `?${new URLSearchParams({ tailnet }).toString()}`;

// The tailnet that serves the waiting page's address, from that page's query.
export const servingTailnetOf = (search: string): string | undefined =>
  new URLSearchParams(search).get("tailnet") ?? undefined;

// Where the Waiting cover's "First page" button returns: the app's Overview or an Environment panel.
export type FirstPageTarget = "overview" | "environment";

export const withFirstTarget = (query: string, target: FirstPageTarget): string => {
  if (target === "overview") return query;
  const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
  params.set("first", target);
  return `?${params.toString()}`;
};

export const firstTargetOf = (search: string): FirstPageTarget =>
  new URLSearchParams(search).get("first") === "environment" ? "environment" : "overview";

export const problemOf = (search: string): PageProblem | undefined => {
  const query = new URLSearchParams(search);
  const host = query.get("host") ?? "";
  const kind = query.get("problem");
  switch (kind) {
    case "waiting": {
      const code = Number(query.get("code"));
      const tailnet = query.get("tailnet");
      if (!Number.isInteger(code)) return undefined;
      return tailnet === null ? { kind, code, host } : { kind, code, host, tailnet };
    }
    case "failed":
    case "network": {
      const code = Number(query.get("code"));
      return Number.isInteger(code) ? { kind, code, host } : undefined;
    }
    case "slow":
    case "proxy":
    case "refused":
    case "browser":
    case "sign-in-provider":
      return { kind, host };
    case "sign-in-external":
      return { kind, host, canReturn: query.get("back") === "1" };
    case "sign-in-required":
    case "sign-in-callback-refused":
      return { kind };
    case "crashed":
      return host === "" ? { kind } : { kind, host };
    default:
      return undefined;
  }
};

export type FailureReason =
  | "certificate"
  | "connection"
  | "redirects"
  | "not-found"
  | "timeout"
  | "other";

// Chromium's network errors that break the connection to the page or its tunnel: CONNECTION_CLOSED,
// RESET, REFUSED, ABORTED, FAILED, NETWORK_CHANGED, ADDRESS_UNREACHABLE, TUNNEL_CONNECTION_FAILED,
// PROXY_CONNECTION_FAILED, EMPTY_RESPONSE.
const CONNECTION: ReadonlySet<number> = new Set([
  -100, -101, -102, -103, -104, -21, -109, -111, -130, -324,
]);

// The reason in words for a failed load, by Chromium's network error.
export const reasonOf = (code: number): FailureReason => {
  if (code <= -200 && code > -300) return "certificate";
  if (code === -310) return "redirects";
  if (code === -105 || code === -137) return "not-found";
  if (code === -7 || code === -118) return "timeout";
  return CONNECTION.has(code) ? "connection" : "other";
};
