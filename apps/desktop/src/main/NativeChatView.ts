// @effect-diagnostics-next-line nodeBuiltinImport:off - Deterministic SHA-256 partition key for verified (issuer, sub).
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import type { VerifiedAccount } from "./AuthClient.ts";
import { hardenSession } from "./Hardening.ts";
import { REMOTE_PARTITION } from "./UnifiedWindow.ts";
import { destinationOf, LOCAL_ORIGIN } from "./Navigation.ts";

// Per-verified-account Chat partition (`persist:lazurio-chat-account-v1-<sha256([issuer, sub])>`),
// distinct from `persist:lazurio-remote`, `defaultSession`, and closed legacy `persist:lazurio-chat`,
// plus strict sender + active-session authorization for `lazurio-app://shell/` main frames.

// Legacy shared partition from before per-account isolation: stays permanently closed and untouched
// (never opened, assigned, copied, migrated, or deleted).
export const LEGACY_SHARED_CHAT_PARTITION = "persist:lazurio-chat";
export const CHAT_ACCOUNT_PARTITION_PREFIX = "persist:lazurio-chat-account-v1-";
export const NATIVE_CHAT_FLAG_ENV = "LAZURIO_APP_NATIVE_CHAT";

const CHAT_ACCOUNT_PARTITION_PATTERN = /^persist:lazurio-chat-account-v1-[0-9a-f]{64}$/u;

export class NativeChatPartitionError extends Schema.TaggedError<NativeChatPartitionError>()(
  "NativeChatPartitionError",
  {
    reason: Schema.Literals([
      "shared-with-remote",
      "shared-with-default",
      "legacy-shared-partition",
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
      "wrong-session",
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

export const isValidChatAccountPartition = (partition: string): boolean =>
  CHAT_ACCOUNT_PARTITION_PATTERN.test(partition);

// Deterministically derives a persistent Electron partition name from a verified `(issuer, sub)`
// pair in the main process. Uses JSON tuple encoding on exact untrimmed values (OIDC Core §14 /
// §12.2) so issuer/sub boundaries are unambiguous, distinct values such as `"abc"` vs `"abc "`
// never collide, and changing only `issuer` with the same `sub` yields a distinct partition.
export const chatPartitionFor = (account: VerifiedAccount): string => {
  const { issuer, subject } = account;
  if (
    issuer.length === 0 ||
    issuer.trim().length === 0 ||
    subject.length === 0 ||
    subject.trim().length === 0
  ) {
    throw new NativeChatPartitionError({
      reason: "invalid-partition",
      partition: "<empty-account>",
    });
  }
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([issuer, subject]), "utf8")
    .digest("hex");
  return `${CHAT_ACCOUNT_PARTITION_PREFIX}${digest}`;
};

const classifyPartitionName = (
  partition: string,
): NativeChatPartitionError["reason"] | undefined => {
  if (partition === REMOTE_PARTITION) return "shared-with-remote";
  if (partition === LEGACY_SHARED_CHAT_PARTITION) return "legacy-shared-partition";
  if (!isValidChatAccountPartition(partition)) return "invalid-partition";
  return undefined;
};

// Narrow WebContentsView options for the isolated Chat view: sandboxed, context-isolated, no Node,
// no webview tag, and pinned strictly to a verified per-account partition (never REMOTE_PARTITION
// or the legacy shared `persist:lazurio-chat`).
export const chatViewOptions = (
  preloadPath: string,
  partition: string,
): Electron.WebContentsViewConstructorOptions => {
  const invalidReason = classifyPartitionName(partition);
  if (invalidReason !== undefined) {
    throw new NativeChatPartitionError({ reason: invalidReason, partition });
  }
  return {
    webPreferences: {
      preload: preloadPath,
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  };
};

export interface ChatSessionProvider {
  readonly fromPartition: (partition: string) => Electron.Session;
  readonly defaultSession: Electron.Session;
}

export interface HardenChatSessionOptions {
  readonly partition: string;
  readonly sessions?: ChatSessionProvider;
}

const storagePathOf = (session: Electron.Session): string | null =>
  typeof session.getStoragePath === "function" ? session.getStoragePath() : null;

const isLegacySharedStoragePath = (storagePath: string | null): boolean => {
  if (storagePath === null) return false;
  const normalized = storagePath.replaceAll("\\", "/").replace(/\/+$/u, "");
  return normalized.endsWith("/lazurio-chat");
};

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

// Resolves a verified per-account Chat partition authoritatively, proves it is distinct (by
// identity and storage path) from `persist:lazurio-remote`, `defaultSession`, and the closed legacy
// shared `persist:lazurio-chat`, then hardens it.
export const hardenChatSession = Effect.fn("NativeChatView.hardenChatSession")(function* (
  options: HardenChatSessionOptions,
) {
  const partition = options.partition;
  const invalidReason = classifyPartitionName(partition);
  if (invalidReason !== undefined) {
    return yield* new NativeChatPartitionError({
      reason: invalidReason,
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
  if (isLegacySharedStoragePath(chatPath)) {
    return yield* new NativeChatPartitionError({
      reason: "legacy-shared-partition",
      partition,
    });
  }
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
    readonly session?: unknown;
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

// Checks live registered Chat webContents.id, exact membership in the active verified Chat session,
// live `sender.mainFrame` identity (when available), top-level main frame (`parent === null`,
// `top === frame`), and exact `lazurio-app://shell/` URL.
export const authorizeChatSender = (
  registeredChatSessions: ReadonlyMap<number, unknown>,
  event: ChatIpcEvent,
  activeSession: unknown,
): ChatSenderCheck => {
  if (event.sender.isDestroyed?.() === true) {
    return { authorized: false, reason: "destroyed-sender" };
  }
  if (activeSession === undefined || activeSession === null) {
    return { authorized: false, reason: "wrong-session" };
  }
  if (!registeredChatSessions.has(event.sender.id)) {
    return { authorized: false, reason: "unregistered-sender" };
  }
  const expectedSession = registeredChatSessions.get(event.sender.id);
  if (
    event.sender.session === undefined ||
    event.sender.session !== expectedSession ||
    event.sender.session !== activeSession
  ) {
    return { authorized: false, reason: "wrong-session" };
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
