import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Electron from "electron";

import { messages } from "../ui/messages.ts";
import type { NativeChatCatalog } from "./NativeChatCatalog.ts";
import type { ActiveChatGrant, NativeChatSessionShape } from "./NativeChatSession.ts";
import {
  isGatewayClockSkewErrorCode,
  isGatewayProofInvalidErrorCode,
  WS_PATH,
  WS_VOICE_PATH,
  type NativeChatTransportShape,
  type NativeChatWebSocket,
  type WebSocketTicketUse,
} from "./NativeChatTransport.ts";
import { authorizeChatSender, NativeChatIpcRefused, type ChatIpcEvent } from "./NativeChatView.ts";
import { LOCAL_ORIGIN } from "./Navigation.ts";

// Token-free main-process HTTP proxy (`lazurio-app://<envId>.env/`), MessagePort WebSocket relay
// (`/ws` and `/ws/voice`), and 5 sender-authorized IPC channels for `persist:lazurio-chat`.
// Credentials, DPoP keys, and WS tickets never cross into the renderer (Lazurio/t3code#357).

export const CHAT_ENVIRONMENTS_CHANNEL = "lazurio:chat-environments";
export const CHAT_SOCKET_OPEN_CHANNEL = "lazurio:chat-socket-open";
export const CHAT_OPEN_EXTERNAL_CHANNEL = "lazurio:chat-open-external";
// Chat tells which listed Environment its open thread is in (null: none); the app asks Chat to
// open a listed Environment (Lazurio/t3code#361, optional hooks of bridge v2).
export const CHAT_ACTIVE_ENVIRONMENT_CHANNEL = "lazurio:chat-active-environment";
export const CHAT_OPEN_ENVIRONMENT_CHANNEL = "lazurio:chat-open-environment";

export const FORBIDDEN_PROXY_PATH_PREFIXES = [
  "/api/auth",
  "/oauth",
  "/.lazurio",
  "/api/peer-link",
  "/api/t3-connect",
  "/api/connect",
  "/.well-known/oauth-",
] as const;

const VOICE_TRANSCRIBE_MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_UPLOAD_MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const DEFAULT_JSON_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const SMALL_JSON_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_SMALL_RESPONSE_BYTES = 2 * 1024 * 1024;
const LARGE_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const ASSET_MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

const SHORT_TIMEOUT_MS = 15_000;
const MEDIUM_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const CLOUD_TRANSCRIBE_TIMEOUT_MS = 130_000;
const LONG_VOICE_TIMEOUT_MS = 30 * 60 * 1000;

const RPC_MAX_CLIENT_FRAME_BYTES = 1024 * 1024;
export const VOICE_WS_MAX_TEXT_FRAME_BYTES = 300_000;
export const VOICE_WS_MAX_BINARY_FRAME_BYTES = 64_000;
const VOICE_WS_MAX_DURATION_MS = 10 * 60 * 1000;

const HOSTED_ENV_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._:-]+$/u;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c|00)/iu;

const BLOCKED_RESPONSE_MIMES: ReadonlySet<string> = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/wasm",
]);

const ALLOWED_RPC_QUERY_KEYS: ReadonlySet<string> = new Set([
  "orchestrationProtocol",
  "clientSurface",
  "clientAppVersion",
  "clientDeviceType",
  "clientOs",
  "connectionMethod",
  "socketFrameParts",
  "clientOwner",
  "clientDevice",
]);

const ALLOWED_OUTBOUND_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "accept",
  "x-t3-orchestration-protocol",
]);

const VOICE_SHORT_GET_PATHS: ReadonlySet<string> = new Set([
  "/api/voice/status",
  "/api/voice/models",
  "/api/voice/cloud/keys",
  "/api/voice/cloud/openrouter/models",
]);

const VOICE_MEDIUM_POST_PATHS: ReadonlySet<string> = new Set([
  "/api/voice/models/prepare",
  "/api/voice/models/unload",
  "/api/voice/models/select",
  "/api/voice/models/cancel",
  "/api/voice/models/remove",
  "/api/voice/acceleration",
  "/api/voice/model-unload-timeout",
]);

const VOICE_LONG_POST_PATHS: ReadonlySet<string> = new Set([
  "/api/voice/models/download",
  "/api/voice/models/link",
  "/api/voice/post-process",
]);

export interface HostedEnvironmentSummary {
  readonly environmentId: string;
  readonly label: string;
  readonly organization?: string;
}

interface ProxyHttpRoutePolicy {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly normalizedPath: string;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
}

export type ProxyHttpRouteDecision =
  | { readonly allowed: true; readonly policy: ProxyHttpRoutePolicy }
  | {
      readonly allowed: false;
      readonly reason: "invalid-path" | "forbidden-path" | "method-not-allowed" | "not-allowlisted";
    };

interface AllowedSocketRoute {
  readonly path: typeof WS_PATH | typeof WS_VOICE_PATH;
  readonly use: WebSocketTicketUse;
  readonly extraQuery: ReadonlyArray<readonly [string, string]>;
  readonly maxClientTextBytes: number;
  readonly maxClientBinaryBytes: number;
  readonly maxDurationMs: number | undefined;
}

export type SocketRouteDecision =
  | { readonly allowed: true; readonly route: AllowedSocketRoute }
  | {
      readonly allowed: false;
      readonly reason: "invalid-path" | "forbidden-path" | "not-allowlisted";
    };

// Normalizes a URL pathname and rejects dot-segments, backslashes, double slashes, NULs, and
// percent-encoded traversal tricks so deny-before-allow checks cannot be bypassed.
export const normalizeProxyPathname = (rawPathname: string): Option.Option<string> => {
  if (
    !rawPathname.startsWith("/") ||
    rawPathname.includes("\\") ||
    rawPathname.includes("\0") ||
    rawPathname.includes("//") ||
    ENCODED_TRAVERSAL_PATTERN.test(rawPathname)
  ) {
    return Option.none();
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return Option.none();
  }
  if (
    !decoded.startsWith("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    decoded.includes("//") ||
    ENCODED_TRAVERSAL_PATTERN.test(decoded)
  ) {
    return Option.none();
  }
  const segments = decoded.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      return Option.none();
    }
  }
  return Option.some(decoded);
};

// Explicit deny-before-allow check for auth, pairing, relay, and peer-link endpoints.
export const isForbiddenProxyPath = (pathname: string): boolean => {
  const normalized = normalizeProxyPathname(pathname);
  if (Option.isNone(normalized)) {
    return true;
  }
  const lower = normalized.value.toLowerCase();
  for (const prefix of FORBIDDEN_PROXY_PATH_PREFIXES) {
    if (prefix.endsWith("-")) {
      if (lower.startsWith(prefix)) return true;
      continue;
    }
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
};

const isAllowedThreadReadPath = (pathname: string): boolean => {
  const prefix = "/api/orchestration/threads/";
  if (!pathname.startsWith(prefix)) return false;
  const rest = pathname.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length === 1) {
    return SAFE_SEGMENT_PATTERN.test(parts[0] ?? "");
  }
  if (parts.length === 2) {
    const [threadId = "", suffix = ""] = parts;
    return (
      SAFE_SEGMENT_PATTERN.test(threadId) &&
      (suffix === "transcript" || suffix === "bounded" || suffix === "history")
    );
  }
  return false;
};

const isAllowedVoiceCloudRoute = (pathname: string, suffix: "key" | "transcribe"): boolean => {
  const prefix = "/api/voice/cloud/";
  if (!pathname.startsWith(prefix)) return false;
  const parts = pathname.slice(prefix.length).split("/");
  return parts.length === 2 && SAFE_SEGMENT_PATTERN.test(parts[0] ?? "") && parts[1] === suffix;
};

export const classifyProxyHttpRoute = (
  rawMethod: string,
  rawPathname: string,
): ProxyHttpRouteDecision => {
  const normalized = normalizeProxyPathname(rawPathname);
  if (Option.isNone(normalized)) {
    return { allowed: false, reason: "invalid-path" };
  }
  const pathname = normalized.value;
  if (isForbiddenProxyPath(pathname)) {
    return { allowed: false, reason: "forbidden-path" };
  }
  const method = rawMethod.toUpperCase();
  if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") {
    return { allowed: false, reason: "method-not-allowed" };
  }

  if (method === "GET") {
    if (pathname === "/.well-known/t3/environment") {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: 0,
          maxResponseBytes: SMALL_JSON_MAX_REQUEST_BYTES,
          timeoutMs: SHORT_TIMEOUT_MS,
        },
      };
    }
    if (pathname === "/api/orchestration/shell" || isAllowedThreadReadPath(pathname)) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: 0,
          maxResponseBytes: LARGE_JSON_RESPONSE_BYTES,
          timeoutMs: MEDIUM_TIMEOUT_MS,
        },
      };
    }
    if (pathname === "/api/projects") {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: 0,
          maxResponseBytes: 4 * 1024 * 1024,
          timeoutMs: SHORT_TIMEOUT_MS,
        },
      };
    }
    if (pathname.startsWith("/api/assets/") && pathname.length > "/api/assets/".length) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: 0,
          maxResponseBytes: ASSET_MAX_RESPONSE_BYTES,
          timeoutMs: MEDIUM_TIMEOUT_MS,
        },
      };
    }
    if (VOICE_SHORT_GET_PATHS.has(pathname)) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: 0,
          maxResponseBytes: DEFAULT_SMALL_RESPONSE_BYTES,
          timeoutMs: SHORT_TIMEOUT_MS,
        },
      };
    }
    return { allowed: false, reason: "not-allowlisted" };
  }

  if (method === "PUT") {
    if (
      pathname.startsWith("/api/attachments/upload/") &&
      pathname.length > "/api/attachments/upload/".length
    ) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: ATTACHMENT_UPLOAD_MAX_REQUEST_BYTES,
          maxResponseBytes: SMALL_JSON_MAX_REQUEST_BYTES,
          timeoutMs: UPLOAD_TIMEOUT_MS,
        },
      };
    }
    return { allowed: false, reason: "not-allowlisted" };
  }

  if (method === "POST") {
    if (pathname === "/api/projects/mutate") {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: DEFAULT_JSON_MAX_REQUEST_BYTES,
          maxResponseBytes: 4 * 1024 * 1024,
          timeoutMs: SHORT_TIMEOUT_MS,
        },
      };
    }
    if (pathname === "/api/pull-requests/diff") {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: SMALL_JSON_MAX_REQUEST_BYTES,
          maxResponseBytes: LARGE_JSON_RESPONSE_BYTES,
          timeoutMs: MEDIUM_TIMEOUT_MS,
        },
      };
    }
    if (pathname === "/api/voice/transcribe") {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: VOICE_TRANSCRIBE_MAX_REQUEST_BYTES,
          maxResponseBytes: DEFAULT_SMALL_RESPONSE_BYTES,
          timeoutMs: LONG_VOICE_TIMEOUT_MS,
        },
      };
    }
    if (isAllowedVoiceCloudRoute(pathname, "transcribe")) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: VOICE_TRANSCRIBE_MAX_REQUEST_BYTES,
          maxResponseBytes: DEFAULT_SMALL_RESPONSE_BYTES,
          timeoutMs: CLOUD_TRANSCRIBE_TIMEOUT_MS,
        },
      };
    }
    if (isAllowedVoiceCloudRoute(pathname, "key")) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: SMALL_JSON_MAX_REQUEST_BYTES,
          maxResponseBytes: SMALL_JSON_MAX_REQUEST_BYTES,
          timeoutMs: SHORT_TIMEOUT_MS,
        },
      };
    }
    if (VOICE_MEDIUM_POST_PATHS.has(pathname)) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: SMALL_JSON_MAX_REQUEST_BYTES,
          maxResponseBytes: DEFAULT_SMALL_RESPONSE_BYTES,
          timeoutMs: MEDIUM_TIMEOUT_MS,
        },
      };
    }
    if (VOICE_LONG_POST_PATHS.has(pathname)) {
      return {
        allowed: true,
        policy: {
          method,
          normalizedPath: pathname,
          maxRequestBytes: DEFAULT_JSON_MAX_REQUEST_BYTES,
          maxResponseBytes: DEFAULT_SMALL_RESPONSE_BYTES,
          timeoutMs: LONG_VOICE_TIMEOUT_MS,
        },
      };
    }
    return { allowed: false, reason: "not-allowlisted" };
  }

  return { allowed: false, reason: "not-allowlisted" };
};

export const isBlockedProxyResponseMime = (contentType: string): boolean => {
  const mime = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return BLOCKED_RESPONSE_MIMES.has(mime);
};

export const classifySocketPath = (rawPathAndQuery: string): SocketRouteDecision => {
  if (
    !rawPathAndQuery.startsWith("/") ||
    rawPathAndQuery.includes("\r") ||
    rawPathAndQuery.includes("\n") ||
    rawPathAndQuery.includes("\0")
  ) {
    return { allowed: false, reason: "invalid-path" };
  }
  const parsed = URL.parse(`lazurio-app://env.env${rawPathAndQuery}`);
  if (parsed === null) {
    return { allowed: false, reason: "invalid-path" };
  }
  const normalized = normalizeProxyPathname(parsed.pathname);
  if (Option.isNone(normalized)) {
    return { allowed: false, reason: "invalid-path" };
  }
  const pathname = normalized.value;
  if (isForbiddenProxyPath(pathname)) {
    return { allowed: false, reason: "forbidden-path" };
  }
  if (pathname === WS_PATH) {
    const extraQuery: Array<readonly [string, string]> = [];
    for (const [key, value] of parsed.searchParams.entries()) {
      if (ALLOWED_RPC_QUERY_KEYS.has(key)) {
        extraQuery.push([key, value]);
      }
    }
    return {
      allowed: true,
      route: {
        path: WS_PATH,
        use: "rpc",
        extraQuery,
        maxClientTextBytes: RPC_MAX_CLIENT_FRAME_BYTES,
        maxClientBinaryBytes: RPC_MAX_CLIENT_FRAME_BYTES,
        maxDurationMs: undefined,
      },
    };
  }
  if (pathname === WS_VOICE_PATH) {
    return {
      allowed: true,
      route: {
        path: WS_VOICE_PATH,
        use: "media",
        extraQuery: [],
        maxClientTextBytes: VOICE_WS_MAX_TEXT_FRAME_BYTES,
        maxClientBinaryBytes: VOICE_WS_MAX_BINARY_FRAME_BYTES,
        maxDurationMs: VOICE_WS_MAX_DURATION_MS,
      },
    };
  }
  return { allowed: false, reason: "not-allowlisted" };
};

export const isAllowedExternalChatUrl = (rawUrl: string): boolean => {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > 4096 ||
    rawUrl.includes("\r") ||
    rawUrl.includes("\n") ||
    rawUrl.includes("\0")
  ) {
    return false;
  }
  const parsed = URL.parse(rawUrl);
  if (parsed === null) return false;
  return (
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.hostname.length > 0
  );
};

export const parseHostedProxyEnvironmentId = (rawUrl: string): Option.Option<string> => {
  const parsed = URL.parse(rawUrl);
  if (
    parsed === null ||
    parsed.protocol !== "lazurio-app:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    return Option.none();
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".env")) return Option.none();
  const environmentId = host.slice(0, -".env".length);
  return HOSTED_ENV_LABEL_PATTERN.test(environmentId) ? Option.some(environmentId) : Option.none();
};

const corsHeaders = (): Record<string, string> => ({
  "Access-Control-Allow-Origin": LOCAL_ORIGIN,
  Vary: "Origin",
  "Content-Security-Policy": "sandbox",
  "X-Content-Type-Options": "nosniff",
});

const proxyErrorResponse = (
  status: number,
  code: string,
  extra?: { readonly message?: string; readonly retryLabel?: string },
): Response =>
  new Response(
    JSON.stringify({
      error: code,
      ...(extra?.message === undefined ? {} : { message: extra.message }),
      ...(extra?.retryLabel === undefined ? {} : { retryLabel: extra.retryLabel }),
    }),
    {
      status,
      headers: {
        ...corsHeaders(),
        "Content-Type": "application/json",
      },
    },
  );

export interface ChatRelayMessagePort {
  readonly postMessage: (message: unknown) => void;
  readonly onMessage: (listener: (data: unknown) => void) => void;
  readonly onClose: (listener: () => void) => void;
  readonly start: () => void;
  readonly close: () => void;
}

export interface ChatRelayIpcEvent extends ChatIpcEvent {
  readonly ports?: ReadonlyArray<ChatRelayMessagePort>;
}

export interface ChatRelayIpcHost {
  readonly handle: (
    channel: string,
    listener: (event: ChatIpcEvent, argument: unknown) => Promise<unknown>,
  ) => void;
  readonly removeHandler: (channel: string) => void;
  readonly onMessagePort: (
    channel: string,
    listener: (event: ChatRelayIpcEvent, argument: unknown) => void,
  ) => () => void;
  // A plain `ipcRenderer.send`: Electron gives its event no `ports`, unlike `postMessage`.
  readonly onMessage: (
    channel: string,
    listener: (event: ChatIpcEvent, argument: unknown) => void,
  ) => () => void;
}

export interface ChatRelayWebContents {
  readonly id: number;
  readonly isDestroyed: () => boolean;
  readonly send: (channel: string, payload: unknown) => void;
}

const wrapElectronPort = (port: Electron.MessagePortMain): ChatRelayMessagePort => ({
  postMessage: (message) => port.postMessage(message),
  onMessage: (listener) => {
    port.on("message", (event) => listener(event.data));
  },
  onClose: (listener) => {
    port.on("close", listener);
  },
  start: () => port.start(),
  close: () => port.close(),
});

const electronRelayIpcHost = (): ChatRelayIpcHost => ({
  handle: (channel, listener) => {
    Electron.ipcMain.handle(channel, (event, argument: unknown) =>
      listener(event as unknown as ChatIpcEvent, argument),
    );
  },
  removeHandler: (channel) => {
    Electron.ipcMain.removeHandler(channel);
  },
  onMessagePort: (channel, listener) => {
    const handler = (event: Electron.IpcMainEvent, argument: unknown) => {
      const wrapped: ChatRelayIpcEvent = {
        sender: event.sender as unknown as ChatIpcEvent["sender"],
        senderFrame: event.senderFrame as unknown as ChatIpcEvent["senderFrame"],
        ports: event.ports.map(wrapElectronPort),
      };
      listener(wrapped, argument);
    };
    Electron.ipcMain.on(channel, handler);
    return () => {
      Electron.ipcMain.off(channel, handler);
    };
  },
  onMessage: (channel, listener) => {
    const handler = (event: Electron.IpcMainEvent, argument: unknown) => {
      listener(event as unknown as ChatIpcEvent, argument);
    };
    Electron.ipcMain.on(channel, handler);
    return () => {
      Electron.ipcMain.off(channel, handler);
    };
  },
});

const decodeActiveEnvironmentInput = Schema.decodeUnknownOption(
  Schema.Struct({
    environmentId: Schema.NullOr(Schema.String),
  }),
);

const decodeOpenExternalInput = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.String,
  }),
);

const decodeSocketOpenInput = Schema.decodeUnknownOption(
  Schema.Struct({
    environmentId: Schema.String,
    pathAndQuery: Schema.String,
  }),
);

interface ActiveRelayedPort {
  readonly environmentId: string;
  readonly isOpening: () => boolean;
  readonly close: (code: number, reason: string) => void;
}

export interface NativeChatRelayOptions {
  readonly catalog: Pick<NativeChatCatalog, "listAvailable" | "resolveTarget">;
  readonly session: Pick<
    NativeChatSessionShape,
    "connect" | "getActiveGrant" | "reportUpstreamRefusal" | "onCredentialsInvalidated"
  >;
  readonly transport: Pick<
    NativeChatTransportShape,
    "requestAuthenticatedHttp" | "issueWebSocketTicketFor" | "connectWebSocketPath"
  >;
  readonly openExternal: (url: string) => Promise<boolean>;
  readonly clockSkewMessage?: string;
  readonly retryLabel?: string;
  readonly ipc?: ChatRelayIpcHost;
  // How long a choice waits for Chat to report the Environment chosen (Chat itself gives up on a
  // new thread after 15 s), and how long the top bar then says that Chat did not open it.
  readonly openTimeoutMs?: number;
  readonly failedShownMs?: number;
  // Timers, replaceable so tests can run them.
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

// The switcher's last choice while Chat has not opened it: "opening" until Chat reports that
// Environment, "failed" for a while once it did not within the timeout.
export interface ChatOpenState {
  readonly phase: "opening" | "failed";
  readonly environmentId: string;
}

const DEFAULT_OPEN_TIMEOUT_MS = 20_000;
const DEFAULT_FAILED_SHOWN_MS = 8_000;

export interface NativeChatRelay {
  readonly registerChatView: (webContents: ChatRelayWebContents) => void;
  readonly unregisterChatView: (webContentsId: number) => void;
  readonly notifyEnvironmentsChanged: () => void;
  readonly handleEnvironmentHttpRequest: (request: Request) => Promise<Response>;
  readonly activeSocketCount: (environmentId?: string) => number;
  // The listed Environment of the thread open in Chat, as Chat last told it; null for none.
  readonly activeEnvironment: () => string | null;
  readonly onActiveEnvironmentChange: (listener: () => void) => () => void;
  // Asks Chat to open a listed Environment (a new thread there). The request waits for a Chat view
  // that has its list (its first report), and ends when Chat reports that Environment.
  readonly openEnvironment: (environmentId: string) => void;
  // The switcher's choice Chat has not opened yet, or did not open; null for none.
  readonly openState: () => ChatOpenState | null;
  readonly onOpenStateChange: (listener: () => void) => () => void;
}

const isRefusalStatus = (status: number): status is 401 | 403 | 409 =>
  status === 401 || status === 403 || status === 409;

// Serves the token-free HTTP proxy, MessagePort WS relay, and 5 narrow IPC channels for the
// isolated `persist:lazurio-chat` window; tears down all ports immediately on scope close or 0252.
export const serveNativeChatRelay = Effect.fn("NativeChatRelay.serve")(function* (
  options: NativeChatRelayOptions,
) {
  const ipc = options.ipc ?? electronRelayIpcHost();
  const clockSkewMessage = options.clockSkewMessage ?? messages.en.nativeChat.clockSkew;
  const retryLabel = options.retryLabel ?? messages.en.nativeChat.retry;
  const registeredIds = new Set<number>();
  const viewsById = new Map<number, ChatRelayWebContents>();
  // Registered views that reported at least once: Chat reports first when its list arrives, and
  // ignores an open request before that.
  const readyIds = new Set<number>();
  const activePorts = new Set<ActiveRelayedPort>();
  let closed = false;

  const services = yield* Effect.context<never>();
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseWith(services)(effect);

  const listHostedEnvironments = (): ReadonlyArray<HostedEnvironmentSummary> =>
    options.catalog.listAvailable().map((entry): HostedEnvironmentSummary =>
      entry.organization === undefined
        ? { environmentId: entry.environmentId, label: entry.name }
        : {
            environmentId: entry.environmentId,
            label: entry.name,
            organization: entry.organization,
          },
    );

  const closePortsForEnvironment = (
    environmentId: string,
    code: number,
    reason: string,
    skipOpening = false,
  ) => {
    for (const active of Array.from(activePorts)) {
      if (active.environmentId !== environmentId) continue;
      if (skipOpening && active.isOpening()) continue;
      active.close(code, reason);
    }
  };

  const closeAllPorts = (code: number, reason: string) => {
    for (const active of Array.from(activePorts)) {
      active.close(code, reason);
    }
  };

  // Chat's open thread's Environment: only one the catalog lists, from a registered Chat view.
  let activeEnvironment: string | null = null;
  // The Chat view that reported it; its report ends with that view (sign-out, account switch).
  let activeReporter: number | null = null;
  const activeListeners = new Set<() => void>();
  const isListed = (environmentId: string) =>
    listHostedEnvironments().some((entry) => entry.environmentId === environmentId);
  const setActiveEnvironment = (next: string | null, reporter: number | null = null) => {
    const listed = next !== null && isListed(next) ? next : null;
    activeReporter = listed === null ? null : reporter;
    if (listed === activeEnvironment) return;
    activeEnvironment = listed;
    for (const listener of Array.from(activeListeners)) listener();
  };

  // The switcher's pending or failed choice (one at a time; a new choice replaces it).
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const failedShownMs = options.failedShownMs ?? DEFAULT_FAILED_SHOWN_MS;
  const setTimer =
    options.setTimer ??
    ((callback, ms) =>
      Effect.runForkWith(services)(
        Effect.sleep(Duration.millis(ms)).pipe(Effect.andThen(Effect.sync(callback))),
      ));
  const clearTimer =
    options.clearTimer ??
    ((timer) => {
      void run(Fiber.interrupt(timer as Fiber.Fiber<unknown, unknown>));
    });
  let openState: ChatOpenState | null = null;
  let openTimer: { readonly handle: unknown } | null = null;
  const openListeners = new Set<() => void>();
  const stopOpenTimer = () => {
    if (openTimer === null) return;
    clearTimer(openTimer.handle);
    openTimer = null;
  };
  const setOpenState = (next: ChatOpenState | null) => {
    stopOpenTimer();
    const changed =
      next?.phase !== openState?.phase || next?.environmentId !== openState?.environmentId;
    openState = next;
    if (next !== null && !closed) {
      // "opening" fails after the timeout; "failed" clears itself after a while.
      const timer = {
        handle: setTimer(
          () => {
            if (openTimer !== timer) return;
            openTimer = null;
            setOpenState(
              next.phase === "opening"
                ? { phase: "failed", environmentId: next.environmentId }
                : null,
            );
          },
          next.phase === "opening" ? openTimeoutMs : failedShownMs,
        ),
      };
      openTimer = timer;
    }
    if (changed) for (const listener of Array.from(openListeners)) listener();
  };
  const sendOpenRequest = (environmentId: string, toIds: Iterable<number>) => {
    for (const id of Array.from(toIds)) {
      const view = viewsById.get(id);
      if (view === undefined) continue;
      if (view.isDestroyed()) {
        viewsById.delete(id);
        registeredIds.delete(id);
        readyIds.delete(id);
        continue;
      }
      view.send(CHAT_OPEN_ENVIRONMENT_CHANNEL, environmentId);
    }
  };
  // A report from a registered Chat view: it is ready for open requests from now on, a pending
  // request reaches it if this is its first report, and Chat reporting the chosen id ends it.
  const chatReported = (viewId: number, environmentId: string | null) => {
    const first = !readyIds.has(viewId);
    readyIds.add(viewId);
    setActiveEnvironment(environmentId, viewId);
    if (openState === null) return;
    // Chat reports the Environment chosen: after a request, its new thread; on a first report,
    // the thread it already works in there, which it keeps (as openEnvironment does).
    if (activeEnvironment !== null && activeEnvironment === openState.environmentId) {
      setOpenState(null);
      return;
    }
    if (first && openState.phase === "opening") {
      sendOpenRequest(openState.environmentId, [viewId]);
    }
  };
  const unsubscribeInvalidations = options.session.onCredentialsInvalidated((event) => {
    if (event.reason === "signed-out") {
      closeAllPorts(4401, "signed out");
      // The account's Chat thread is no longer the person's work, nor is its pending choice.
      setActiveEnvironment(null);
      setOpenState(null);
      return;
    }
    const code = event.reason === "refused" ? 4401 : 1001;
    // Preserve opening ports during a refusal so attachSocketPort can deliver clock-skew guidance
    // or perform one controlled re-pair on gateway_proof_invalid; established ports close at once,
    // and disconnect/sign-out/generation-swapped always close opening ports too.
    closePortsForEnvironment(event.environmentId, code, event.reason, event.reason === "refused");
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      unsubscribeInvalidations();
      closeAllPorts(1001, "relay stopped");
      stopOpenTimer();
      openState = null;
      openListeners.clear();
      registeredIds.clear();
      readyIds.clear();
      viewsById.clear();
    }),
  );

  type ResolvedGrant =
    | { readonly _tag: "Grant"; readonly grant: ActiveChatGrant }
    | { readonly _tag: "ClockSkew" }
    | { readonly _tag: "UnsupportedGateway" }
    | { readonly _tag: "Unavailable" };

  const resolveActiveGrant = Effect.fn("NativeChatRelay.resolveActiveGrant")(function* (
    environmentId: string,
  ): Effect.fn.Return<ResolvedGrant> {
    const existing = yield* options.session.getActiveGrant(environmentId);
    if (Option.isSome(existing)) return { _tag: "Grant", grant: existing.value };
    const target = options.catalog.resolveTarget(environmentId);
    if (Option.isNone(target)) return { _tag: "Unavailable" };
    const connected = yield* options.session.connect(target.value).pipe(Effect.result);
    if (connected._tag === "Failure") {
      if (connected.failure.reason === "refused" && connected.failure.detail === "clock-skew") {
        return { _tag: "ClockSkew" };
      }
      if (
        connected.failure.reason === "refused" &&
        connected.failure.detail === "unsupported-gateway"
      ) {
        return { _tag: "UnsupportedGateway" };
      }
      return { _tag: "Unavailable" };
    }
    const next = yield* options.session.getActiveGrant(environmentId);
    return Option.isSome(next) ? { _tag: "Grant", grant: next.value } : { _tag: "Unavailable" };
  });

  const handleEnvironmentHttpRequest = async (request: Request): Promise<Response> => {
    const parsedUrl = URL.parse(request.url);
    const environmentId = parseHostedProxyEnvironmentId(request.url);
    if (parsedUrl === null || Option.isNone(environmentId)) {
      return proxyErrorResponse(404, "unknown-environment");
    }

    if (request.method.toUpperCase() === "OPTIONS") {
      if (isForbiddenProxyPath(parsedUrl.pathname)) {
        return proxyErrorResponse(403, "forbidden-path");
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(),
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers":
            "authorization, content-type, accept, x-t3-orchestration-protocol",
        },
      });
    }

    const decision = classifyProxyHttpRoute(request.method, parsedUrl.pathname);
    if (!decision.allowed) {
      return proxyErrorResponse(
        decision.reason === "method-not-allowed" ? 405 : 403,
        decision.reason,
      );
    }

    const { policy } = decision;
    const envId = environmentId.value;
    if (Option.isNone(options.catalog.resolveTarget(envId))) {
      return proxyErrorResponse(404, "unknown-environment");
    }

    let requestBody: Uint8Array | undefined;
    if (policy.method !== "GET") {
      const contentLengthHeader = request.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > policy.maxRequestBytes) {
          return proxyErrorResponse(413, "payload-too-large");
        }
      }
      const raw = new Uint8Array(await request.arrayBuffer());
      if (raw.byteLength > policy.maxRequestBytes) {
        return proxyErrorResponse(413, "payload-too-large");
      }
      if (raw.byteLength > 0) {
        requestBody = raw;
      }
    }

    const forwardedHeaders: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (ALLOWED_OUTBOUND_REQUEST_HEADERS.has(lower)) {
        forwardedHeaders[lower] = value;
      }
    });

    const outcome = await run(
      Effect.gen(function* () {
        const executeWithGrant = (grant: ActiveChatGrant) =>
          options.transport
            .requestAuthenticatedHttp(grant.target, grant.accessToken, grant.dpopKeyPair, {
              method: policy.method,
              pathWithQuery: `${policy.normalizedPath}${parsedUrl.search}`,
              headers: forwardedHeaders,
              ...(requestBody === undefined ? {} : { body: requestBody }),
              timeout: Duration.millis(policy.timeoutMs),
              maxResponseBytes: policy.maxResponseBytes,
              signal: request.signal,
            })
            .pipe(Effect.result);

        let resolved = yield* resolveActiveGrant(envId);
        if (resolved._tag === "ClockSkew") return { _tag: "ClockSkew" as const };
        if (resolved._tag === "UnsupportedGateway") return { _tag: "UnsupportedGateway" as const };
        if (resolved._tag === "Unavailable") return { _tag: "Unavailable" as const };

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const grant = resolved.grant;
          const response = yield* executeWithGrant(grant);
          if (response._tag === "Failure") {
            return { _tag: "TransportFailed" as const, reason: response.failure.reason };
          }
          if (!isRefusalStatus(response.success.status)) {
            return { _tag: "Ok" as const, response: response.success };
          }
          const errorCode = response.success.gatewayErrorCode;
          yield* options.session.reportUpstreamRefusal(
            envId,
            grant.generation,
            response.success.status,
            errorCode,
          );
          if (response.success.status === 401 && isGatewayClockSkewErrorCode(errorCode)) {
            return { _tag: "ClockSkew" as const };
          }
          if (
            attempt === 0 &&
            response.success.status === 401 &&
            isGatewayProofInvalidErrorCode(errorCode)
          ) {
            resolved = yield* resolveActiveGrant(envId);
            if (resolved._tag === "ClockSkew") return { _tag: "ClockSkew" as const };
            if (resolved._tag === "UnsupportedGateway") {
              return { _tag: "UnsupportedGateway" as const };
            }
            if (resolved._tag === "Unavailable") return { _tag: "ConnectionFailed" as const };
            continue;
          }
          if (response.success.status === 401 && isGatewayProofInvalidErrorCode(errorCode)) {
            return { _tag: "ConnectionFailed" as const };
          }
          return { _tag: "Ok" as const, response: response.success };
        }
        return { _tag: "ConnectionFailed" as const };
      }),
    );

    if (outcome._tag === "ClockSkew") {
      return proxyErrorResponse(401, "clock-skew", { message: clockSkewMessage, retryLabel });
    }
    if (outcome._tag === "ConnectionFailed") {
      return proxyErrorResponse(502, "connection-failed");
    }
    if (outcome._tag === "UnsupportedGateway") {
      return proxyErrorResponse(502, "unsupported-gateway");
    }
    if (outcome._tag === "Unavailable") {
      return proxyErrorResponse(503, "environment-unavailable");
    }
    if (outcome._tag === "TransportFailed") {
      const status = outcome.reason === "timeout" ? 504 : 502;
      return proxyErrorResponse(status, outcome.reason);
    }

    const upstream = outcome.response;
    if (isBlockedProxyResponseMime(upstream.contentType)) {
      return proxyErrorResponse(415, "blocked-media-type");
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(upstream.headers)) {
      if (key.toLowerCase() === "set-cookie") continue;
      headers.set(key, value);
    }
    if (!headers.has("content-type")) {
      headers.set("content-type", upstream.contentType);
    }
    // Enforce proxy hardening and CORS headers after upstream copy so upstream cannot weaken them.
    for (const [key, value] of Object.entries(corsHeaders())) {
      headers.set(key, value);
    }
    const responseBody = new Uint8Array(upstream.body.byteLength);
    responseBody.set(upstream.body);
    return new Response(upstream.status === 204 ? null : responseBody, {
      status: upstream.status,
      headers,
    });
  };

  const attachSocketPort = (
    port: ChatRelayMessagePort,
    environmentId: string,
    pathAndQuery: string,
  ) => {
    const decision = classifySocketPath(pathAndQuery);
    if (!decision.allowed) {
      port.start();
      port.postMessage({ type: "error", message: `Socket path refused: ${decision.reason}` });
      port.postMessage({ type: "close", code: 1008, reason: decision.reason, wasClean: false });
      port.close();
      return;
    }

    const route = decision.route;
    let portClosed = false;
    let opening = true;
    let upstreamWs: NativeChatWebSocket | undefined;
    let readerFiber: Fiber.Fiber<unknown, unknown> | undefined;
    let durationFiber: Fiber.Fiber<unknown, unknown> | undefined;

    const tracked: ActiveRelayedPort = {
      environmentId,
      isOpening: () => opening,
      close: (code, reason) => {
        if (!portClosed && code !== 1000) {
          try {
            port.postMessage({ type: "error", message: reason || "Environment socket closed" });
          } catch {
            // Port may already be closed by the renderer.
          }
        }
        teardown(code, reason, code === 1000);
      },
    };
    activePorts.add(tracked);

    const teardown = (code: number, reason: string, wasClean: boolean) => {
      if (portClosed) return;
      portClosed = true;
      activePorts.delete(tracked);
      const timerFiber = durationFiber;
      durationFiber = undefined;
      const ws = upstreamWs;
      upstreamWs = undefined;
      const fiber = readerFiber;
      readerFiber = undefined;
      try {
        port.postMessage({ type: "close", code, reason, wasClean });
      } catch {
        // Port may already be closed by the renderer.
      }
      try {
        port.close();
      } catch {
        // Ignore close errors.
      }
      if (timerFiber !== undefined) {
        void run(Fiber.interrupt(timerFiber));
      }
      if (fiber !== undefined) {
        void run(Fiber.interrupt(fiber));
      }
      if (ws !== undefined) {
        void run(ws.close(code, reason));
      }
    };

    const pendingOutbound: Array<string | Uint8Array> = [];

    const sendToUpstream = (payload: string | Uint8Array) => {
      const ws = upstreamWs;
      if (ws === undefined) {
        pendingOutbound.push(payload);
        return;
      }
      void run(
        ws.send(payload).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              teardown(1006, "upstream send failed", false);
            }),
          ),
        ),
      );
    };

    port.onMessage((raw) => {
      if (portClosed || typeof raw !== "object" || raw === null) return;
      const frame = raw as {
        readonly type?: unknown;
        readonly data?: unknown;
        readonly code?: unknown;
        readonly reason?: unknown;
      };
      if (frame.type === "close") {
        const code = typeof frame.code === "number" ? frame.code : 1000;
        const reason = typeof frame.reason === "string" ? frame.reason : "";
        teardown(code, reason, code === 1000);
        return;
      }
      if (frame.type === "text" && typeof frame.data === "string") {
        if (Buffer.byteLength(frame.data, "utf8") > route.maxClientTextBytes) {
          port.postMessage({ type: "error", message: "Client text frame exceeded limit" });
          teardown(1009, "frame too large", false);
          return;
        }
        sendToUpstream(frame.data);
        return;
      }
      if (frame.type === "binary") {
        const bytes =
          frame.data instanceof Uint8Array
            ? frame.data
            : frame.data instanceof ArrayBuffer
              ? new Uint8Array(frame.data)
              : undefined;
        if (bytes === undefined) return;
        if (bytes.byteLength > route.maxClientBinaryBytes) {
          port.postMessage({ type: "error", message: "Client binary frame exceeded limit" });
          teardown(1009, "frame too large", false);
          return;
        }
        sendToUpstream(bytes);
      }
    });

    port.onClose(() => {
      teardown(1000, "renderer closed port", true);
    });
    port.start();

    void run(
      Effect.gen(function* () {
        let opened:
          | { readonly grant: ActiveChatGrant; readonly ws: NativeChatWebSocket }
          | undefined;
        let resolved = yield* resolveActiveGrant(environmentId);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (portClosed) return;
          if (resolved._tag === "ClockSkew") {
            port.postMessage({ type: "error", message: clockSkewMessage });
            teardown(4401, "clock-skew", false);
            return;
          }
          if (resolved._tag === "UnsupportedGateway") {
            port.postMessage({
              type: "error",
              message: "Unsupported Environment gateway version",
            });
            teardown(4426, "unsupported-gateway", false);
            return;
          }
          if (resolved._tag === "Unavailable") {
            port.postMessage({ type: "error", message: "Environment is not connected" });
            teardown(1008, "environment-unavailable", false);
            return;
          }
          const grant = resolved.grant;
          const ticketResult = yield* options.transport
            .issueWebSocketTicketFor(grant.target, grant.accessToken, grant.dpopKeyPair, route.use)
            .pipe(Effect.result);
          if (ticketResult._tag === "Failure") {
            const status = ticketResult.failure.status;
            const errorCode = ticketResult.failure.errorCode;
            if (status !== undefined && isRefusalStatus(status)) {
              yield* options.session.reportUpstreamRefusal(
                environmentId,
                grant.generation,
                status,
                errorCode,
              );
            }
            if (status === 401 && isGatewayClockSkewErrorCode(errorCode)) {
              if (!portClosed) {
                port.postMessage({ type: "error", message: clockSkewMessage });
                teardown(4401, "clock-skew", false);
              }
              return;
            }
            if (attempt === 0 && status === 401 && isGatewayProofInvalidErrorCode(errorCode)) {
              if (portClosed) return;
              resolved = yield* resolveActiveGrant(environmentId);
              if (portClosed) return;
              continue;
            }
            if (!portClosed) {
              port.postMessage({
                type: "error",
                message: "Could not authorize environment socket",
              });
              teardown(status === 401 || status === 403 ? 4401 : 1006, "ticket-failed", false);
            }
            return;
          }
          if (portClosed) return;

          const wsResult = yield* options.transport
            .connectWebSocketPath(grant.target, ticketResult.success, grant.dpopKeyPair, {
              path: route.path,
              extraQuery: route.extraQuery,
            })
            .pipe(Effect.result);
          if (wsResult._tag === "Failure") {
            const status = wsResult.failure.status;
            const errorCode = wsResult.failure.errorCode;
            if (status !== undefined && isRefusalStatus(status)) {
              yield* options.session.reportUpstreamRefusal(
                environmentId,
                grant.generation,
                status,
                errorCode,
              );
            }
            if (status === 401 && isGatewayClockSkewErrorCode(errorCode)) {
              if (!portClosed) {
                port.postMessage({ type: "error", message: clockSkewMessage });
                teardown(4401, "clock-skew", false);
              }
              return;
            }
            if (attempt === 0 && status === 401 && isGatewayProofInvalidErrorCode(errorCode)) {
              if (portClosed) return;
              resolved = yield* resolveActiveGrant(environmentId);
              if (portClosed) return;
              continue;
            }
            if (!portClosed) {
              port.postMessage({ type: "error", message: "Could not open environment socket" });
              teardown(status === 401 || status === 403 ? 4401 : 1006, "connect-failed", false);
            }
            return;
          }
          const activeAfterOpen = yield* options.session.getActiveGrant(environmentId);
          if (
            portClosed ||
            Option.isNone(activeAfterOpen) ||
            activeAfterOpen.value.generation !== grant.generation
          ) {
            yield* wsResult.success.close(1000, "closed before open");
            if (!portClosed) {
              port.postMessage({ type: "error", message: "refused" });
              teardown(4401, "refused", false);
            }
            return;
          }
          opened = { grant, ws: wsResult.success };
          break;
        }
        if (opened === undefined) return;
        const { grant, ws } = opened;
        if (portClosed) {
          yield* ws.close(1000, "closed before open");
          return;
        }
        opening = false;
        upstreamWs = ws;
        if (route.maxDurationMs !== undefined) {
          durationFiber = yield* Effect.sleep(Duration.millis(route.maxDurationMs)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                teardown(1000, "voice stream duration limit", true);
              }),
            ),
            Effect.forkDetach,
          );
        }
        port.postMessage({ type: "open" });
        for (const queued of pendingOutbound.splice(0)) {
          sendToUpstream(queued);
        }

        const pump = Stream.runForEach(ws.frames, (frame) =>
          Effect.sync(() => {
            if (portClosed) return;
            if (typeof frame === "string") {
              port.postMessage({ type: "text", data: frame });
            } else {
              const copy = new Uint8Array(frame.byteLength);
              copy.set(frame);
              port.postMessage({ type: "binary", data: copy.buffer });
            }
          }),
        ).pipe(
          Effect.andThen(ws.awaitClose),
          Effect.tap((closeInfo) =>
            Effect.sync(() => {
              if (closeInfo.code === 4401 || closeInfo.code === 4403 || closeInfo.code === 4409) {
                const status = closeInfo.code === 4401 ? 401 : closeInfo.code === 4403 ? 403 : 409;
                void run(
                  options.session.reportUpstreamRefusal(environmentId, grant.generation, status),
                );
              }
              teardown(closeInfo.code, closeInfo.reason, closeInfo.code === 1000);
            }),
          ),
          Effect.ignore,
        );
        readerFiber = yield* Effect.forkDetach(pump);
      }),
    );
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      ipc.handle(CHAT_ENVIRONMENTS_CHANNEL, (event) => {
        const check = authorizeChatSender(registeredIds, event);
        if (!check.authorized) {
          return run(Effect.fail(new NativeChatIpcRefused({ reason: check.reason })));
        }
        return Promise.resolve(listHostedEnvironments());
      });
    }),
    () => Effect.sync(() => ipc.removeHandler(CHAT_ENVIRONMENTS_CHANNEL)),
  );

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      ipc.handle(CHAT_OPEN_EXTERNAL_CHANNEL, (event, argument) => {
        const check = authorizeChatSender(registeredIds, event);
        if (!check.authorized) {
          return run(Effect.fail(new NativeChatIpcRefused({ reason: check.reason })));
        }
        const decoded = decodeOpenExternalInput(argument);
        if (Option.isNone(decoded) || !isAllowedExternalChatUrl(decoded.value.url)) {
          return Promise.resolve(false);
        }
        return options.openExternal(decoded.value.url);
      });
    }),
    () => Effect.sync(() => ipc.removeHandler(CHAT_OPEN_EXTERNAL_CHANNEL)),
  );

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      ipc.onMessagePort(CHAT_SOCKET_OPEN_CHANNEL, (event, argument) => {
        const port = event.ports?.[0];
        const check = authorizeChatSender(registeredIds, event);
        if (!check.authorized) {
          if (port !== undefined) {
            port.start();
            port.postMessage({ type: "error", message: `Refused: ${check.reason}` });
            port.postMessage({ type: "close", code: 1008, reason: check.reason, wasClean: false });
            port.close();
          }
          return;
        }
        if (port === undefined) return;
        const decoded = decodeSocketOpenInput(argument);
        if (Option.isNone(decoded)) {
          port.start();
          port.postMessage({ type: "error", message: "Invalid socket open request" });
          port.postMessage({
            type: "close",
            code: 1008,
            reason: "invalid-argument",
            wasClean: false,
          });
          port.close();
          return;
        }
        attachSocketPort(port, decoded.value.environmentId, decoded.value.pathAndQuery);
      }),
    ),
    (removeListener) => Effect.sync(removeListener),
  );

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      ipc.onMessage(CHAT_ACTIVE_ENVIRONMENT_CHANNEL, (event, argument) => {
        if (!authorizeChatSender(registeredIds, event).authorized) return;
        const decoded = decodeActiveEnvironmentInput(argument);
        if (Option.isNone(decoded)) return;
        chatReported(event.sender.id, decoded.value.environmentId);
      }),
    ),
    (removeListener) => Effect.sync(removeListener),
  );

  const notifyEnvironmentsChanged = () => {
    if (closed) return;
    // An Environment no longer listed is no longer Chat's open one.
    if (activeEnvironment !== null && !isListed(activeEnvironment)) setActiveEnvironment(null);
    // Nor can Chat open it any more.
    if (openState !== null && !isListed(openState.environmentId)) setOpenState(null);
    const current = listHostedEnvironments();
    for (const [id, view] of Array.from(viewsById.entries())) {
      if (view.isDestroyed()) {
        viewsById.delete(id);
        registeredIds.delete(id);
        readyIds.delete(id);
        continue;
      }
      view.send(CHAT_ENVIRONMENTS_CHANNEL, current);
    }
  };

  return {
    registerChatView: (webContents) => {
      if (!closed && Number.isSafeInteger(webContents.id) && webContents.id > 0) {
        registeredIds.add(webContents.id);
        viewsById.set(webContents.id, webContents);
      }
    },
    unregisterChatView: (webContentsId) => {
      registeredIds.delete(webContentsId);
      viewsById.delete(webContentsId);
      readyIds.delete(webContentsId);
      // The view that reported Chat's open thread is gone: no open thread to follow.
      if (webContentsId === activeReporter) setActiveEnvironment(null);
    },
    notifyEnvironmentsChanged,
    handleEnvironmentHttpRequest,
    activeEnvironment: () => activeEnvironment,
    onActiveEnvironmentChange: (listener) => {
      activeListeners.add(listener);
      return () => {
        activeListeners.delete(listener);
      };
    },
    openEnvironment: (environmentId) => {
      if (closed || !isListed(environmentId)) return;
      // A new choice replaces an earlier one without a failure. In Chat's own Environment nothing
      // waits (Chat dedupes that report, so no outcome shows); Chat gets the request only to end
      // its wait on an earlier choice, as only another request does: the latest choice wins.
      if (activeEnvironment === environmentId && readyIds.size > 0) {
        if (openState?.phase === "opening") sendOpenRequest(environmentId, readyIds);
        setOpenState(null);
        return;
      }
      sendOpenRequest(environmentId, readyIds);
      setOpenState({ phase: "opening", environmentId });
    },
    openState: () => openState,
    onOpenStateChange: (listener) => {
      openListeners.add(listener);
      return () => {
        openListeners.delete(listener);
      };
    },
    activeSocketCount: (environmentId) => {
      if (environmentId === undefined) return activePorts.size;
      let count = 0;
      for (const port of activePorts) {
        if (port.environmentId === environmentId) count += 1;
      }
      return count;
    },
  } satisfies NativeChatRelay;
});
