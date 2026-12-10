import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import {
  CHAT_CONNECT_CHANNEL,
  CHAT_DISCONNECT_CHANNEL,
  CHAT_SEND_MESSAGE_CHANNEL,
  CHAT_STATE_CHANNEL,
  CHAT_SUBSCRIBE_THREAD_CHANNEL,
  type NativeChatBridgeSnapshot,
  type NativeChatBridgeState,
  type NativeChatBridgeThread,
  type NativeChatBridgeView,
} from "../shared/nativeChatBridge.ts";
import { hardenSession } from "./Hardening.ts";
import { REMOTE_PARTITION } from "./MainWindow.ts";
import { makeCatalog, noEnvironments, type NativeChatCatalog } from "./NativeChatCatalog.ts";
import {
  NativeChatSessionError,
  type NativeChatEnvironmentSnapshot,
  type NativeChatSessionShape,
  type NativeChatState,
} from "./NativeChatSession.ts";
import { destinationOf, LOCAL_ORIGIN } from "./Navigation.ts";

// Isolated Native Chat partition (`persist:lazurio-chat`, verified distinct from
// `persist:lazurio-remote` and `defaultSession`) and narrow IPC bridge seam: enforces live
// registered Chat webContents.id + `lazurio-app://shell/` main frame and allowlisted outputs only.

export const CHAT_PARTITION = "persist:lazurio-chat";
export const NATIVE_CHAT_FLAG_ENV = "LAZURIO_APP_NATIVE_CHAT";

export {
  CHAT_CONNECT_CHANNEL,
  CHAT_DISCONNECT_CHANNEL,
  CHAT_SEND_MESSAGE_CHANNEL,
  CHAT_STATE_CHANNEL,
  CHAT_SUBSCRIBE_THREAD_CHANNEL,
  type NativeChatBridgeSnapshot,
  type NativeChatBridgeState,
  type NativeChatBridgeView,
};

export const MAX_CHAT_IPC_PAYLOAD_BYTES = 1024 * 1024;

export class NativeChatPartitionError extends Schema.TaggedError<NativeChatPartitionError>()(
  "NativeChatPartitionError",
  {
    reason: Schema.Literals([
      "shared-with-remote",
      "shared-with-default",
      "invalid-partition",
      "session-unavailable",
    ]),
    partition: Schema.String,
  },
) {
  override get message(): string {
    return `native chat partition: ${this.reason} (${this.partition})`;
  }
}

export class NativeChatIpcRefused extends Schema.TaggedError<NativeChatIpcRefused>()(
  "NativeChatIpcRefused",
  {
    reason: Schema.Literals([
      "unregistered-sender",
      "destroyed-sender",
      "not-main-frame",
      "not-local-shell",
      "invalid-argument",
    ]),
  },
) {
  override get message(): string {
    return `native chat IPC refused: ${this.reason}`;
  }
}

// Closed allowlisted error codes returned across IPC: never carries environmentId, URLs, or detail.
export class NativeChatBridgeError extends Schema.TaggedError<NativeChatBridgeError>()(
  "NativeChatBridgeError",
  {
    code: Schema.Literals([
      "duplicate-environment",
      "unknown-environment",
      "not-connected",
      "persist-failed",
      "wipe-failed",
      "signed-out",
      "scope-not-granted",
      "refused",
      "outage",
      "unexpected",
    ]),
  },
) {
  override get message(): string {
    return `native chat bridge error: ${this.code}`;
  }
}

// Narrow WebContentsView options for the isolated Chat view: sandboxed, context-isolated, no Node,
// no webview tag, and pinned to CHAT_PARTITION (never REMOTE_PARTITION).
export const chatViewOptions = (
  preloadPath: string,
): Electron.WebContentsViewConstructorOptions => ({
  webPreferences: {
    preload: preloadPath,
    partition: CHAT_PARTITION,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false,
  },
});

export interface ChatSessionProvider {
  readonly fromPartition: (partition: string) => Electron.Session;
  readonly defaultSession: Electron.Session;
}

export interface HardenChatSessionOptions {
  readonly sessions?: ChatSessionProvider;
  readonly partition?: string;
}

const storagePathOf = (session: Electron.Session): string | null =>
  typeof session.getStoragePath === "function" ? session.getStoragePath() : null;

const resolveElectronSessions = (
  partition: string,
): Effect.Effect<ChatSessionProvider, NativeChatPartitionError> => {
  const electronSession: typeof Electron.session | undefined = Electron.session;
  if (
    electronSession === undefined ||
    typeof electronSession.fromPartition !== "function" ||
    electronSession.defaultSession === undefined
  ) {
    return Effect.fail(new NativeChatPartitionError({ reason: "session-unavailable", partition }));
  }
  return Effect.succeed({
    fromPartition: (name) => electronSession.fromPartition(name),
    defaultSession: electronSession.defaultSession,
  });
};

// Resolves `persist:lazurio-chat` authoritatively by partition, proves it is distinct (by identity
// and storage path) from both `persist:lazurio-remote` and `defaultSession`, then hardens it.
export const hardenChatSession = Effect.fn("NativeChatView.hardenChatSession")(function* (
  options: HardenChatSessionOptions = {},
) {
  const partition = options.partition ?? CHAT_PARTITION;
  if (partition === REMOTE_PARTITION) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  if (partition !== CHAT_PARTITION) {
    return yield* new NativeChatPartitionError({
      reason: "invalid-partition",
      partition,
    });
  }
  const provider =
    options.sessions !== undefined ? options.sessions : yield* resolveElectronSessions(partition);
  const chatSession = provider.fromPartition(partition);
  const remoteSession = provider.fromPartition(REMOTE_PARTITION);
  const defaultSession = provider.defaultSession;

  if (chatSession === remoteSession) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  if (chatSession === defaultSession) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-default",
      partition,
    });
  }
  const chatPath = storagePathOf(chatSession);
  const remotePath = storagePathOf(remoteSession);
  const defaultPath = storagePathOf(defaultSession);
  if (chatPath !== null && remotePath !== null && chatPath === remotePath) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  if (chatPath !== null && defaultPath !== null && chatPath === defaultPath) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-default",
      partition,
    });
  }
  yield* hardenSession(chatSession);
  return chatSession;
});

export interface ChatIpcFrame {
  readonly url: string;
  readonly top: ChatIpcFrame | null;
  readonly parent: ChatIpcFrame | null;
}

export interface ChatIpcEvent {
  readonly sender: {
    readonly id: number;
    readonly isDestroyed?: () => boolean;
    readonly mainFrame?: ChatIpcFrame | null;
  };
  readonly senderFrame: ChatIpcFrame | null;
}

export interface ChatIpcHost {
  readonly handle: (
    channel: string,
    listener: (event: ChatIpcEvent, argument: unknown) => Promise<unknown>,
  ) => void;
  readonly removeHandler: (channel: string) => void;
}

export type ChatSenderCheck =
  | { readonly authorized: true }
  | {
      readonly authorized: false;
      readonly reason: Exclude<NativeChatIpcRefused["reason"], "invalid-argument">;
    };

// Checks live registered Chat webContents.id, live `sender.mainFrame` identity (when available),
// top-level main frame (`parent === null`, `top === frame`), and exact `lazurio-app://shell/` URL.
export const authorizeChatSender = (
  registeredChatWebContentsIds: ReadonlySet<number>,
  event: ChatIpcEvent,
): ChatSenderCheck => {
  if (event.sender.isDestroyed?.() === true) {
    return { authorized: false, reason: "destroyed-sender" };
  }
  if (!registeredChatWebContentsIds.has(event.sender.id)) {
    return { authorized: false, reason: "unregistered-sender" };
  }
  const frame = event.senderFrame;
  if (
    frame === null ||
    frame.parent !== null ||
    frame.top !== frame ||
    (event.sender.mainFrame !== undefined && event.sender.mainFrame !== frame)
  ) {
    return { authorized: false, reason: "not-main-frame" };
  }
  if (destinationOf(frame.url)._tag !== "Local" || !frame.url.startsWith(`${LOCAL_ORIGIN}/`)) {
    return { authorized: false, reason: "not-local-shell" };
  }
  return { authorized: true };
};

const allowlistedRefusalStatus = (status: number | undefined): 401 | 403 | 409 | undefined =>
  status === 401 || status === 403 || status === 409 ? status : undefined;

const sanitizeThreadSummary = (entry: {
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt?: string;
}): NativeChatBridgeThread => {
  if (entry.updatedAt !== undefined && Number.isFinite(Date.parse(entry.updatedAt))) {
    return {
      threadId: entry.threadId,
      title: entry.title,
      updatedAt: entry.updatedAt,
    };
  }
  return {
    threadId: entry.threadId,
    title: entry.title,
  };
};

const sanitizeConnectedThreadFields = (
  state: Extract<NativeChatState, { readonly phase: "connected" | "re-pairing" }>,
) => ({
  activeThreads: [...state.activeThreads],
  availableThreads: state.availableThreads.map(sanitizeThreadSummary),
  ...(state.threadsLoadFailed === true ? { threadsLoadFailed: true } : {}),
  ...(state.threadsSnapshotTruncated === true ? { threadsSnapshotTruncated: true } : {}),
  ...(state.hasOlderThreads === true ? { hasOlderThreads: true } : {}),
  ...(state.olderThreadsCount !== undefined &&
  Number.isSafeInteger(state.olderThreadsCount) &&
  state.olderThreadsCount >= 0
    ? { olderThreadsCount: state.olderThreadsCount }
    : {}),
  ...(state.olderThreadsLoadFailed === true ? { olderThreadsLoadFailed: true } : {}),
  ...(state.search === undefined
    ? {}
    : {
        search: {
          query: state.search.query,
          results: state.search.results.map(sanitizeThreadSummary),
          ...(state.search.failed === true ? { failed: true } : {}),
        },
      }),
});

// Explicit allowlist projection: guarantees no tokens, tickets, cookies, private keys, raw URLs,
// internal session IDs, credential generations, or arbitrary error text ever cross the IPC bridge.
const sanitizeState = (state: NativeChatState): NativeChatBridgeState => {
  switch (state.phase) {
    case "idle":
      return {
        phase: "idle",
        ...(state.wipeFailed === true ? { wipeFailed: true } : {}),
      };
    case "pairing":
      return { phase: "pairing" };
    case "connected":
      return {
        phase: "connected",
        ...sanitizeConnectedThreadFields(state),
      };
    case "re-pairing":
      return {
        phase: "re-pairing",
        ...sanitizeConnectedThreadFields(state),
      };
    case "outage":
      return {
        phase: "outage",
        attempt: state.attempt,
        retryInMs: state.retryInMs,
        code: "outage",
      };
    case "needs-sign-in":
      return {
        phase: "needs-sign-in",
        reason: state.reason,
        ...(state.wipeFailed === true ? { wipeFailed: true } : {}),
      };
    case "refused": {
      const status = allowlistedRefusalStatus(state.status);
      return {
        phase: "refused",
        ...(status === undefined ? {} : { status }),
        reason: state.reason,
        ...(state.wipeFailed === true ? { wipeFailed: true } : {}),
      };
    }
  }
};

export const sanitizeBridgeSnapshot = (
  snapshot: NativeChatEnvironmentSnapshot,
  label: { readonly name: string; readonly organization?: string },
): NativeChatBridgeSnapshot => ({
  environmentId: snapshot.environmentId,
  name: label.name,
  ...(label.organization === undefined ? {} : { organization: label.organization }),
  state: sanitizeState(snapshot.state),
});

const isIpcRefused = Schema.is(NativeChatIpcRefused);
const isSessionError = Schema.is(NativeChatSessionError);

const mapToPublicBridgeError = (error: unknown): NativeChatIpcRefused | NativeChatBridgeError => {
  if (isIpcRefused(error)) return error;
  if (isSessionError(error)) return new NativeChatBridgeError({ code: error.reason });
  return new NativeChatBridgeError({ code: "unexpected" });
};

const decodeGetStateInput = Schema.decodeUnknownEffect(
  Schema.UndefinedOr(
    Schema.Struct({
      refresh: Schema.optional(Schema.Boolean),
      loadOlderFor: Schema.optional(Schema.String),
      search: Schema.optional(
        Schema.Struct({
          environmentId: Schema.String,
          query: Schema.String,
        }),
      ),
    }),
  ),
  { onExcessProperty: "error" },
);
const decodeSubscribeInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: Schema.String,
    threadId: Schema.String,
  }),
);
const decodeSendMessageInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: Schema.String,
    threadId: Schema.String,
    payload: Schema.String,
  }),
);
const decodeEnvironmentIdInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: Schema.String,
  }),
);

const invalidArgument = new NativeChatIpcRefused({ reason: "invalid-argument" });

const requireNonEmpty = (value: string): Effect.Effect<string, NativeChatIpcRefused> =>
  value.trim().length > 0 ? Effect.succeed(value) : Effect.fail(invalidArgument);

const checkPayloadSize = (payload: string): Effect.Effect<string, NativeChatIpcRefused> =>
  new TextEncoder().encode(payload).byteLength <= MAX_CHAT_IPC_PAYLOAD_BYTES
    ? Effect.succeed(payload)
    : Effect.fail(invalidArgument);

export interface NativeChatBridgeOptions {
  readonly session: Pick<
    NativeChatSessionShape,
    | "listSnapshots"
    | "connect"
    | "refreshThreads"
    | "loadOlderThreads"
    | "searchThreads"
    | "subscribeThread"
    | "sendThreadMessage"
    | "disconnect"
    | "hasPendingWipeFailures"
  >;
  readonly catalog?: NativeChatCatalog;
  // Tests may inject a lightweight IPC host; production defaults to Electron.ipcMain.
  readonly ipc?: ChatIpcHost;
}

export interface NativeChatBridge {
  readonly registerChatView: (webContentsId: number) => void;
  readonly unregisterChatView: (webContentsId: number) => void;
  readonly isRegisteredChatView: (webContentsId: number) => boolean;
}

const electronIpcHost = (): ChatIpcHost => ({
  handle: (channel, listener) => {
    Electron.ipcMain.handle(channel, (event, argument: unknown) =>
      listener(event as unknown as ChatIpcEvent, argument),
    );
  },
  removeHandler: (channel) => {
    Electron.ipcMain.removeHandler(channel);
  },
});

// Serves the narrow, Schema-validated Native Chat IPC seam strictly to registered live Chat views
// on `lazurio-app://shell/` main frames, projecting both outputs and errors to closed allowlists.
export const serveNativeChatBridge = Effect.fn("NativeChatView.serveNativeChatBridge")(function* (
  options: NativeChatBridgeOptions,
) {
  const registered = new Set<number>();
  let closed = false;
  const ipc = options.ipc ?? electronIpcHost();
  const catalog = options.catalog ?? makeCatalog(noEnvironments.views());
  const services = yield* Effect.context<never>();
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseWith(services)(effect);

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      registered.clear();
    }),
  );

  const registerChannel = <A, E>(
    channel: string,
    handler: (argument: unknown) => Effect.Effect<A, E>,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        ipc.handle(channel, (event, argument) => {
          const check = authorizeChatSender(registered, event);
          if (!check.authorized) {
            return run(Effect.fail(new NativeChatIpcRefused({ reason: check.reason })));
          }
          return run(
            handler(argument).pipe(
              Effect.mapError(mapToPublicBridgeError),
              Effect.catchDefect(() =>
                Effect.fail(new NativeChatBridgeError({ code: "unexpected" })),
              ),
            ),
          );
        });
      }),
      () => Effect.sync(() => ipc.removeHandler(channel)),
    );

  const projectSnapshot = (snapshot: NativeChatEnvironmentSnapshot): NativeChatBridgeSnapshot =>
    sanitizeBridgeSnapshot(snapshot, catalog.labelOf(snapshot.environmentId));

  yield* registerChannel(CHAT_STATE_CHANNEL, (argument) =>
    decodeGetStateInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap((input) =>
        Effect.gen(function* () {
          if (input?.loadOlderFor !== undefined) {
            const validEnv = yield* requireNonEmpty(input.loadOlderFor);
            yield* options.session.loadOlderThreads(validEnv);
          }
          if (input?.search !== undefined) {
            const validEnv = yield* requireNonEmpty(input.search.environmentId);
            yield* options.session.searchThreads(validEnv, input.search.query);
          }
          if (input?.refresh === true) {
            yield* options.session.refreshThreads();
          }
          return yield* Effect.all({
            snapshots: options.session.listSnapshots,
            pendingWipeWarning: options.session.hasPendingWipeFailures,
          });
        }),
      ),
      Effect.map(({ snapshots, pendingWipeWarning }): NativeChatBridgeView => ({
        environments: catalog.listAvailable(),
        connections: snapshots.map(projectSnapshot),
        ...(pendingWipeWarning ? { pendingWipeWarning: true } : {}),
      })),
    ),
  );
  yield* registerChannel(CHAT_CONNECT_CHANNEL, (argument) =>
    decodeEnvironmentIdInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId }) => requireNonEmpty(environmentId)),
      Effect.flatMap((validEnv) =>
        Option.match(catalog.resolveTarget(validEnv), {
          onNone: () =>
            Effect.fail(
              new NativeChatSessionError({
                reason: "unknown-environment",
                environmentId: validEnv,
              }),
            ),
          onSome: (target) => options.session.connect(target),
        }),
      ),
      Effect.map(projectSnapshot),
    ),
  );
  yield* registerChannel(CHAT_SUBSCRIBE_THREAD_CHANNEL, (argument) =>
    decodeSubscribeInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId, threadId }) =>
        Effect.all([requireNonEmpty(environmentId), requireNonEmpty(threadId)]).pipe(
          Effect.flatMap(([validEnv, validThread]) =>
            options.session.subscribeThread(validEnv, validThread),
          ),
        ),
      ),
    ),
  );
  yield* registerChannel(CHAT_SEND_MESSAGE_CHANNEL, (argument) =>
    decodeSendMessageInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId, threadId, payload }) =>
        Effect.all([
          requireNonEmpty(environmentId),
          requireNonEmpty(threadId),
          checkPayloadSize(payload),
        ]).pipe(
          Effect.flatMap(([validEnv, validThread, validPayload]) =>
            options.session.sendThreadMessage(validEnv, validThread, validPayload),
          ),
        ),
      ),
    ),
  );
  yield* registerChannel(CHAT_DISCONNECT_CHANNEL, (argument) =>
    decodeEnvironmentIdInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId }) =>
        requireNonEmpty(environmentId).pipe(
          Effect.flatMap((validEnv) =>
            options.session.disconnect(validEnv, { removeIfWiped: true }),
          ),
        ),
      ),
    ),
  );

  return {
    registerChatView: (webContentsId: number) => {
      if (!closed && Number.isSafeInteger(webContentsId) && webContentsId > 0) {
        registered.add(webContentsId);
      }
    },
    unregisterChatView: (webContentsId: number) => {
      registered.delete(webContentsId);
    },
    isRegisteredChatView: (webContentsId: number) => registered.has(webContentsId),
  } satisfies NativeChatBridge;
});
