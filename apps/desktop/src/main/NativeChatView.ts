import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import { hardenSession } from "./Hardening.ts";
import { REMOTE_PARTITION } from "./UnifiedWindow.ts";
import { destinationOf, LOCAL_ORIGIN } from "./Navigation.ts";

// Isolated Native Chat partition (`persist:lazurio-chat`, verified distinct from
// `persist:lazurio-remote` and `defaultSession`) and sender authorization helper for the
// `lazurio-app://shell/` main frame.

export const CHAT_PARTITION = "persist:lazurio-chat";
export const NATIVE_CHAT_FLAG_ENV = "LAZURIO_APP_NATIVE_CHAT";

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
  // The Chat bundle's dictation may use the microphone, nothing else (PagePermissions.ts).
  yield* hardenSession(chatSession, { chatMicrophone: true });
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
