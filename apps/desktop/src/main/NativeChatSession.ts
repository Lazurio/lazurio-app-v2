import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  NativeChatPairingAuthError,
  type AuthState,
  type AuthUnreachableError,
  type SignedOutError,
} from "./AuthClient.ts";
import {
  combineSearchThreadsResults,
  decodeWsRpcExitFrames,
  encodeGetThreadFamilyRpcRequest,
  encodeGetThreadTitlesRpcRequest,
  encodeOlderSettledThreadsRpcRequest,
  encodeSearchThreadsRpcRequest,
  generateDpopKeyPair,
  importDpopKeyPair,
  matchLocalThreadTitles,
  MAX_CHAT_SESSION_TTL_MS,
  MAX_THREAD_FAMILY_LOOKUPS,
  parseOlderSettledThreadsCount,
  parseOlderSettledThreadsPage,
  parseSearchThreadsResponse,
  parseThreadFamilyResult,
  parseThreadTitlesResult,
  PersistedDpopJwkSchema,
  THREAD_SEARCH_MAX_LENGTH,
  THREAD_SEARCH_MIN_LENGTH,
  WS_RPC_PAGE_LIMIT,
  type DpopKeyPair,
  type EnvironmentChatTarget,
  type NativeChatOlderSettledCursor,
  type NativeChatThreadSummary,
  type NativeChatTransportError,
  type NativeChatTransportShape,
  type NativeChatWebSocket,
  type NativeChatWebSocketClose,
  type WsRpcExitFrame,
} from "./NativeChatTransport.ts";
import { NO_KEYSTORE, type Keystore } from "./NodeKeys.ts";

// Serialized, generation-checked Native Chat session manager: monotonic credentialGeneration,
// per-Environment Semaphore(1) serialization across renewal and <8h silent re-pair, atomic sealed
// Keystore persistence, fail-closed refusal wipes (0252), and bounded outage backoff.

const SESSION_SCHEMA = "lazurio.native-chat-session.v3";

// Silent re-pair begins 30 minutes before the 8-hour ceiling (strictly <8h).
export const DEFAULT_REPAIR_LEAD_MS = 30 * 60 * 1000;
const DEFAULT_RENEW_LEAD_MS = 60 * 1000;
const CLOCK_BACKWARD_TOLERANCE_MS = 5 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;

// Bounded exponential backoff for retryable outages: 15s -> 30s -> 60s -> 120s.
export const RETRY_BACKOFF_MS: ReadonlyArray<number> = [15_000, 30_000, 60_000, 120_000];

const WS_CLOSE_UNAUTHORIZED = 4401;
const WS_CLOSE_FORBIDDEN = 4403;
const WS_CLOSE_CONFLICT = 4409;
const WS_RPC_TIMEOUT = Duration.seconds(15);
// Bounded total wait across all `getThreadFamily` metadata lookups during one search.
export const WS_RPC_FAMILY_BUDGET_MS = 2_000;

export { NativeChatPairingAuthError };

export interface NativeChatPairingAuth {
  readonly state: Effect.Effect<AuthState>;
  readonly changes: Stream.Stream<AuthState>;
  // Opaque identifier of the active Auth sign-in session (changes on every new sign-in; None while
  // signed out) used to bind persisted Chat credentials across restarts.
  readonly sessionId: Effect.Effect<Option.Option<string>>;
  readonly nativeChatPairingToken: Effect.Effect<
    Redacted.Redacted<string>,
    NativeChatPairingAuthError | SignedOutError | AuthUnreachableError
  >;
}

const PersistedChatSessionSchema = Schema.Struct({
  schema: Schema.Literal(SESSION_SCHEMA),
  authSessionId: Schema.String,
  environmentId: Schema.String,
  chatOrigin: Schema.String,
  credentialGeneration: Schema.Number,
  sessionId: Schema.optional(Schema.String),
  accessToken: Schema.String,
  gatewayLeaseId: Schema.String,
  accessTokenExpiresAtMs: Schema.Number,
  sessionExpiresAtMs: Schema.Number,
  dpopPrivateJwk: PersistedDpopJwkSchema,
});
type PersistedChatSession = typeof PersistedChatSessionSchema.Type;
const encodePersistedSession = Schema.encodeOption(
  Schema.fromJsonString(PersistedChatSessionSchema),
);
const decodePersistedSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedChatSessionSchema),
);

const ThreadSubscribeFrameSchema = Schema.Struct({
  type: Schema.Literal("subscribe"),
  threadId: Schema.String,
});
const encodeThreadSubscribeFrame = Schema.encodeOption(
  Schema.fromJsonString(ThreadSubscribeFrameSchema),
);

const ThreadMessageFrameSchema = Schema.Struct({
  type: Schema.Literal("message"),
  threadId: Schema.String,
  payload: Schema.String,
});
const encodeThreadMessageFrame = Schema.encodeOption(
  Schema.fromJsonString(ThreadMessageFrameSchema),
);

export class NativeChatSessionError extends Schema.TaggedError<NativeChatSessionError>()(
  "NativeChatSessionError",
  {
    reason: Schema.Literals([
      "duplicate-environment",
      "unknown-environment",
      "not-connected",
      "persist-failed",
      "wipe-failed",
      "signed-out",
      "scope-not-granted",
      "refused",
      "outage",
    ]),
    environmentId: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Number),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const env = this.environmentId === undefined ? "" : ` (${this.environmentId})`;
    const status = this.status === undefined ? "" : ` [HTTP ${this.status}]`;
    const detail = this.detail === undefined ? "" : `: ${this.detail}`;
    return `native chat session: ${this.reason}${env}${status}${detail}`;
  }
}

interface NativeChatSearchState {
  readonly query: string;
  readonly results: ReadonlyArray<NativeChatThreadSummary>;
  readonly failed?: boolean;
}

export type NativeChatState =
  | { readonly phase: "idle"; readonly wipeFailed?: boolean }
  | { readonly phase: "pairing"; readonly generation: number }
  | {
      readonly phase: "connected";
      readonly generation: number;
      readonly sessionId?: string;
      readonly activeThreads: ReadonlyArray<string>;
      readonly availableThreads: ReadonlyArray<NativeChatThreadSummary>;
      readonly threadsLoadFailed?: boolean;
      readonly threadsSnapshotTruncated?: boolean;
      readonly hasOlderThreads?: boolean;
      readonly olderThreadsCount?: number;
      readonly olderThreadsLoadFailed?: boolean;
      readonly search?: NativeChatSearchState;
    }
  | {
      readonly phase: "re-pairing";
      readonly generation: number;
      readonly activeThreads: ReadonlyArray<string>;
      readonly availableThreads: ReadonlyArray<NativeChatThreadSummary>;
      readonly threadsLoadFailed?: boolean;
      readonly threadsSnapshotTruncated?: boolean;
      readonly hasOlderThreads?: boolean;
      readonly olderThreadsCount?: number;
      readonly olderThreadsLoadFailed?: boolean;
      readonly search?: NativeChatSearchState;
    }
  | {
      readonly phase: "outage";
      readonly generation: number;
      readonly attempt: number;
      readonly retryInMs: number;
      readonly reason: string;
    }
  | {
      readonly phase: "needs-sign-in";
      readonly reason: "scope-not-granted" | "signed-out";
      readonly wipeFailed?: boolean;
    }
  | {
      readonly phase: "refused";
      readonly status?: number;
      readonly reason:
        | "unauthorized"
        | "forbidden"
        | "conflict"
        | "lease-revoked"
        | "unsupported-gateway";
      readonly wipeFailed?: boolean;
    };

export interface NativeChatEnvironmentSnapshot {
  readonly environmentId: string;
  readonly chatOrigin: string;
  readonly state: NativeChatState;
  readonly credentialGeneration: number;
}

interface ActiveCredential {
  readonly generation: number;
  readonly authSessionId: string;
  readonly sessionId: string | undefined;
  readonly accessToken: Redacted.Redacted<string>;
  readonly gatewayLeaseId: Redacted.Redacted<string>;
  readonly accessTokenExpiresAtMs: number;
  readonly sessionExpiresAtMs: number;
  readonly keyPair: DpopKeyPair;
}

type WsRpcWaitOutcome =
  | WsRpcExitFrame["outcome"]
  | { readonly _tag: "Closed" }
  | { readonly _tag: "Timeout" };

interface EnvironmentSlot {
  readonly target: EnvironmentChatTarget;
  readonly sessionPath: string;
  readonly swapLock: Semaphore.Semaphore;
  readonly rePairLock: Semaphore.Semaphore;
  readonly threadsRefreshLock: Semaphore.Semaphore;
  readonly stateRef: SubscriptionRef.SubscriptionRef<NativeChatState>;
  readonly activeThreads: Set<string>;
  readonly pendingRpcRequests: Map<string, Deferred.Deferred<WsRpcWaitOutcome>>;
  availableThreads: ReadonlyArray<NativeChatThreadSummary>;
  threadsLoadFailed: boolean;
  threadsSnapshotTruncated: boolean;
  olderSettledBefore: string | undefined;
  olderSettledCursor: NativeChatOlderSettledCursor | undefined;
  olderThreadsCount: number | undefined;
  olderThreadsLoadFailed: boolean;
  search: NativeChatSearchState | undefined;
  rpcSeq: number;
  searchSeq: number;
  threadsRetryAttempt: number;
  credentialGeneration: number;
  renewalFence: number;
  wipeEpoch: number;
  outageAttempt: number;
  lastObservedWallMs: number;
  activeCredential: Option.Option<ActiveCredential>;
  activeWs: Option.Option<{ readonly generation: number; readonly ws: NativeChatWebSocket }>;
  inFlightRenewal: Option.Option<Fiber.Fiber<unknown, unknown>>;
  inFlightSwap: Option.Option<Fiber.Fiber<unknown, unknown>>;
  inFlightConnect: Option.Option<Fiber.Fiber<unknown, unknown>>;
  schedulerFiber: Option.Option<Fiber.Fiber<unknown, unknown>>;
  expiryFiber: Option.Option<Fiber.Fiber<unknown, unknown>>;
  threadsRetryFiber: Option.Option<Fiber.Fiber<unknown, unknown>>;
  searchFamilyFiber: Option.Option<Fiber.Fiber<unknown, unknown>>;
  wsWatcherFiber: Option.Option<Fiber.Fiber<unknown, unknown>>;
  wsReaderFiber: Option.Option<Fiber.Fiber<unknown, unknown>>;
  staleRenewalsDiscarded: number;
  revokedSessions: Array<string>;
  wipeErrors: Array<string>;
}

export interface NativeChatSessionOptions {
  readonly auth: NativeChatPairingAuth;
  readonly transport: NativeChatTransportShape;
  readonly keystore: Keystore;
  readonly storageDir: string;
  readonly allowWithoutKeystore: boolean;
  readonly rePairLeadMs?: number;
  readonly renewLeadMs?: number;
  // Optional resolver when a server or caller exposes the active T3 client sessionId for explicit
  // post-swap revocation via POST /api/auth/clients/revoke authenticated with generation N+1.
  readonly resolveSessionId?: (
    target: EnvironmentChatTarget,
    accessToken: Redacted.Redacted<string>,
    keyPair: DpopKeyPair,
  ) => Effect.Effect<Option.Option<string>>;
  // Injectable clock for deterministic wall-clock jump tests (defaults to Clock.currentTimeMillis).
  readonly nowMs?: Effect.Effect<number>;
  // Injectable storage lock for deterministic concurrency tests (defaults to a fresh 1-permit Semaphore).
  readonly storageLock?: {
    readonly withPermits: (
      permits: number,
    ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  };
  // Optional diagnostic hooks (never receive secrets).
  readonly onStaleRenewalDiscarded?: (environmentId: string, staleGeneration: number) => void;
  readonly onSessionRevoked?: (environmentId: string, revokedSessionId: string) => void;
  readonly onCredentialWipeFailed?: (
    environmentId: string | undefined,
    filePath: string,
    detail: string,
  ) => void;
}

export interface NativeChatSessionDiagnostics {
  readonly credentialGeneration: number;
  readonly staleRenewalsDiscarded: number;
  readonly revokedSessions: ReadonlyArray<string>;
  readonly activeKeyDestroyed: boolean | undefined;
  readonly wipeErrors: ReadonlyArray<string>;
}

export interface ActiveChatGrant {
  readonly target: EnvironmentChatTarget;
  readonly accessToken: Redacted.Redacted<string>;
  readonly gatewayLeaseId: Redacted.Redacted<string>;
  readonly dpopKeyPair: DpopKeyPair;
  readonly generation: number;
}

export interface CredentialInvalidationEvent {
  readonly environmentId: string;
  readonly reason: "generation-changed" | "refused" | "disconnected" | "signed-out";
}

export interface NativeChatSessionShape {
  readonly registerEnvironment: (
    target: EnvironmentChatTarget,
  ) => Effect.Effect<void, NativeChatSessionError>;
  readonly connect: (
    target: EnvironmentChatTarget,
  ) => Effect.Effect<NativeChatEnvironmentSnapshot, NativeChatSessionError>;
  readonly silentRePair: (
    environmentId: string,
  ) => Effect.Effect<NativeChatEnvironmentSnapshot, NativeChatSessionError>;
  readonly renewAccessToken: (
    environmentId: string,
  ) => Effect.Effect<boolean, NativeChatSessionError>;
  // Refreshes the thread list for one or all currently connected Environments over DPoP transport.
  readonly refreshThreads: (environmentId?: string) => Effect.Effect<void>;
  // Loads the next bounded page (limit 50) of older settled threads over the active WS RPC.
  readonly loadOlderThreads: (environmentId: string) => Effect.Effect<void>;
  // Searches threads (local titles + WS RPC, limit 50); empty query clears search state.
  readonly searchThreads: (environmentId: string, query: string) => Effect.Effect<void>;
  readonly subscribeThread: (
    environmentId: string,
    threadId: string,
  ) => Effect.Effect<void, NativeChatSessionError>;
  readonly sendThreadMessage: (
    environmentId: string,
    threadId: string,
    payload: string,
  ) => Effect.Effect<void, NativeChatSessionError>;
  readonly disconnect: (
    environmentId: string,
    options?: { readonly removeIfWiped?: boolean },
  ) => Effect.Effect<void, NativeChatSessionError>;
  // True while any credential file (.chat.sealed or .chat.sealed.new) failed to wipe on disk.
  readonly hasPendingWipeFailures: Effect.Effect<boolean>;
  // Retries deleting any previously failed or fenced credential files on disk; returns true when clean.
  readonly retryPendingWipes: Effect.Effect<boolean>;
  readonly handleSystemWake: (environmentId: string) => Effect.Effect<void, NativeChatSessionError>;
  readonly handleSignOut: Effect.Effect<void>;
  readonly snapshot: (
    environmentId: string,
  ) => Effect.Effect<NativeChatEnvironmentSnapshot, NativeChatSessionError>;
  readonly listSnapshots: Effect.Effect<ReadonlyArray<NativeChatEnvironmentSnapshot>>;
  readonly changes: (
    environmentId: string,
  ) => Effect.Effect<Stream.Stream<NativeChatState>, NativeChatSessionError>;
  readonly diagnostics: (
    environmentId: string,
  ) => Effect.Effect<NativeChatSessionDiagnostics, NativeChatSessionError>;
  // Returns the currently active main-process DPoP grant for an Environment (never exposed to renderers).
  readonly getActiveGrant: (environmentId: string) => Effect.Effect<Option.Option<ActiveChatGrant>>;
  // Escalates an upstream 401/403/409 from the token-free HTTP/WS relay into the 0252 refusal wipe.
  readonly reportUpstreamRefusal: (
    environmentId: string,
    generation: number,
    status: 401 | 403 | 409,
  ) => Effect.Effect<void>;
  // Subscribes to generation swaps, 0252 refusals, disconnects, and sign-outs so relayed ports tear down immediately.
  readonly onCredentialsInvalidated: (
    listener: (event: CredentialInvalidationEvent) => void,
  ) => () => void;
}

export class NativeChatSession extends Context.Service<NativeChatSession, NativeChatSessionShape>()(
  "@lazurio/app-desktop/main/NativeChatSession",
) {}

type PairingAuthFailure = NativeChatPairingAuthError | SignedOutError | AuthUnreachableError;

type FailureClassification =
  | { readonly kind: "signed-out" }
  | { readonly kind: "scope-not-granted" }
  | {
      readonly kind: "hard-refusal";
      readonly status?: number;
      readonly reason: "unauthorized" | "forbidden" | "conflict" | "unsupported-gateway";
    }
  | { readonly kind: "retryable"; readonly detail: string };

const classifyHttpStatus = (status: number): FailureClassification => {
  if (status === 401) return { kind: "hard-refusal", status, reason: "unauthorized" };
  if (status === 403) return { kind: "hard-refusal", status, reason: "forbidden" };
  if (status === 409) return { kind: "hard-refusal", status, reason: "conflict" };
  return { kind: "retryable", detail: `HTTP ${status}` };
};

const classifyAuthFailure = (error: PairingAuthFailure): FailureClassification => {
  switch (error._tag) {
    case "SignedOutError":
      return { kind: "signed-out" };
    case "AuthUnreachableError":
      return { kind: "retryable", detail: error.message };
    case "NativeChatPairingAuthError":
      if (error.reason === "scope-not-granted") return { kind: "scope-not-granted" };
      if (error.reason === "unauthorized") {
        return {
          kind: "hard-refusal",
          ...(error.status === undefined ? {} : { status: error.status }),
          reason: "unauthorized",
        };
      }
      return { kind: "retryable", detail: error.message };
  }
};

const classifyTransportFailure = (error: NativeChatTransportError): FailureClassification => {
  if (error.reason === "unsupported-gateway") {
    return { kind: "hard-refusal", reason: "unsupported-gateway" };
  }
  if (error.reason === "http-status" || error.reason === "websocket-upgrade-refused") {
    return error.status === undefined
      ? { kind: "retryable", detail: error.message }
      : classifyHttpStatus(error.status);
  }
  if (error.reason === "invalid-target") {
    return { kind: "hard-refusal", reason: "conflict" };
  }
  return { kind: "retryable", detail: error.message };
};

const backoffDelayMs = (attempt: number): number => {
  const index = Math.max(0, Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1));
  return RETRY_BACKOFF_MS[index] ?? 120_000;
};

const sessionFilePath = (path: Path.Path, storageDir: string, environmentId: string): string =>
  path.join(storageDir, `${Base64Url.encode(environmentId)}.chat.sealed`);

export const make = Effect.fn("NativeChatSession.make")(function* (
  options: NativeChatSessionOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const managerScope = yield* Scope.Scope;
  const nowMs = options.nowMs ?? Clock.currentTimeMillis;
  const rePairLeadMs = options.rePairLeadMs ?? DEFAULT_REPAIR_LEAD_MS;
  const renewLeadMs = options.renewLeadMs ?? DEFAULT_RENEW_LEAD_MS;

  const backend = options.keystore.backend();
  const persists =
    options.keystore.available() &&
    (backend === undefined || !NO_KEYSTORE.has(backend) || options.allowWithoutKeystore);

  const slots = new Map<string, EnvironmentSlot>();
  const failedWipePaths = new Set<string>();
  const inFlightTempPaths = new Set<string>();
  const defaultLock = yield* Semaphore.make(1);
  const storageLock = options.storageLock ?? {
    withPermits: (permits: number) => defaultLock.withPermits(permits),
  };
  let pendingWipeAllCredentials = false;
  let wipeRetryFiber: Option.Option<Fiber.Fiber<unknown, unknown>> = Option.none();
  let wipeRetryAttempt = 0;
  let probeSeq = 0;
  let globalSignOutEpoch = 0;
  let signedOut = (yield* options.auth.state) === "signedOut";
  let schedulePendingWipeRetry: () => Effect.Effect<void> = () => Effect.void;
  const hasUnresolvedWipe = () => failedWipePaths.size > 0 || pendingWipeAllCredentials;

  const snapshotOf = (slot: EnvironmentSlot) =>
    SubscriptionRef.get(slot.stateRef).pipe(
      Effect.map((state): NativeChatEnvironmentSnapshot => ({
        environmentId: slot.target.environmentId,
        chatOrigin: slot.target.chatOrigin,
        state,
        credentialGeneration: slot.credentialGeneration,
      })),
    );

  const requireSlot = (environmentId: string) =>
    Effect.suspend(() => {
      const slot = slots.get(environmentId);
      return slot === undefined
        ? Effect.fail(new NativeChatSessionError({ reason: "unknown-environment", environmentId }))
        : Effect.succeed(slot);
    });

  const cancelFiber = (fiber: Option.Option<Fiber.Fiber<unknown, unknown>>) =>
    Effect.suspend(() =>
      Option.isSome(fiber) && Fiber.getCurrent() !== fiber.value
        ? Fiber.interrupt(fiber.value).pipe(Effect.ignore)
        : Effect.void,
    );

  const cancelFiberNonBlocking = (fiber: Option.Option<Fiber.Fiber<unknown, unknown>>) =>
    Effect.suspend(() =>
      Option.isSome(fiber) && Fiber.getCurrent() !== fiber.value
        ? Fiber.interrupt(fiber.value).pipe(Effect.forkIn(managerScope), Effect.asVoid)
        : Effect.void,
    );

  const failPendingRpcRequests = (slot: EnvironmentSlot) =>
    Effect.suspend(() => {
      const pending = [...slot.pendingRpcRequests.values()];
      slot.pendingRpcRequests.clear();
      return Effect.forEach(pending, (deferred) => Deferred.succeed(deferred, { _tag: "Closed" }), {
        discard: true,
      });
    });

  const buildThreadProjectionFields = (slot: EnvironmentSlot) => ({
    availableThreads: [...slot.availableThreads],
    ...(slot.threadsLoadFailed ? { threadsLoadFailed: true } : {}),
    ...(slot.threadsSnapshotTruncated ? { threadsSnapshotTruncated: true } : {}),
    ...(slot.olderSettledCursor !== undefined ? { hasOlderThreads: true } : {}),
    ...(slot.olderSettledCursor !== undefined && slot.olderThreadsCount !== undefined
      ? { olderThreadsCount: slot.olderThreadsCount }
      : {}),
    ...(slot.olderThreadsLoadFailed ? { olderThreadsLoadFailed: true } : {}),
    ...(slot.search === undefined
      ? {}
      : {
          search: {
            query: slot.search.query,
            results: [...slot.search.results],
            ...(slot.search.failed === true ? { failed: true } : {}),
          },
        }),
  });

  const syncConnectedState = Effect.fn("NativeChatSession.syncConnectedState")(function* (
    slot: EnvironmentSlot,
  ) {
    const current = yield* SubscriptionRef.get(slot.stateRef);
    if (current.phase === "connected") {
      yield* SubscriptionRef.set(slot.stateRef, {
        phase: "connected",
        generation: current.generation,
        ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
        activeThreads: [...slot.activeThreads],
        ...buildThreadProjectionFields(slot),
      });
    } else if (current.phase === "re-pairing") {
      yield* SubscriptionRef.set(slot.stateRef, {
        phase: "re-pairing",
        generation: current.generation,
        activeThreads: [...slot.activeThreads],
        ...buildThreadProjectionFields(slot),
      });
    }
  });

  const mergeThreadEntries = (
    primary: ReadonlyArray<NativeChatThreadSummary>,
    secondary: ReadonlyArray<NativeChatThreadSummary>,
  ): ReadonlyArray<NativeChatThreadSummary> => {
    const merged: Array<NativeChatThreadSummary> = [];
    const seen = new Set<string>();
    for (const entry of primary) {
      if (seen.has(entry.threadId)) continue;
      seen.add(entry.threadId);
      merged.push(entry);
    }
    for (const entry of secondary) {
      if (seen.has(entry.threadId)) continue;
      seen.add(entry.threadId);
      merged.push(entry);
    }
    return merged;
  };

  const closeActiveWs = Effect.fn("NativeChatSession.closeActiveWs")(function* (
    slot: EnvironmentSlot,
    code = 1000,
    reason = "",
  ) {
    const watcher = slot.wsWatcherFiber;
    slot.wsWatcherFiber = Option.none();
    yield* cancelFiber(watcher);
    const reader = slot.wsReaderFiber;
    slot.wsReaderFiber = Option.none();
    yield* cancelFiber(reader);
    yield* failPendingRpcRequests(slot);
    const current = slot.activeWs;
    slot.activeWs = Option.none();
    if (Option.isSome(current)) {
      yield* current.value.ws.close(code, reason);
    }
  });

  const persistCredential = Effect.fn("NativeChatSession.persistCredential")(function* (
    slot: EnvironmentSlot,
    credential: ActiveCredential,
  ) {
    if (!persists) return;
    const privateJwk = yield* credential.keyPair.exportPrivateJwk().pipe(
      Effect.mapError(
        (error) =>
          new NativeChatSessionError({
            reason: "persist-failed",
            environmentId: slot.target.environmentId,
            detail: error.message,
          }),
      ),
    );
    const encoded = encodePersistedSession({
      schema: SESSION_SCHEMA,
      authSessionId: credential.authSessionId,
      environmentId: slot.target.environmentId,
      chatOrigin: slot.target.chatOrigin,
      credentialGeneration: credential.generation,
      ...(credential.sessionId === undefined ? {} : { sessionId: credential.sessionId }),
      accessToken: Redacted.value(credential.accessToken),
      gatewayLeaseId: Redacted.value(credential.gatewayLeaseId),
      accessTokenExpiresAtMs: credential.accessTokenExpiresAtMs,
      sessionExpiresAtMs: credential.sessionExpiresAtMs,
      dpopPrivateJwk: privateJwk,
    });
    if (Option.isNone(encoded)) {
      return yield* new NativeChatSessionError({
        reason: "persist-failed",
        environmentId: slot.target.environmentId,
        detail: "failed to encode Chat session record",
      });
    }
    const sealed = yield* Effect.try({
      try: () => options.keystore.seal(encoded.value),
      catch: () =>
        new NativeChatSessionError({
          reason: "persist-failed",
          environmentId: slot.target.environmentId,
          detail: "keystore failed to seal Chat credential",
        }),
    });
    const tempPath = `${slot.sessionPath}.new`;
    yield* storageLock.withPermits(1)(
      Effect.sync(() => {
        inFlightTempPaths.add(tempPath);
      }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* fileSystem.makeDirectory(path.dirname(slot.sessionPath), {
              recursive: true,
              mode: 0o700,
            });
            yield* fileSystem.remove(tempPath, { force: true });
            yield* fileSystem.writeFile(tempPath, sealed, { mode: 0o600 });
            yield* fileSystem.rename(tempPath, slot.sessionPath);
            yield* fileSystem
              .remove(`${slot.sessionPath}.revoked`, { force: true })
              .pipe(Effect.ignore);
            failedWipePaths.delete(slot.sessionPath);
            failedWipePaths.delete(tempPath);
          }),
        ),
        Effect.tapError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
        Effect.ensuring(
          Effect.sync(() => {
            inFlightTempPaths.delete(tempPath);
          }),
        ),
        Effect.mapError(
          () =>
            new NativeChatSessionError({
              reason: "persist-failed",
              environmentId: slot.target.environmentId,
              detail: "atomic write of sealed Chat credential failed",
            }),
        ),
      ),
    );
  });

  const revokedFencePath = (filePath: string): string => `${filePath}.revoked`;

  const isStorageWritable = Effect.fn("NativeChatSession.isStorageWritable")(function* () {
    probeSeq += 1;
    const probePath = path.join(options.storageDir, `.chat.writable.${probeSeq}`);
    const wrote = yield* fileSystem
      .writeFile(probePath, new Uint8Array(0), { mode: 0o600 })
      .pipe(Effect.result);
    if (wrote._tag === "Failure") return false;
    const removed = yield* fileSystem.remove(probePath, { force: true }).pipe(Effect.result);
    return removed._tag === "Success";
  });

  const removePersistedFile = Effect.fn("NativeChatSession.removePersistedFile")(function* (
    filePath: string,
    environmentId: string | undefined,
  ) {
    const existsBefore = yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => true));
    if (!existsBefore) {
      failedWipePaths.delete(filePath);
      if (filePath.endsWith(".chat.sealed")) {
        yield* fileSystem.remove(revokedFencePath(filePath), { force: true }).pipe(Effect.ignore);
      }
      return Option.none<string>();
    }
    // Write-ahead .revoked fence BEFORE removing so any crash or interruption mid-wipe still
    // leaves a persistent fail-closed fence on disk across restart.
    if (filePath.endsWith(".chat.sealed")) {
      yield* fileSystem
        .writeFile(revokedFencePath(filePath), new TextEncoder().encode("revoked\n"), {
          mode: 0o600,
        })
        .pipe(Effect.ignore);
    }
    const removed = yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.result);
    if (removed._tag === "Success") {
      const stillExists = yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => true));
      if (!stillExists) {
        failedWipePaths.delete(filePath);
        if (filePath.endsWith(".chat.sealed")) {
          yield* fileSystem.remove(revokedFencePath(filePath), { force: true }).pipe(Effect.ignore);
        }
        return Option.none<string>();
      }
    }
    // Deletion failed: also attempt empty-byte overwrite so ciphertext is destroyed if writable.
    yield* fileSystem.writeFile(filePath, new Uint8Array(0), { mode: 0o600 }).pipe(Effect.ignore);
    failedWipePaths.add(filePath);
    yield* schedulePendingWipeRetry();
    const detail =
      removed._tag === "Failure"
        ? `failed to remove sealed Chat credential: ${String(removed.failure)}`
        : "sealed Chat credential remained on disk after remove";
    options.onCredentialWipeFailed?.(environmentId, filePath, detail);
    return Option.some(detail);
  });

  const wipeAllPersistedCredentials = Effect.fn("NativeChatSession.wipeAllPersistedCredentials")(
    function* () {
      yield* storageLock.withPermits(1)(
        Effect.gen(function* () {
          const dirExists = yield* fileSystem.exists(options.storageDir).pipe(Effect.result);
          if (dirExists._tag === "Failure") {
            pendingWipeAllCredentials = true;
            failedWipePaths.add(options.storageDir);
            yield* schedulePendingWipeRetry();
            options.onCredentialWipeFailed?.(
              undefined,
              options.storageDir,
              `failed to check Chat credential directory: ${String(dirExists.failure)}`,
            );
            return;
          }
          if (!dirExists.success) {
            failedWipePaths.delete(options.storageDir);
            pendingWipeAllCredentials = false;
            return;
          }
          const entries = yield* fileSystem.readDirectory(options.storageDir).pipe(Effect.result);
          if (entries._tag === "Failure") {
            pendingWipeAllCredentials = true;
            failedWipePaths.add(options.storageDir);
            yield* schedulePendingWipeRetry();
            options.onCredentialWipeFailed?.(
              undefined,
              options.storageDir,
              `failed to scan Chat credential directory: ${String(entries.failure)}`,
            );
            return;
          }
          failedWipePaths.delete(options.storageDir);
          for (const entry of entries.success) {
            if (!entry.endsWith(".chat.sealed") && !entry.endsWith(".chat.sealed.new")) continue;
            const filePath = path.join(options.storageDir, entry);
            if (inFlightTempPaths.has(filePath)) continue;
            const wipeError = yield* removePersistedFile(filePath, undefined);
            if (Option.isSome(wipeError)) {
              for (const slot of slots.values()) {
                if (slot.sessionPath === filePath || `${slot.sessionPath}.new` === filePath) {
                  slot.wipeErrors.push(wipeError.value);
                }
              }
            }
          }
          pendingWipeAllCredentials = false;
        }),
      );
    },
  );

  const loadPersistedCredential = Effect.fn("NativeChatSession.loadPersistedCredential")(function* (
    slot: EnvironmentSlot,
  ) {
    if (!persists || failedWipePaths.has(slot.sessionPath)) return Option.none<ActiveCredential>();
    const currentAuthSessionId = yield* options.auth.sessionId;
    if (Option.isNone(currentAuthSessionId)) return Option.none<ActiveCredential>();
    const fencePath = revokedFencePath(slot.sessionPath);
    const hasRevokedFence = yield* fileSystem
      .exists(fencePath)
      .pipe(Effect.orElseSucceed(() => true));
    if (hasRevokedFence) {
      // Fail closed across restarts: attempt delayed cleanup, never restore a fenced file.
      const removed = yield* fileSystem
        .remove(slot.sessionPath, { force: true })
        .pipe(Effect.result);
      if (removed._tag === "Success") {
        const stillExists = yield* fileSystem
          .exists(slot.sessionPath)
          .pipe(Effect.orElseSucceed(() => true));
        if (!stillExists) {
          yield* fileSystem.remove(fencePath, { force: true }).pipe(Effect.ignore);
        }
      }
      return Option.none<ActiveCredential>();
    }
    const exists = yield* fileSystem
      .exists(slot.sessionPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists) return Option.none<ActiveCredential>();
    // Fail closed if storageDir is currently read-only (cannot enforce future wipes or fences).
    if (!(yield* isStorageWritable())) {
      return Option.none<ActiveCredential>();
    }
    const decoded = yield* fileSystem.readFile(slot.sessionPath).pipe(
      Effect.flatMap((sealed) =>
        Effect.try({ try: () => options.keystore.open(sealed), catch: () => "unreadable" }),
      ),
      Effect.map(decodePersistedSession),
      Effect.orElseSucceed(() => Option.none<PersistedChatSession>()),
    );
    if (
      Option.isNone(decoded) ||
      decoded.value.environmentId !== slot.target.environmentId ||
      decoded.value.chatOrigin !== slot.target.chatOrigin ||
      !Number.isSafeInteger(decoded.value.credentialGeneration) ||
      decoded.value.credentialGeneration <= 0 ||
      !Number.isFinite(decoded.value.accessTokenExpiresAtMs) ||
      !Number.isFinite(decoded.value.sessionExpiresAtMs)
    ) {
      return Option.none<ActiveCredential>();
    }
    if (decoded.value.authSessionId !== currentAuthSessionId.value) {
      // Bound to an older Auth sign-in session (e.g. sign-out happened on a read-only FS).
      yield* removePersistedFile(slot.sessionPath, slot.target.environmentId).pipe(Effect.asVoid);
      return Option.none<ActiveCredential>();
    }
    const keyPair = yield* importDpopKeyPair(decoded.value.dpopPrivateJwk).pipe(Effect.option);
    if (Option.isNone(keyPair)) return Option.none<ActiveCredential>();
    return Option.some<ActiveCredential>({
      generation: decoded.value.credentialGeneration,
      authSessionId: decoded.value.authSessionId,
      sessionId: decoded.value.sessionId,
      accessToken: Redacted.make(decoded.value.accessToken, { label: "chatAccessToken" }),
      gatewayLeaseId: Redacted.make(decoded.value.gatewayLeaseId, { label: "gatewayLeaseId" }),
      accessTokenExpiresAtMs: decoded.value.accessTokenExpiresAtMs,
      sessionExpiresAtMs: decoded.value.sessionExpiresAtMs,
      keyPair: keyPair.value,
    });
  });

  const markWipeFailedState = (state: NativeChatState): NativeChatState => {
    switch (state.phase) {
      case "idle":
      case "needs-sign-in":
      case "refused":
        return { ...state, wipeFailed: true };
      default:
        return state;
    }
  };

  type WipePreserve = "none" | "renewal" | "connect" | "swap" | "swap-and-connect";

  const invalidationListeners = new Set<(event: CredentialInvalidationEvent) => void>();
  const notifyInvalidated = (
    environmentId: string,
    reason: CredentialInvalidationEvent["reason"],
  ) => {
    for (const listener of Array.from(invalidationListeners)) {
      try {
        listener({ environmentId, reason });
      } catch {
        // Observer errors must never interrupt session teardown.
      }
    }
  };

  // Tears down WS, cancels timers & in-flight ops, wipes disk & destroys key material in memory.
  const wipeSlotCredentials = Effect.fn("NativeChatSession.wipeSlotCredentials")(function* (
    slot: EnvironmentSlot,
    nextState: NativeChatState,
    onCleanWipe?: () => void,
    preserve: WipePreserve = "none",
  ) {
    slot.wipeEpoch += 1;
    slot.renewalFence += 1;
    slot.outageAttempt = 0;
    const invalidationReason: CredentialInvalidationEvent["reason"] =
      nextState.phase === "refused"
        ? "refused"
        : nextState.phase === "needs-sign-in"
          ? "signed-out"
          : "disconnected";
    notifyInvalidated(slot.target.environmentId, invalidationReason);

    const preserveRenewal = preserve === "renewal";
    const preserveSwap = preserve === "swap" || preserve === "swap-and-connect";
    const preserveConnect = preserve === "connect" || preserve === "swap-and-connect";

    const renewal = preserveRenewal ? Option.none() : slot.inFlightRenewal;
    if (!preserveRenewal) slot.inFlightRenewal = Option.none();
    const swap = preserveSwap ? Option.none() : slot.inFlightSwap;
    if (!preserveSwap) slot.inFlightSwap = Option.none();
    const inFlightConnect = preserveConnect ? Option.none() : slot.inFlightConnect;
    if (!preserveConnect) slot.inFlightConnect = Option.none();
    const scheduler = slot.schedulerFiber;
    slot.schedulerFiber = Option.none();
    const expiry = slot.expiryFiber;
    slot.expiryFiber = Option.none();
    const threadsRetry = slot.threadsRetryFiber;
    slot.threadsRetryFiber = Option.none();
    const searchFamily = slot.searchFamilyFiber;
    slot.searchFamilyFiber = Option.none();

    yield* cancelFiber(scheduler);
    yield* cancelFiber(expiry);
    yield* cancelFiber(threadsRetry);
    yield* cancelFiberNonBlocking(searchFamily);
    yield* cancelFiberNonBlocking(renewal);
    yield* cancelFiberNonBlocking(swap);
    yield* cancelFiberNonBlocking(inFlightConnect);
    yield* closeActiveWs(slot, 1000, "session cleared");

    return yield* slot.swapLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const previous = slot.activeCredential;
          slot.activeCredential = Option.none();
          slot.availableThreads = [];
          slot.threadsLoadFailed = false;
          slot.threadsSnapshotTruncated = false;
          slot.olderSettledBefore = undefined;
          slot.olderSettledCursor = undefined;
          slot.olderThreadsCount = undefined;
          slot.olderThreadsLoadFailed = false;
          slot.search = undefined;
          slot.threadsRetryAttempt = 0;
          if (Option.isSome(previous)) {
            previous.value.keyPair.destroy();
          }
          const primaryWipeError = yield* removePersistedFile(
            slot.sessionPath,
            slot.target.environmentId,
          );
          const tempWipeError = yield* removePersistedFile(
            `${slot.sessionPath}.new`,
            slot.target.environmentId,
          );
          const wipeError = Option.orElse(primaryWipeError, () => tempWipeError);
          if (Option.isSome(primaryWipeError)) {
            slot.wipeErrors.push(primaryWipeError.value);
          }
          if (Option.isSome(tempWipeError)) {
            slot.wipeErrors.push(tempWipeError.value);
          }
          yield* SubscriptionRef.set(
            slot.stateRef,
            Option.isSome(wipeError) ? markWipeFailedState(nextState) : nextState,
          );
          if (Option.isNone(wipeError)) {
            onCleanWipe?.();
          }
          return wipeError;
        }),
      ),
    );
  });

  // Independently enforces the <8h session ceiling even across prolonged outages or persist errors.
  const expireActiveCredential = Effect.fn("NativeChatSession.expireActiveCredential")(function* (
    slot: EnvironmentSlot,
    expectedGeneration: number,
  ) {
    let shouldClearWs = false;
    yield* slot.swapLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (
            Option.isNone(slot.activeCredential) ||
            slot.activeCredential.value.generation !== expectedGeneration
          ) {
            return;
          }
          const expired = slot.activeCredential.value;
          slot.activeCredential = Option.none();
          slot.renewalFence += 1;
          expired.keyPair.destroy();
          shouldClearWs = true;
          const wipeError = yield* removePersistedFile(slot.sessionPath, slot.target.environmentId);
          if (Option.isSome(wipeError)) {
            slot.wipeErrors.push(wipeError.value);
          }
        }),
      ),
    );
    if (shouldClearWs) {
      const renewal = slot.inFlightRenewal;
      slot.inFlightRenewal = Option.none();
      yield* cancelFiberNonBlocking(renewal);
      yield* closeActiveWs(slot, 1000, "session expired");
    }
  });

  const armSessionExpiryEnforcer = Effect.fn("NativeChatSession.armSessionExpiryEnforcer")(
    function* (slot: EnvironmentSlot, credential: ActiveCredential) {
      const previous = slot.expiryFiber;
      slot.expiryFiber = Option.none();
      yield* cancelFiber(previous);
      const currentMs = yield* nowMs;
      const delayMs = Math.min(
        Math.max(0, credential.sessionExpiresAtMs - currentMs),
        MAX_CHAT_SESSION_TTL_MS,
      );
      const expectedGeneration = credential.generation;
      let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
      const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (Option.isSome(slot.expiryFiber) && slot.expiryFiber.value === selfFiber) {
              slot.expiryFiber = Option.none();
            }
            return expireActiveCredential(slot, expectedGeneration);
          }),
        ),
        Effect.forkIn(managerScope),
      );
      selfFiber = fiber;
      slot.expiryFiber = Option.some(fiber);
    },
  );

  // T3 forbids revoking the currently authenticated session (`current_session_revoke_not_allowed`),
  // so revocation authenticates with `authenticator` (generation N+1) and revokes `superseded`.
  const revokeSuperseded = Effect.fn("NativeChatSession.revokeSuperseded")(function* (
    slot: EnvironmentSlot,
    superseded: ActiveCredential,
    authenticator: ActiveCredential | undefined,
  ) {
    const sessionId = superseded.sessionId;
    if (sessionId === undefined || authenticator === undefined) {
      superseded.keyPair.destroy();
      return;
    }
    let revoked = false;
    yield* options.transport
      .revokeClientSession(
        slot.target,
        sessionId,
        authenticator.keyPair,
        authenticator.accessToken,
        authenticator.gatewayLeaseId,
      )
      .pipe(
        Effect.tap((wasRevoked) =>
          Effect.sync(() => {
            if (wasRevoked) {
              revoked = true;
              slot.revokedSessions.push(sessionId);
            }
          }),
        ),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            superseded.keyPair.destroy();
            if (revoked) {
              options.onSessionRevoked?.(slot.target.environmentId, sessionId);
            }
          }),
        ),
      );
  });

  const resubscribeThreads = Effect.fn("NativeChatSession.resubscribeThreads")(function* (
    slot: EnvironmentSlot,
    ws: NativeChatWebSocket,
  ) {
    for (const threadId of slot.activeThreads) {
      const encoded = encodeThreadSubscribeFrame({ type: "subscribe", threadId });
      if (Option.isSome(encoded)) {
        yield* ws.send(encoded.value);
      }
    }
  });

  const scheduleNextMaintenance: (slot: EnvironmentSlot) => Effect.Effect<void> = Effect.fn(
    "NativeChatSession.scheduleNextMaintenance",
  )(function* (slot: EnvironmentSlot) {
    const previousScheduler = slot.schedulerFiber;
    slot.schedulerFiber = Option.none();
    yield* cancelFiber(previousScheduler);

    if (Option.isNone(slot.activeCredential)) return;
    const credential = slot.activeCredential.value;
    const currentMs = yield* nowMs;
    // Detect backward wall-clock jump or unbounded remaining time: re-pair immediately.
    if (
      currentMs < slot.lastObservedWallMs - CLOCK_BACKWARD_TOLERANCE_MS ||
      credential.sessionExpiresAtMs - currentMs > MAX_CHAT_SESSION_TTL_MS + CLOCK_SKEW_MS
    ) {
      const fiber = yield* performSilentRePair(slot, true).pipe(
        Effect.ignore,
        Effect.forkIn(managerScope),
      );
      slot.schedulerFiber = Option.none();
      void fiber;
      return;
    }
    slot.lastObservedWallMs = Math.max(slot.lastObservedWallMs, currentMs);

    const msUntilRePair = Math.max(0, credential.sessionExpiresAtMs - rePairLeadMs - currentMs);
    const msUntilRenew = Math.max(0, credential.accessTokenExpiresAtMs - renewLeadMs - currentMs);
    const maxWaitMs = Math.max(0, MAX_CHAT_SESSION_TTL_MS - rePairLeadMs);
    const needsRePairFirst = msUntilRePair <= msUntilRenew;
    const delayMs = Math.min(needsRePairFirst ? msUntilRePair : msUntilRenew, maxWaitMs);
    const generationAtSchedule = credential.generation;

    let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (Option.isSome(slot.schedulerFiber) && slot.schedulerFiber.value === selfFiber) {
            slot.schedulerFiber = Option.none();
          }
          if (
            Option.isNone(slot.activeCredential) ||
            slot.activeCredential.value.generation !== generationAtSchedule
          ) {
            return Effect.void;
          }
          return needsRePairFirst
            ? performSilentRePair(slot, true).pipe(Effect.ignore)
            : performAccessTokenRenewal(slot).pipe(Effect.ignore);
        }),
      ),
      Effect.forkIn(managerScope),
    );
    selfFiber = fiber;
    slot.schedulerFiber = Option.some(fiber);
  });

  const scheduleOutageRetry: (slot: EnvironmentSlot, detail: string) => Effect.Effect<number> =
    Effect.fn("NativeChatSession.scheduleOutageRetry")(function* (
      slot: EnvironmentSlot,
      detail: string,
    ) {
      slot.outageAttempt += 1;
      const retryInMs = backoffDelayMs(slot.outageAttempt);
      yield* SubscriptionRef.set(slot.stateRef, {
        phase: "outage",
        generation: slot.credentialGeneration,
        attempt: slot.outageAttempt,
        retryInMs,
        reason: detail,
      });
      const previousScheduler = slot.schedulerFiber;
      slot.schedulerFiber = Option.none();
      yield* cancelFiber(previousScheduler);
      const epochAtSchedule = slot.wipeEpoch;
      const signOutEpochAtSchedule = globalSignOutEpoch;
      let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
      const fiber = yield* Effect.sleep(Duration.millis(retryInMs)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (Option.isSome(slot.schedulerFiber) && slot.schedulerFiber.value === selfFiber) {
              slot.schedulerFiber = Option.none();
            }
            if (
              signedOut ||
              slot.wipeEpoch !== epochAtSchedule ||
              globalSignOutEpoch !== signOutEpochAtSchedule
            ) {
              return Effect.void;
            }
            return Effect.gen(function* () {
              if (Option.isSome(slot.activeCredential)) {
                const currentMs = yield* nowMs;
                if (currentMs >= slot.activeCredential.value.sessionExpiresAtMs) {
                  yield* expireActiveCredential(slot, slot.activeCredential.value.generation);
                }
              }
              yield* performSilentRePair(slot, true).pipe(Effect.ignore);
            });
          }),
        ),
        Effect.forkIn(managerScope),
      );
      selfFiber = fiber;
      slot.schedulerFiber = Option.some(fiber);
      return retryInMs;
    });

  // Preserves bounded retry and the <8h rotation deadline when a scheduled sealed write fails.
  const scheduleBoundedMaintenanceRetry = Effect.fn(
    "NativeChatSession.scheduleBoundedMaintenanceRetry",
  )(function* (slot: EnvironmentSlot, targetAction: "renew" | "re-pair") {
    if (Option.isNone(slot.activeCredential) || signedOut) return;
    const credential = slot.activeCredential.value;
    const currentMs = yield* nowMs;
    const msUntilExpiry = Math.max(0, credential.sessionExpiresAtMs - currentMs);
    if (msUntilExpiry === 0) {
      yield* expireActiveCredential(slot, credential.generation);
      return;
    }
    slot.outageAttempt += 1;
    const backoffMs = backoffDelayMs(slot.outageAttempt);
    const msUntilRePair = Math.max(0, credential.sessionExpiresAtMs - rePairLeadMs - currentMs);
    const runRePair = targetAction === "re-pair" || msUntilRePair <= backoffMs;
    const delayMs = runRePair
      ? Math.min(backoffMs, msUntilExpiry)
      : Math.min(backoffMs, msUntilRePair);
    const previousScheduler = slot.schedulerFiber;
    slot.schedulerFiber = Option.none();
    yield* cancelFiber(previousScheduler);
    const generationAtSchedule = credential.generation;
    const epochAtSchedule = slot.wipeEpoch;
    const signOutEpochAtSchedule = globalSignOutEpoch;
    let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (Option.isSome(slot.schedulerFiber) && slot.schedulerFiber.value === selfFiber) {
            slot.schedulerFiber = Option.none();
          }
          if (
            signedOut ||
            slot.wipeEpoch !== epochAtSchedule ||
            globalSignOutEpoch !== signOutEpochAtSchedule ||
            Option.isNone(slot.activeCredential) ||
            slot.activeCredential.value.generation !== generationAtSchedule
          ) {
            return Effect.void;
          }
          return runRePair
            ? performSilentRePair(slot, true).pipe(Effect.ignore)
            : performAccessTokenRenewal(slot).pipe(Effect.ignore);
        }),
      ),
      Effect.forkIn(managerScope),
    );
    selfFiber = fiber;
    slot.schedulerFiber = Option.some(fiber);
  });

  const applyClassification = Effect.fn("NativeChatSession.applyClassification")(function* (
    slot: EnvironmentSlot,
    classification: FailureClassification,
    scheduleRetry: boolean,
    preserve: WipePreserve = "none",
  ) {
    switch (classification.kind) {
      case "signed-out":
        yield* wipeSlotCredentials(
          slot,
          { phase: "needs-sign-in", reason: "signed-out" },
          undefined,
          preserve,
        );
        return yield* new NativeChatSessionError({
          reason: "signed-out",
          environmentId: slot.target.environmentId,
        });
      case "scope-not-granted":
        yield* wipeSlotCredentials(
          slot,
          { phase: "needs-sign-in", reason: "scope-not-granted" },
          undefined,
          preserve,
        );
        return yield* new NativeChatSessionError({
          reason: "scope-not-granted",
          environmentId: slot.target.environmentId,
        });
      case "hard-refusal":
        yield* wipeSlotCredentials(
          slot,
          {
            phase: "refused",
            ...(classification.status === undefined ? {} : { status: classification.status }),
            reason: classification.reason,
          },
          undefined,
          preserve,
        );
        return yield* new NativeChatSessionError({
          reason: "refused",
          environmentId: slot.target.environmentId,
          ...(classification.status === undefined ? {} : { status: classification.status }),
          detail: classification.reason,
        });
      case "retryable":
        if (scheduleRetry) {
          yield* scheduleOutageRetry(slot, classification.detail);
        } else {
          slot.outageAttempt += 1;
          yield* SubscriptionRef.set(slot.stateRef, {
            phase: "outage",
            generation: slot.credentialGeneration,
            attempt: slot.outageAttempt,
            retryInMs: backoffDelayMs(slot.outageAttempt),
            reason: classification.detail,
          });
        }
        return yield* new NativeChatSessionError({
          reason: "outage",
          environmentId: slot.target.environmentId,
          detail: classification.detail,
        });
    }
  });

  let scheduleThreadsRetry: (slot: EnvironmentSlot) => Effect.Effect<void> = () => Effect.void;

  const sendWsRpc = Effect.fn("NativeChatSession.sendWsRpc")(function* (
    slot: EnvironmentSlot,
    requestId: string,
    encodedRequest: string,
    ws: NativeChatWebSocket,
    timeout: Duration.Duration = WS_RPC_TIMEOUT,
  ) {
    const deferred = yield* Deferred.make<WsRpcWaitOutcome>();
    slot.pendingRpcRequests.set(requestId, deferred);
    return yield* Effect.gen(function* () {
      const sendResult = yield* ws.send(encodedRequest).pipe(Effect.result);
      if (sendResult._tag === "Failure") {
        return { _tag: "Closed" } satisfies WsRpcWaitOutcome;
      }
      return yield* Deferred.await(deferred);
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.succeed({ _tag: "Timeout" } satisfies WsRpcWaitOutcome),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (slot.pendingRpcRequests.get(requestId) === deferred) {
            slot.pendingRpcRequests.delete(requestId);
          }
        }),
      ),
    );
  });

  // Fetches one bounded page (limit 50) of older settled threads over the active WS RPC.
  // Caller must hold `slot.threadsRefreshLock`.
  const loadOlderSlotThreadsLocked: (
    slot: EnvironmentSlot,
    preserve: WipePreserve,
    scheduleRetryOnOutage: boolean,
  ) => Effect.Effect<void, NativeChatSessionError> = Effect.fn(
    "NativeChatSession.loadOlderSlotThreadsLocked",
  )(function* (slot: EnvironmentSlot, preserve: WipePreserve, scheduleRetryOnOutage: boolean) {
    if (
      signedOut ||
      Option.isNone(slot.activeCredential) ||
      Option.isNone(slot.activeWs) ||
      slot.olderSettledCursor === undefined
    ) {
      return;
    }
    const credential = slot.activeCredential.value;
    const ws = slot.activeWs.value.ws;
    const cursor = slot.olderSettledCursor;
    const startedSignOutEpoch = globalSignOutEpoch;
    const startedWipeEpoch = slot.wipeEpoch;
    const isFenced = () =>
      signedOut ||
      globalSignOutEpoch !== startedSignOutEpoch ||
      slot.wipeEpoch !== startedWipeEpoch ||
      Option.isNone(slot.activeCredential) ||
      slot.activeCredential.value !== credential;

    slot.rpcSeq += 1;
    const requestId = `older-${slot.rpcSeq}`;
    const encoded = encodeOlderSettledThreadsRpcRequest(requestId, cursor, WS_RPC_PAGE_LIMIT);
    if (Option.isNone(encoded)) return;

    const outcome = yield* sendWsRpc(slot, requestId, encoded.value, ws);
    if (isFenced()) return;

    if (outcome._tag === "Failure" && outcome.authStatus !== undefined) {
      return yield* applyClassification(
        slot,
        classifyHttpStatus(outcome.authStatus),
        scheduleRetryOnOutage,
        preserve,
      );
    }

    if (outcome._tag === "Success") {
      const page = parseOlderSettledThreadsPage(outcome.value, WS_RPC_PAGE_LIMIT);
      if (Option.isSome(page)) {
        let nextCursor = page.value.nextCursor;
        let remainingCount = page.value.remainingCount;
        // Per T3 contract, `limit > 0` returns `counts: []`; issue a `limit: 0` read after a full page.
        if (page.value.needsCountRead && nextCursor !== undefined) {
          slot.rpcSeq += 1;
          const countRequestId = `older-count-${slot.rpcSeq}`;
          const countEncoded = encodeOlderSettledThreadsRpcRequest(countRequestId, nextCursor, 0);
          if (Option.isSome(countEncoded)) {
            const countOutcome = yield* sendWsRpc(slot, countRequestId, countEncoded.value, ws);
            if (isFenced()) return;
            if (countOutcome._tag === "Failure" && countOutcome.authStatus !== undefined) {
              return yield* applyClassification(
                slot,
                classifyHttpStatus(countOutcome.authStatus),
                scheduleRetryOnOutage,
                preserve,
              );
            }
            if (countOutcome._tag === "Success") {
              const parsedCount = parseOlderSettledThreadsCount(countOutcome.value);
              if (Option.isSome(parsedCount)) {
                if (parsedCount.value <= 0) {
                  nextCursor = undefined;
                  remainingCount = undefined;
                } else {
                  remainingCount = parsedCount.value;
                }
              }
            }
          }
        }
        yield* slot.swapLock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (isFenced()) return;
              slot.availableThreads = mergeThreadEntries(slot.availableThreads, page.value.threads);
              slot.olderSettledCursor = nextCursor;
              slot.olderThreadsCount = nextCursor !== undefined ? remainingCount : undefined;
              slot.olderThreadsLoadFailed = false;
              yield* syncConnectedState(slot);
            }),
          ),
        );
        return;
      }
    }

    yield* slot.swapLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (isFenced()) return;
          slot.olderThreadsLoadFailed = true;
          yield* syncConnectedState(slot);
        }),
      ),
    );
  });

  // Loads thread titles over helper-backed DPoP transport; 401/403/409 fail closed (0252), 5xx
  // schedules bounded retry, and `snapshotTruncated` seeds bounded WS RPC paging while keeping
  // WS search available without raising the 4 MiB HTTP cap.
  const refreshSlotThreads: (
    slot: EnvironmentSlot,
    preserve: WipePreserve,
    scheduleRetryOnOutage: boolean,
  ) => Effect.Effect<void, NativeChatSessionError> = Effect.fn(
    "NativeChatSession.refreshSlotThreads",
  )(function* (slot: EnvironmentSlot, preserve: WipePreserve, scheduleRetryOnOutage: boolean) {
    return yield* slot.threadsRefreshLock.withPermits(1)(
      Effect.gen(function* () {
        if (signedOut || Option.isNone(slot.activeCredential) || Option.isNone(slot.activeWs)) {
          return;
        }
        const credential = slot.activeCredential.value;
        const startedSignOutEpoch = globalSignOutEpoch;
        const startedWipeEpoch = slot.wipeEpoch;
        const isFenced = () =>
          signedOut ||
          globalSignOutEpoch !== startedSignOutEpoch ||
          slot.wipeEpoch !== startedWipeEpoch ||
          Option.isNone(slot.activeCredential) ||
          slot.activeCredential.value !== credential;

        const threadsResult = yield* options.transport
          .listThreads(
            slot.target,
            credential.accessToken,
            credential.keyPair,
            credential.gatewayLeaseId,
          )
          .pipe(Effect.result);
        if (isFenced()) return;

        if (threadsResult._tag === "Success") {
          const listed = threadsResult.success;
          let pendingRetry: Option.Option<Fiber.Fiber<unknown, unknown>> = Option.none();
          const currentIso = DateTime.formatIso(DateTime.makeUnsafe(yield* nowMs));
          yield* slot.swapLock.withPermits(1)(
            Effect.uninterruptible(
              Effect.gen(function* () {
                if (isFenced()) return;
                const preservedActive = slot.availableThreads.filter((entry) =>
                  slot.activeThreads.has(entry.threadId),
                );
                slot.availableThreads = mergeThreadEntries(listed.threads, preservedActive);
                slot.threadsLoadFailed = false;
                slot.threadsSnapshotTruncated = listed.snapshotTruncated === true;
                slot.olderThreadsLoadFailed = false;
                if (listed.snapshotTruncated === true) {
                  slot.olderSettledBefore = currentIso;
                  slot.olderSettledCursor = { settledAt: currentIso };
                  slot.olderThreadsCount = undefined;
                } else if (listed.olderSettled !== undefined) {
                  slot.olderSettledBefore = listed.olderSettled.before;
                  slot.olderSettledCursor = { settledAt: listed.olderSettled.before };
                  slot.olderThreadsCount = listed.olderSettled.count;
                } else {
                  slot.olderSettledBefore = undefined;
                  slot.olderSettledCursor = undefined;
                  slot.olderThreadsCount = undefined;
                }
                slot.threadsRetryAttempt = 0;
                pendingRetry = slot.threadsRetryFiber;
                slot.threadsRetryFiber = Option.none();
                yield* syncConnectedState(slot);
              }),
            ),
          );
          yield* cancelFiber(pendingRetry);
          if (listed.snapshotTruncated === true && !isFenced()) {
            yield* loadOlderSlotThreadsLocked(slot, preserve, scheduleRetryOnOutage);
          }
          return;
        }

        const classification = classifyTransportFailure(threadsResult.failure);
        if (classification.kind === "hard-refusal") {
          return yield* applyClassification(slot, classification, scheduleRetryOnOutage, preserve);
        }

        yield* slot.swapLock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (isFenced()) return;
              slot.threadsLoadFailed = true;
              yield* syncConnectedState(slot);
            }),
          ),
        );
        yield* scheduleThreadsRetry(slot);
      }),
    );
  });

  scheduleThreadsRetry = Effect.fn("NativeChatSession.scheduleThreadsRetry")(function* (
    slot: EnvironmentSlot,
  ) {
    if (
      signedOut ||
      !slot.threadsLoadFailed ||
      Option.isSome(slot.threadsRetryFiber) ||
      Option.isNone(slot.activeCredential) ||
      Option.isNone(slot.activeWs)
    ) {
      return;
    }
    slot.threadsRetryAttempt += 1;
    const delayMs = backoffDelayMs(slot.threadsRetryAttempt);
    const epochAtSchedule = slot.wipeEpoch;
    const signOutEpochAtSchedule = globalSignOutEpoch;
    let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (Option.isSome(slot.threadsRetryFiber) && slot.threadsRetryFiber.value === selfFiber) {
            slot.threadsRetryFiber = Option.none();
          }
          if (
            signedOut ||
            globalSignOutEpoch !== signOutEpochAtSchedule ||
            slot.wipeEpoch !== epochAtSchedule ||
            !slot.threadsLoadFailed ||
            Option.isNone(slot.activeWs)
          ) {
            return Effect.void;
          }
          return refreshSlotThreads(slot, "none", true).pipe(Effect.ignore);
        }),
      ),
      Effect.forkIn(managerScope),
    );
    selfFiber = fiber;
    slot.threadsRetryFiber = Option.some(fiber);
  });

  const handleWsClose: (
    slot: EnvironmentSlot,
    wsGeneration: number,
    closedWs: NativeChatWebSocket,
    closeInfo: NativeChatWebSocketClose,
  ) => Effect.Effect<void> = Effect.fn("NativeChatSession.handleWsClose")(function* (
    slot: EnvironmentSlot,
    wsGeneration: number,
    closedWs: NativeChatWebSocket,
    closeInfo: NativeChatWebSocketClose,
  ) {
    // Ignore stale close events from a superseded or already-closed socket.
    if (
      Option.isNone(slot.activeWs) ||
      slot.activeWs.value.ws !== closedWs ||
      slot.credentialGeneration !== wsGeneration
    ) {
      return;
    }
    slot.activeWs = Option.none();
    slot.wsWatcherFiber = Option.none();
    const reader = slot.wsReaderFiber;
    slot.wsReaderFiber = Option.none();
    yield* cancelFiber(reader);
    yield* failPendingRpcRequests(slot);
    if (closeInfo.code === WS_CLOSE_FORBIDDEN || closeInfo.code === WS_CLOSE_CONFLICT) {
      yield* wipeSlotCredentials(slot, {
        phase: "refused",
        status: closeInfo.code === WS_CLOSE_CONFLICT ? 409 : 403,
        reason: closeInfo.code === WS_CLOSE_CONFLICT ? "conflict" : "lease-revoked",
      });
      return;
    }
    if (closeInfo.code === WS_CLOSE_UNAUTHORIZED) {
      // Server terminated WS on lease revocation or expiry (0252): re-pair only if live auth
      // succeeds; immediately wipe on 401/403/409.
      yield* performSilentRePair(slot, true).pipe(Effect.ignore);
      return;
    }
    // Transient close: reconnect with current credential if still inside <8h window, else re-pair.
    if (Option.isSome(slot.activeCredential)) {
      const currentMs = yield* nowMs;
      const credential = slot.activeCredential.value;
      if (currentMs < credential.sessionExpiresAtMs - rePairLeadMs) {
        const result = yield* connectWebSocketForActive(slot, credential, true).pipe(Effect.result);
        if (result._tag === "Success") return;
        const afterState = yield* SubscriptionRef.get(slot.stateRef);
        // Only fall through to re-pair on 401 unauthorized; never retry 403/409 or double-schedule outage.
        if (afterState.phase !== "refused" || afterState.reason !== "unauthorized") {
          return;
        }
      }
    }
    yield* performSilentRePair(slot, true).pipe(Effect.ignore);
  });

  const connectWebSocketForActive: (
    slot: EnvironmentSlot,
    credential: ActiveCredential,
    scheduleRetryOnOutage: boolean,
    insideSwap?: boolean,
  ) => Effect.Effect<void, NativeChatSessionError> = Effect.fn(
    "NativeChatSession.connectWebSocketForActive",
  )(function* (
    slot: EnvironmentSlot,
    credential: ActiveCredential,
    scheduleRetryOnOutage: boolean,
    insideSwap = false,
  ) {
    const connectPreserve: WipePreserve = insideSwap ? "swap-and-connect" : "connect";
    const startedSignOutEpoch = globalSignOutEpoch;
    const startedWipeEpoch = slot.wipeEpoch;
    const isFenced = () =>
      signedOut ||
      globalSignOutEpoch !== startedSignOutEpoch ||
      slot.wipeEpoch !== startedWipeEpoch ||
      Option.isNone(slot.activeCredential) ||
      slot.activeCredential.value !== credential;
    const fencedError = () =>
      new NativeChatSessionError({
        reason:
          signedOut || globalSignOutEpoch !== startedSignOutEpoch ? "signed-out" : "not-connected",
        environmentId: slot.target.environmentId,
      });

    const connectWork = Effect.gen(function* () {
      if (isFenced()) return yield* fencedError();

      const ticketResult = yield* options.transport
        .issueWebSocketTicket(
          slot.target,
          credential.accessToken,
          credential.keyPair,
          credential.gatewayLeaseId,
        )
        .pipe(Effect.result);
      if (isFenced()) return yield* fencedError();
      if (ticketResult._tag === "Failure") {
        return yield* applyClassification(
          slot,
          classifyTransportFailure(ticketResult.failure),
          scheduleRetryOnOutage,
          connectPreserve,
        );
      }

      const ws = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const wsFiber = yield* Effect.uninterruptibleMask((restoreWs) =>
            restoreWs(
              options.transport.connectWebSocket(
                slot.target,
                ticketResult.success,
                credential.keyPair,
                credential.gatewayLeaseId,
              ),
            ).pipe(
              Effect.tap((opened) =>
                isFenced() ? opened.close(1000, "stale connection fenced") : Effect.void,
              ),
            ),
          ).pipe(Effect.forkIn(managerScope));
          const exit = yield* restore(Fiber.await(wsFiber)).pipe(
            Effect.onInterrupt(() =>
              Fiber.interrupt(wsFiber).pipe(Effect.forkIn(managerScope), Effect.asVoid),
            ),
          );
          if (Exit.isFailure(exit)) {
            if (isFenced()) return yield* fencedError();
            const failure = Cause.findErrorOption(exit.cause);
            if (Option.isSome(failure)) {
              return yield* applyClassification(
                slot,
                classifyTransportFailure(failure.value),
                scheduleRetryOnOutage,
                connectPreserve,
              );
            }
            return yield* fencedError();
          }
          const opened = exit.value;
          if (isFenced()) {
            yield* opened.close(1000, "stale connection fenced");
            return yield* fencedError();
          }
          return opened;
        }),
      );
      let wsCommitted = false;
      let previousWsToClose: NativeChatWebSocket | undefined;
      return yield* Effect.gen(function* () {
        const installed = yield* slot.swapLock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (isFenced()) return false;
              const previousWs = slot.activeWs;
              const previousWatcher = slot.wsWatcherFiber;
              slot.wsWatcherFiber = Option.none();
              yield* cancelFiber(previousWatcher);
              const previousReader = slot.wsReaderFiber;
              slot.wsReaderFiber = Option.none();
              yield* cancelFiber(previousReader);
              yield* failPendingRpcRequests(slot);
              if (Option.isSome(previousWs)) {
                previousWsToClose = previousWs.value.ws;
              }
              slot.activeWs = Option.some({ generation: credential.generation, ws });
              return true;
            }),
          ),
        );
        if (!installed) {
          return yield* fencedError();
        }

        const subscribeResult = yield* resubscribeThreads(slot, ws).pipe(Effect.result);
        if (subscribeResult._tag === "Failure") {
          if (Option.isSome(slot.activeWs) && slot.activeWs.value.ws === ws) {
            slot.activeWs = Option.none();
          }
          yield* ws.close(1011, "resubscribe failed");
          if (isFenced()) return yield* fencedError();
          return yield* applyClassification(
            slot,
            classifyTransportFailure(subscribeResult.failure),
            scheduleRetryOnOutage,
            connectPreserve,
          );
        }

        const finalized = yield* slot.swapLock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (isFenced() || Option.isNone(slot.activeWs) || slot.activeWs.value.ws !== ws) {
                if (Option.isSome(slot.activeWs) && slot.activeWs.value.ws === ws) {
                  slot.activeWs = Option.none();
                }
                return false;
              }
              const watcher = yield* ws.awaitClose.pipe(
                Effect.flatMap((info) => handleWsClose(slot, credential.generation, ws, info)),
                Effect.forkIn(managerScope),
              );
              slot.wsWatcherFiber = Option.some(watcher);
              const reader = yield* ws.messages.pipe(
                Stream.runForEach((rawFrame) =>
                  Effect.gen(function* () {
                    const frames = decodeWsRpcExitFrames(rawFrame);
                    for (const frame of frames) {
                      const pending = slot.pendingRpcRequests.get(frame.requestId);
                      if (pending !== undefined) {
                        slot.pendingRpcRequests.delete(frame.requestId);
                        yield* Deferred.succeed(pending, frame.outcome);
                      } else if (
                        frame.outcome._tag === "Failure" &&
                        frame.outcome.authStatus !== undefined &&
                        !signedOut &&
                        Option.isSome(slot.activeCredential) &&
                        slot.activeCredential.value === credential &&
                        Option.isSome(slot.activeWs) &&
                        slot.activeWs.value.ws === ws
                      ) {
                        // Catch late 401/403/409 replies after an RPC wait already timed out.
                        yield* applyClassification(
                          slot,
                          classifyHttpStatus(frame.outcome.authStatus),
                          true,
                          "none",
                        ).pipe(Effect.ignore, Effect.forkIn(managerScope));
                      }
                    }
                  }),
                ),
                Effect.ensuring(
                  Effect.suspend(() =>
                    Option.isSome(slot.activeWs) && slot.activeWs.value.ws === ws
                      ? failPendingRpcRequests(slot)
                      : Effect.void,
                  ),
                ),
                Effect.forkIn(managerScope),
              );
              slot.wsReaderFiber = Option.some(reader);
              slot.outageAttempt = 0;
              wsCommitted = true;
              yield* SubscriptionRef.set(slot.stateRef, {
                phase: "connected",
                generation: credential.generation,
                ...(credential.sessionId === undefined ? {} : { sessionId: credential.sessionId }),
                activeThreads: [...slot.activeThreads],
                ...buildThreadProjectionFields(slot),
              });
              return true;
            }),
          ),
        );
        if (!finalized) {
          return yield* fencedError();
        }

        if (!isFenced()) {
          yield* refreshSlotThreads(slot, connectPreserve, scheduleRetryOnOutage);
          if (isFenced()) {
            return yield* fencedError();
          }
        }

        if (!isFenced()) {
          yield* scheduleNextMaintenance(slot);
        }
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            if (!wsCommitted) {
              yield* ws.close(1000, "stale connection fenced");
            }
            if (previousWsToClose !== undefined) {
              yield* previousWsToClose.close(1000, "superseded generation");
            }
          }),
        ),
      );
    });

    const fiber = yield* Effect.forkChild(connectWork);
    slot.inFlightConnect = Option.some(fiber);
    const exit = yield* Fiber.await(fiber).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (Option.isSome(slot.inFlightConnect) && slot.inFlightConnect.value === fiber) {
            slot.inFlightConnect = Option.none();
          }
        }),
      ),
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return yield* fencedError();
    }
    return yield* Effect.failCause(exit.cause);
  });

  // Atomic generation-checked <8h silent re-pair with fresh ES256 DPoP keypair rotation.
  const performSilentRePair: (
    slot: EnvironmentSlot,
    scheduleRetryOnOutage: boolean,
  ) => Effect.Effect<NativeChatEnvironmentSnapshot, NativeChatSessionError> = Effect.fn(
    "NativeChatSession.performSilentRePair",
  )(function* (slot: EnvironmentSlot, scheduleRetryOnOutage: boolean) {
    return yield* slot.rePairLock.withPermits(1)(
      Effect.gen(function* () {
        const startedSignOutEpoch = globalSignOutEpoch;
        const startedWipeEpoch = slot.wipeEpoch;

        // Step 1: Acquire per-Environment swap lock, cancel/fence any in-flight gen-N renewal.
        yield* slot.swapLock.withPermits(1)(
          Effect.gen(function* () {
            if (signedOut || globalSignOutEpoch !== startedSignOutEpoch) {
              return yield* new NativeChatSessionError({
                reason: "signed-out",
                environmentId: slot.target.environmentId,
              });
            }
            slot.renewalFence += 1;
            const renewal = slot.inFlightRenewal;
            slot.inFlightRenewal = Option.none();
            yield* cancelFiberNonBlocking(renewal);
            const currentGen = slot.credentialGeneration;
            yield* SubscriptionRef.set(
              slot.stateRef,
              currentGen > 0
                ? {
                    phase: "re-pairing",
                    generation: currentGen,
                    activeThreads: [...slot.activeThreads],
                    ...buildThreadProjectionFields(slot),
                  }
                : { phase: "pairing", generation: currentGen },
            );
          }),
        );

        const swapWork = Effect.gen(function* () {
          // Step 2: Request fresh single-scope pairing token.
          const tokenResult = yield* options.auth.nativeChatPairingToken.pipe(Effect.result);
          if (tokenResult._tag === "Failure") {
            return yield* applyClassification(
              slot,
              classifyAuthFailure(tokenResult.failure),
              scheduleRetryOnOutage,
              "swap",
            );
          }

          // Step 3: Generate fresh ES256 DPoP keypair so pairing binds its thumbprint to the lease.
          const nextKeyPair = yield* generateDpopKeyPair().pipe(
            Effect.mapError(
              (error) =>
                new NativeChatSessionError({
                  reason: "outage",
                  environmentId: slot.target.environmentId,
                  detail: error.message,
                }),
            ),
          );

          let keyCommitted = false;
          let supersededKeyToDestroy: DpopKeyPair | undefined;
          return yield* Effect.gen(function* () {
            // Step 4: POST /.lazurio/native/chat/pairing with DPoP proof and exchange bootstrap.
            const pairResult = yield* options.transport
              .pair(slot.target, tokenResult.success, nextKeyPair)
              .pipe(Effect.result);
            if (pairResult._tag === "Failure") {
              nextKeyPair.destroy();
              return yield* applyClassification(
                slot,
                classifyTransportFailure(pairResult.failure),
                scheduleRetryOnOutage,
                "swap",
              );
            }
            const grantResult = yield* options.transport
              .exchangeBootstrap(slot.target, pairResult.success, nextKeyPair)
              .pipe(Effect.result);
            if (grantResult._tag === "Failure") {
              nextKeyPair.destroy();
              return yield* applyClassification(
                slot,
                classifyTransportFailure(grantResult.failure),
                scheduleRetryOnOutage,
                "swap",
              );
            }
            const grant = grantResult.success;
            const resolvedSessionId =
              options.resolveSessionId === undefined
                ? Option.none<string>()
                : yield* options.resolveSessionId(slot.target, grant.accessToken, nextKeyPair);
            const nextSessionId = Option.getOrUndefined(resolvedSessionId);

            // Step 5: Atomically persist generation N+1 and commit under swapLock, honoring sign-out fence.
            const committed = yield* slot.swapLock.withPermits(1)(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  if (
                    signedOut ||
                    globalSignOutEpoch !== startedSignOutEpoch ||
                    slot.wipeEpoch !== startedWipeEpoch
                  ) {
                    return { _tag: "Aborted" as const };
                  }
                  const authSessionId = yield* options.auth.sessionId;
                  if (Option.isNone(authSessionId)) {
                    return { _tag: "Aborted" as const };
                  }
                  const commitNowMs = yield* nowMs;
                  const boundedSessionExpiresAtMs = Math.min(
                    pairResult.success.sessionExpiresAtMs,
                    commitNowMs + MAX_CHAT_SESSION_TTL_MS,
                  );
                  const nextGeneration = slot.credentialGeneration + 1;
                  const nextCredential: ActiveCredential = {
                    generation: nextGeneration,
                    authSessionId: authSessionId.value,
                    sessionId: nextSessionId,
                    accessToken: grant.accessToken,
                    gatewayLeaseId: pairResult.success.gatewayLeaseId,
                    accessTokenExpiresAtMs: Math.min(
                      grant.accessTokenExpiresAtMs,
                      boundedSessionExpiresAtMs,
                    ),
                    sessionExpiresAtMs: boundedSessionExpiresAtMs,
                    keyPair: nextKeyPair,
                  };
                  const persisted = yield* persistCredential(slot, nextCredential).pipe(
                    Effect.result,
                  );
                  if (persisted._tag === "Failure") {
                    return {
                      _tag: "PersistFailed" as const,
                      error: persisted.failure,
                      nextCredential,
                      previousActive: Option.getOrUndefined(slot.activeCredential),
                    };
                  }
                  const superseded = slot.activeCredential;
                  slot.credentialGeneration = nextGeneration;
                  slot.renewalFence += 1;
                  slot.activeCredential = Option.some(nextCredential);
                  keyCommitted = true;
                  if (Option.isSome(superseded)) {
                    supersededKeyToDestroy = superseded.value.keyPair;
                    notifyInvalidated(slot.target.environmentId, "generation-changed");
                  }
                  slot.lastObservedWallMs = commitNowMs;
                  return { _tag: "Committed" as const, nextCredential, superseded };
                }),
              ),
            );

            if (committed._tag === "Aborted") {
              nextKeyPair.destroy();
              return yield* new NativeChatSessionError({
                reason: "signed-out",
                environmentId: slot.target.environmentId,
              });
            }

            if (committed._tag === "PersistFailed") {
              // Partial swap failure: revoke orphan candidate session using still-active gen N if
              // available, destroy candidate key, preserve gen N, and keep bounded retry + <8h deadline.
              yield* revokeSuperseded(slot, committed.nextCredential, committed.previousActive);
              if (committed.previousActive !== undefined && Option.isSome(slot.activeWs)) {
                yield* SubscriptionRef.set(slot.stateRef, {
                  phase: "connected",
                  generation: committed.previousActive.generation,
                  ...(committed.previousActive.sessionId === undefined
                    ? {}
                    : { sessionId: committed.previousActive.sessionId }),
                  activeThreads: [...slot.activeThreads],
                  ...buildThreadProjectionFields(slot),
                });
              }
              yield* scheduleBoundedMaintenanceRetry(slot, "re-pair");
              return yield* committed.error;
            }

            yield* armSessionExpiryEnforcer(slot, committed.nextCredential);

            // Step 6: Reconnect Chat WS over helper-backed tailnet transport using generation N+1,
            // resubscribing active threads.
            const wsConnectResult = yield* connectWebSocketForActive(
              slot,
              committed.nextCredential,
              scheduleRetryOnOutage,
              true,
            ).pipe(Effect.result);

            // Step 7: Explicitly revoke superseded generation N session (authenticated with gen N+1)
            // and destroy old key material in memory.
            if (Option.isSome(committed.superseded)) {
              const authenticator = committed.nextCredential.keyPair.isDestroyed()
                ? undefined
                : committed.nextCredential;
              yield* revokeSuperseded(slot, committed.superseded.value, authenticator);
            }

            if (wsConnectResult._tag === "Failure") {
              return yield* wsConnectResult.failure;
            }

            return yield* snapshotOf(slot);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (!keyCommitted) nextKeyPair.destroy();
                supersededKeyToDestroy?.destroy();
              }),
            ),
          );
        });

        const fiber = yield* Effect.forkChild(swapWork);
        slot.inFlightSwap = Option.some(fiber);
        const exit = yield* Fiber.await(fiber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (Option.isSome(slot.inFlightSwap) && slot.inFlightSwap.value === fiber) {
                slot.inFlightSwap = Option.none();
              }
            }),
          ),
        );
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return yield* new NativeChatSessionError({
            reason:
              signedOut || globalSignOutEpoch !== startedSignOutEpoch ? "signed-out" : "outage",
            environmentId: slot.target.environmentId,
            detail: "re-pair cancelled",
          });
        }
        return yield* Effect.failCause(exit.cause);
      }),
    );
  });

  // Serialized, generation-checked DPoP access-token renewal (discards stale completions <= N).
  const performAccessTokenRenewal: (slot: EnvironmentSlot) => Effect.Effect<boolean> = Effect.fn(
    "NativeChatSession.performAccessTokenRenewal",
  )(function* (slot: EnvironmentSlot) {
    const started = yield* slot.swapLock.withPermits(1)(
      Effect.sync(() => {
        if (Option.isNone(slot.activeCredential) || signedOut) return Option.none();
        return Option.some({
          credential: slot.activeCredential.value,
          generation: slot.activeCredential.value.generation,
          fence: slot.renewalFence,
          signOutEpoch: globalSignOutEpoch,
          wipeEpoch: slot.wipeEpoch,
        });
      }),
    );
    if (Option.isNone(started)) {
      return false;
    }
    const snapshot = started.value;
    const renewalWork = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const renewed = yield* restore(
          Effect.gen(function* () {
            const token = yield* options.auth.nativeChatPairingToken;
            const pairing = yield* options.transport.pair(
              slot.target,
              token,
              snapshot.credential.keyPair,
            );
            const grant = yield* options.transport.exchangeBootstrap(
              slot.target,
              pairing,
              snapshot.credential.keyPair,
            );
            const resolvedSessionId =
              options.resolveSessionId === undefined
                ? Option.none<string>()
                : yield* options.resolveSessionId(
                    slot.target,
                    grant.accessToken,
                    snapshot.credential.keyPair,
                  );
            return {
              grant,
              gatewayLeaseId: pairing.gatewayLeaseId,
              sessionExpiresAtMs: pairing.sessionExpiresAtMs,
              sessionId: Option.getOrUndefined(resolvedSessionId) ?? snapshot.credential.sessionId,
            };
          }),
        ).pipe(Effect.result);

        if (renewed._tag === "Failure") {
          const isStale = yield* slot.swapLock.withPermits(1)(
            Effect.sync(
              () =>
                slot.credentialGeneration !== snapshot.generation ||
                slot.renewalFence !== snapshot.fence ||
                globalSignOutEpoch !== snapshot.signOutEpoch ||
                slot.wipeEpoch !== snapshot.wipeEpoch,
            ),
          );
          if (isStale) {
            slot.staleRenewalsDiscarded += 1;
            options.onStaleRenewalDiscarded?.(slot.target.environmentId, snapshot.generation);
            return false;
          }
          const failure = renewed.failure;
          const classification =
            failure._tag === "NativeChatTransportError"
              ? classifyTransportFailure(failure)
              : classifyAuthFailure(failure);
          if (classification.kind === "hard-refusal" && classification.reason === "unauthorized") {
            yield* closeActiveWs(slot, WS_CLOSE_UNAUTHORIZED, "renewal unauthorized");
            yield* performSilentRePair(slot, true).pipe(Effect.ignore);
            return false;
          }
          yield* applyClassification(slot, classification, true, "renewal").pipe(Effect.ignore);
          return false;
        }

        const renewalOutcome = yield* slot.swapLock.withPermits(1)(
          Effect.gen(function* () {
            // Discard any stale renewal completing for generation <= N or after sign-out/re-pair.
            if (
              signedOut ||
              slot.credentialGeneration !== snapshot.generation ||
              slot.renewalFence !== snapshot.fence ||
              globalSignOutEpoch !== snapshot.signOutEpoch ||
              slot.wipeEpoch !== snapshot.wipeEpoch ||
              Option.isNone(slot.activeCredential) ||
              slot.activeCredential.value.generation !== snapshot.generation
            ) {
              slot.staleRenewalsDiscarded += 1;
              options.onStaleRenewalDiscarded?.(slot.target.environmentId, snapshot.generation);
              return "stale" as const;
            }
            // Never slide the generation's <8h session ceiling forward during same-key renewal.
            const boundedSessionExpiresAtMs = Math.min(
              slot.activeCredential.value.sessionExpiresAtMs,
              renewed.success.sessionExpiresAtMs,
            );
            const updated: ActiveCredential = {
              ...slot.activeCredential.value,
              sessionId: renewed.success.sessionId,
              accessToken: renewed.success.grant.accessToken,
              gatewayLeaseId: renewed.success.gatewayLeaseId,
              accessTokenExpiresAtMs: Math.min(
                renewed.success.grant.accessTokenExpiresAtMs,
                boundedSessionExpiresAtMs,
              ),
              sessionExpiresAtMs: boundedSessionExpiresAtMs,
            };
            const saved = yield* persistCredential(slot, updated).pipe(Effect.result);
            if (saved._tag === "Failure") return "persist-failed" as const;
            slot.activeCredential = Option.some(updated);
            slot.outageAttempt = 0;
            slot.lastObservedWallMs = yield* nowMs;
            return "applied" as const;
          }),
        );
        if (renewalOutcome === "applied") {
          yield* scheduleNextMaintenance(slot);
          return true;
        }
        if (renewalOutcome === "persist-failed") {
          yield* scheduleBoundedMaintenanceRetry(slot, "renew");
        }
        return false;
      }),
    ).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (
            slot.credentialGeneration !== snapshot.generation ||
            slot.renewalFence !== snapshot.fence ||
            globalSignOutEpoch !== snapshot.signOutEpoch ||
            slot.wipeEpoch !== snapshot.wipeEpoch
          ) {
            slot.staleRenewalsDiscarded += 1;
            options.onStaleRenewalDiscarded?.(slot.target.environmentId, snapshot.generation);
          }
        }),
      ),
    );

    const fiber = yield* Effect.forkChild(renewalWork);
    slot.inFlightRenewal = Option.some(fiber);
    return yield* Fiber.await(fiber).pipe(
      Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : false)),
      Effect.ensuring(
        Effect.sync(() => {
          if (Option.isSome(slot.inFlightRenewal) && slot.inFlightRenewal.value === fiber) {
            slot.inFlightRenewal = Option.none();
          }
        }),
      ),
    );
  });

  const createSlot = Effect.fn("NativeChatSession.createSlot")(function* (
    target: EnvironmentChatTarget,
  ) {
    const existing = slots.get(target.environmentId);
    if (existing !== undefined) {
      return yield* new NativeChatSessionError({
        reason: "duplicate-environment",
        environmentId: target.environmentId,
      });
    }
    for (const candidate of slots.values()) {
      if (candidate.target.chatOrigin === target.chatOrigin) {
        return yield* new NativeChatSessionError({
          reason: "duplicate-environment",
          environmentId: target.environmentId,
          detail: "an Environment with the same chatOrigin is already registered",
        });
      }
    }
    const swapLock = yield* Semaphore.make(1);
    const rePairLock = yield* Semaphore.make(1);
    const threadsRefreshLock = yield* Semaphore.make(1);
    const stateRef = yield* SubscriptionRef.make<NativeChatState>({ phase: "idle" });
    const slot: EnvironmentSlot = {
      target,
      sessionPath: sessionFilePath(path, options.storageDir, target.environmentId),
      swapLock,
      rePairLock,
      threadsRefreshLock,
      stateRef,
      activeThreads: new Set(),
      pendingRpcRequests: new Map(),
      availableThreads: [],
      threadsLoadFailed: false,
      threadsSnapshotTruncated: false,
      olderSettledBefore: undefined,
      olderSettledCursor: undefined,
      olderThreadsCount: undefined,
      olderThreadsLoadFailed: false,
      search: undefined,
      rpcSeq: 0,
      searchSeq: 0,
      threadsRetryAttempt: 0,
      credentialGeneration: 0,
      renewalFence: 0,
      wipeEpoch: 0,
      outageAttempt: 0,
      lastObservedWallMs: yield* nowMs,
      activeCredential: Option.none(),
      activeWs: Option.none(),
      inFlightRenewal: Option.none(),
      inFlightSwap: Option.none(),
      inFlightConnect: Option.none(),
      schedulerFiber: Option.none(),
      expiryFiber: Option.none(),
      threadsRetryFiber: Option.none(),
      searchFamilyFiber: Option.none(),
      wsWatcherFiber: Option.none(),
      wsReaderFiber: Option.none(),
      staleRenewalsDiscarded: 0,
      revokedSessions: [],
      wipeErrors: [],
    };
    slots.set(target.environmentId, slot);
    return slot;
  });

  const handleSignOut = Effect.gen(function* () {
    signedOut = true;
    globalSignOutEpoch += 1;
    yield* Effect.forEach(
      [...slots.values()],
      (slot) => wipeSlotCredentials(slot, { phase: "needs-sign-in", reason: "signed-out" }),
      { concurrency: "unbounded" },
    );
    // Wipe any remaining sealed Chat sessions on disk (including unregistered Environments after restart).
    yield* wipeAllPersistedCredentials();
  }).pipe(Effect.withSpan("NativeChatSession.handleSignOut"));

  const retryPendingWipes = Effect.fn("NativeChatSession.retryPendingWipes")(function* () {
    const clean = yield* storageLock.withPermits(1)(
      Effect.gen(function* () {
        const candidates = new Set<string>(failedWipePaths);
        const dirExists = yield* fileSystem.exists(options.storageDir).pipe(Effect.result);
        if (dirExists._tag === "Failure") {
          if (signedOut) pendingWipeAllCredentials = true;
          failedWipePaths.add(options.storageDir);
          options.onCredentialWipeFailed?.(
            undefined,
            options.storageDir,
            `failed to check Chat credential directory: ${String(dirExists.failure)}`,
          );
          return false;
        }
        if (dirExists.success) {
          const entries = yield* fileSystem.readDirectory(options.storageDir).pipe(Effect.result);
          if (entries._tag === "Success") {
            failedWipePaths.delete(options.storageDir);
            const entrySet = new Set(entries.success);
            const hasCredentialFiles = entries.success.some(
              (entry) =>
                entry.endsWith(".chat.sealed") ||
                (entry.endsWith(".chat.sealed.new") &&
                  !inFlightTempPaths.has(path.join(options.storageDir, entry))),
            );
            // If a prior sign-out directory scan failed (or we are currently signed out), wipe EVERY
            // persisted credential file found by this scan (including nonempty, unfenced files for
            // unregistered Environments) before clearing the pending wipe-all intent.
            const wipeAllNow = signedOut || pendingWipeAllCredentials;
            const storageWritable =
              hasCredentialFiles && !wipeAllNow ? yield* isStorageWritable() : true;
            for (const entry of entries.success) {
              if (entry.endsWith(".chat.sealed.new")) {
                const tempPath = path.join(options.storageDir, entry);
                if (!inFlightTempPaths.has(tempPath)) {
                  candidates.add(tempPath);
                }
              } else if (entry.endsWith(".chat.sealed.revoked")) {
                const sealedEntry = entry.slice(0, -".revoked".length);
                const sealedPath = path.join(options.storageDir, sealedEntry);
                if (entrySet.has(sealedEntry)) {
                  candidates.add(sealedPath);
                  if (!inFlightTempPaths.has(`${sealedPath}.new`)) {
                    candidates.add(`${sealedPath}.new`);
                  }
                } else {
                  // Orphan fence whose credential file is already gone: clean it up quietly.
                  yield* fileSystem
                    .remove(path.join(options.storageDir, entry), { force: true })
                    .pipe(Effect.ignore);
                }
              } else if (entry.endsWith(".chat.sealed")) {
                const sealedPath = path.join(options.storageDir, entry);
                if (wipeAllNow || !storageWritable) {
                  candidates.add(sealedPath);
                  if (!inFlightTempPaths.has(`${sealedPath}.new`)) {
                    candidates.add(`${sealedPath}.new`);
                  }
                } else {
                  // A 0-byte .chat.sealed file is leftover residue from an earlier failed wipe
                  // (when the directory was read-only so a .revoked fence could not be written, yet
                  // the file was truncated to destroy ciphertext). Always retry removing it.
                  const info = yield* fileSystem.stat(sealedPath).pipe(Effect.result);
                  if (info._tag === "Success" && Number(info.success.size) === 0) {
                    candidates.add(sealedPath);
                    if (!inFlightTempPaths.has(`${sealedPath}.new`)) {
                      candidates.add(`${sealedPath}.new`);
                    }
                  }
                }
              }
            }
          } else {
            if (signedOut) pendingWipeAllCredentials = true;
            failedWipePaths.add(options.storageDir);
            options.onCredentialWipeFailed?.(
              undefined,
              options.storageDir,
              `failed to scan Chat credential directory: ${String(entries.failure)}`,
            );
            return false;
          }
        } else {
          // Directory is confirmed absent.
          failedWipePaths.delete(options.storageDir);
        }

        for (const candidate of candidates) {
          if (candidate === options.storageDir || inFlightTempPaths.has(candidate)) continue;
          let ownerEnvId: string | undefined;
          for (const slot of slots.values()) {
            if (slot.sessionPath === candidate || `${slot.sessionPath}.new` === candidate) {
              ownerEnvId = slot.target.environmentId;
              break;
            }
          }
          const wipeError = yield* removePersistedFile(candidate, ownerEnvId);
          if (Option.isSome(wipeError) && ownerEnvId !== undefined) {
            slots.get(ownerEnvId)?.wipeErrors.push(wipeError.value);
          }
        }
        // Only clear pending wipe-all intent after a successful directory scan (or confirmed
        // absence of storageDir) AND after every discovered file has been attempted; any file that
        // failed removal now sits in failedWipePaths and keeps hasUnresolvedWipe() true.
        pendingWipeAllCredentials = false;

        // Clear slot wipeFailed badges once no pending wipe failures remain (including directory
        // scan failures and cross-slot wipes).
        const anyPending = hasUnresolvedWipe();
        for (const slot of slots.values()) {
          const slotStillFailing =
            anyPending ||
            failedWipePaths.has(slot.sessionPath) ||
            failedWipePaths.has(`${slot.sessionPath}.new`);
          if (slotStillFailing) continue;
          const currentState = yield* SubscriptionRef.get(slot.stateRef);
          if (currentState.phase === "idle" && currentState.wipeFailed === true) {
            yield* SubscriptionRef.set(slot.stateRef, { phase: "idle" });
          } else if (currentState.phase === "needs-sign-in" && currentState.wipeFailed === true) {
            yield* SubscriptionRef.set(slot.stateRef, {
              phase: "needs-sign-in",
              reason: currentState.reason,
            });
          } else if (currentState.phase === "refused" && currentState.wipeFailed === true) {
            yield* SubscriptionRef.set(slot.stateRef, {
              phase: "refused",
              ...(currentState.status === undefined ? {} : { status: currentState.status }),
              reason: currentState.reason,
            });
          }
        }

        return !anyPending;
      }),
    );

    if (clean) {
      wipeRetryAttempt = 0;
      const scheduled = wipeRetryFiber;
      wipeRetryFiber = Option.none();
      yield* cancelFiber(scheduled);
    } else {
      yield* schedulePendingWipeRetry();
    }
    return clean;
  });

  // Schedules a single non-overlapping bounded backoff retry (15s -> 30s -> 60s -> 120s) while any
  // credential wipe or directory scan remains unresolved during the same run.
  schedulePendingWipeRetry = Effect.fn("NativeChatSession.schedulePendingWipeRetry")(function* () {
    if (!hasUnresolvedWipe() || Option.isSome(wipeRetryFiber)) return;
    wipeRetryAttempt += 1;
    const delayMs = backoffDelayMs(wipeRetryAttempt);
    let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (Option.isSome(wipeRetryFiber) && wipeRetryFiber.value === selfFiber) {
            wipeRetryFiber = Option.none();
          }
          return !hasUnresolvedWipe() ? Effect.void : retryPendingWipes().pipe(Effect.asVoid);
        }),
      ),
      Effect.forkIn(managerScope),
    );
    selfFiber = fiber;
    wipeRetryFiber = Option.some(fiber);
  });

  if (signedOut) {
    yield* wipeAllPersistedCredentials();
  }
  // Always retry deleting any leftover .chat.sealed.new or .revoked-fenced files at startup.
  yield* retryPendingWipes();

  // React to auth sign-out events automatically across all Environments.
  let observedAuthState = yield* options.auth.state;
  yield* options.auth.changes.pipe(
    Stream.runForEach((nextState) =>
      Effect.suspend(() => {
        const previous = observedAuthState;
        observedAuthState = nextState;
        if (nextState === "signedOut") {
          signedOut = true;
          return previous === "signedIn" ? handleSignOut : Effect.void;
        }
        signedOut = false;
        return Effect.void;
      }),
    ),
    Effect.forkIn(managerScope),
  );

  // Clean up all active sockets, timers and in-memory keys when the manager scope closes.
  yield* Scope.addFinalizer(
    managerScope,
    Effect.suspend(() =>
      Effect.gen(function* () {
        const pendingWipe = wipeRetryFiber;
        wipeRetryFiber = Option.none();
        yield* cancelFiber(pendingWipe);
        yield* Effect.forEach(
          [...slots.values()],
          (slot) =>
            Effect.gen(function* () {
              yield* cancelFiber(slot.schedulerFiber);
              yield* cancelFiber(slot.expiryFiber);
              yield* cancelFiber(slot.threadsRetryFiber);
              yield* cancelFiber(slot.searchFamilyFiber);
              yield* cancelFiberNonBlocking(slot.inFlightRenewal);
              yield* cancelFiberNonBlocking(slot.inFlightSwap);
              yield* cancelFiberNonBlocking(slot.inFlightConnect);
              yield* closeActiveWs(slot, 1000, "manager closed");
              if (Option.isSome(slot.activeCredential)) {
                slot.activeCredential.value.keyPair.destroy();
              }
            }),
          { concurrency: "unbounded" },
        );
      }),
    ),
  );

  const registerEnvironment = Effect.fn("NativeChatSession.registerEnvironment")(function* (
    target: EnvironmentChatTarget,
  ) {
    yield* createSlot(target);
  });

  const connect = Effect.fn("NativeChatSession.connect")(function* (target: EnvironmentChatTarget) {
    const existing = slots.get(target.environmentId);
    let slot: EnvironmentSlot;
    if (existing !== undefined) {
      if (existing.target.chatOrigin !== target.chatOrigin) {
        return yield* new NativeChatSessionError({
          reason: "duplicate-environment",
          environmentId: target.environmentId,
          detail: "duplicate Environment entry with conflicting chatOrigin",
        });
      }
      slot = existing;
      const currentState = yield* SubscriptionRef.get(slot.stateRef);
      if (currentState.phase === "connected" && Option.isSome(slot.activeWs)) {
        return yield* snapshotOf(slot);
      }
    } else {
      slot = yield* createSlot(target);
    }

    if (signedOut) {
      yield* wipeSlotCredentials(slot, { phase: "needs-sign-in", reason: "signed-out" });
      yield* retryPendingWipes();
      return yield* new NativeChatSessionError({
        reason: "signed-out",
        environmentId: target.environmentId,
      });
    }

    // Retry any pending failed or fenced credential wipes (or unresolved directory scans) before
    // attempting a new connection; fail closed for every Environment while any wipe is unresolved.
    yield* retryPendingWipes();
    if (hasUnresolvedWipe()) {
      const currentState = yield* SubscriptionRef.get(slot.stateRef);
      const nextState =
        currentState.phase === "idle" ||
        currentState.phase === "needs-sign-in" ||
        currentState.phase === "refused"
          ? markWipeFailedState(currentState)
          : { phase: "idle" as const, wipeFailed: true };
      yield* SubscriptionRef.set(slot.stateRef, nextState);
      return yield* new NativeChatSessionError({
        reason: "wipe-failed",
        environmentId: target.environmentId,
        detail: "previous Chat credential wipe is still pending",
      });
    }

    // Attempt to restore a sealed persisted session if still well inside its <8h lifetime.
    if (Option.isNone(slot.activeCredential)) {
      const loaded = yield* loadPersistedCredential(slot);
      if (Option.isSome(loaded)) {
        const currentMs = yield* nowMs;
        const candidate = loaded.value;
        slot.credentialGeneration = Math.max(slot.credentialGeneration, candidate.generation);
        if (
          currentMs < candidate.sessionExpiresAtMs - rePairLeadMs &&
          candidate.sessionExpiresAtMs - currentMs <= MAX_CHAT_SESSION_TTL_MS + CLOCK_SKEW_MS
        ) {
          const restoreSignOutEpoch = globalSignOutEpoch;
          const restoreWipeEpoch = slot.wipeEpoch;
          slot.activeCredential = Option.some(candidate);
          slot.lastObservedWallMs = currentMs;
          yield* armSessionExpiryEnforcer(slot, candidate);
          const wsResult = yield* connectWebSocketForActive(slot, candidate, false).pipe(
            Effect.result,
          );
          if (wsResult._tag === "Success") {
            return yield* snapshotOf(slot);
          }
          // If sign-out or disconnect happened during restore, never fall through to re-pair.
          if (
            signedOut ||
            globalSignOutEpoch !== restoreSignOutEpoch ||
            slot.wipeEpoch !== restoreWipeEpoch
          ) {
            return yield* wsResult.failure;
          }
          // If the restored credential was refused with 403/409, do not re-pair in a loop.
          const afterState = yield* SubscriptionRef.get(slot.stateRef);
          if (afterState.phase === "refused" && afterState.reason !== "unauthorized") {
            return yield* wsResult.failure;
          }
          if (Option.isSome(slot.activeCredential) && slot.activeCredential.value === candidate) {
            slot.activeCredential.value.keyPair.destroy();
            slot.activeCredential = Option.none();
          }
        } else {
          // Restored session expired while offline/asleep: destroy key and re-pair cleanly.
          candidate.keyPair.destroy();
        }
      }
    }

    return yield* performSilentRePair(slot, true);
  });

  const silentRePair = Effect.fn("NativeChatSession.silentRePair")(function* (
    environmentId: string,
  ) {
    const slot = yield* requireSlot(environmentId);
    return yield* performSilentRePair(slot, true);
  });

  const renewAccessToken = Effect.fn("NativeChatSession.renewAccessToken")(function* (
    environmentId: string,
  ) {
    const slot = yield* requireSlot(environmentId);
    return yield* performAccessTokenRenewal(slot);
  });

  const refreshThreads = Effect.fn("NativeChatSession.refreshThreads")(function* (
    environmentId?: string,
  ) {
    if (environmentId !== undefined) {
      const slot = slots.get(environmentId);
      if (slot === undefined) return;
      yield* refreshSlotThreads(slot, "none", true).pipe(Effect.ignore);
      return;
    }
    yield* Effect.forEach(
      [...slots.values()],
      (slot) => refreshSlotThreads(slot, "none", true).pipe(Effect.ignore),
      { concurrency: "unbounded" },
    );
  });

  const loadOlderThreads = Effect.fn("NativeChatSession.loadOlderThreads")(function* (
    environmentId: string,
  ) {
    const slot = slots.get(environmentId);
    if (slot === undefined) return;
    yield* slot.threadsRefreshLock
      .withPermits(1)(loadOlderSlotThreadsLocked(slot, "none", true))
      .pipe(Effect.ignore);
  });

  const searchThreads = Effect.fn("NativeChatSession.searchThreads")(function* (
    environmentId: string,
    rawQuery: string,
  ) {
    const slot = slots.get(environmentId);
    if (slot === undefined) return;
    const trimmed = rawQuery.trim().slice(0, THREAD_SEARCH_MAX_LENGTH);
    if (trimmed === "") {
      slot.searchSeq += 1;
      const previousFamily = slot.searchFamilyFiber;
      slot.searchFamilyFiber = Option.none();
      yield* cancelFiberNonBlocking(previousFamily);
      yield* slot.swapLock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            slot.search = undefined;
            yield* syncConnectedState(slot);
          }),
        ),
      );
      return;
    }
    if (trimmed.length < THREAD_SEARCH_MIN_LENGTH) {
      return;
    }
    if (signedOut || Option.isNone(slot.activeCredential) || Option.isNone(slot.activeWs)) {
      return;
    }
    const credential = slot.activeCredential.value;
    const ws = slot.activeWs.value.ws;
    const startedSignOutEpoch = globalSignOutEpoch;
    const startedWipeEpoch = slot.wipeEpoch;
    slot.searchSeq += 1;
    const startedSearchSeq = slot.searchSeq;
    const previousFamily = slot.searchFamilyFiber;
    slot.searchFamilyFiber = Option.none();
    yield* cancelFiberNonBlocking(previousFamily);
    const isCredentialFenced = () =>
      signedOut ||
      globalSignOutEpoch !== startedSignOutEpoch ||
      slot.wipeEpoch !== startedWipeEpoch ||
      Option.isNone(slot.activeCredential) ||
      slot.activeCredential.value !== credential;
    const isResultStale = () => isCredentialFenced() || slot.searchSeq !== startedSearchSeq;

    slot.rpcSeq += 1;
    const requestId = `search-${slot.rpcSeq}`;
    const truncatedCutoffIso = slot.threadsSnapshotTruncated
      ? DateTime.formatIso(DateTime.makeUnsafe(yield* nowMs))
      : undefined;
    const olderSettledBefore = truncatedCutoffIso ?? slot.olderSettledBefore;
    const encoded = encodeSearchThreadsRpcRequest(requestId, trimmed, {
      ...(olderSettledBefore === undefined ? {} : { olderSettledBefore }),
      ...(slot.threadsSnapshotTruncated ? { includeActiveTitles: true } : {}),
      limit: WS_RPC_PAGE_LIMIT,
    });
    if (Option.isNone(encoded)) return;

    const outcome = yield* sendWsRpc(slot, requestId, encoded.value, ws);
    if (isCredentialFenced()) return;

    // Authorization refusal applies to the active credential even if search was cleared or superseded.
    if (outcome._tag === "Failure" && outcome.authStatus !== undefined) {
      yield* applyClassification(slot, classifyHttpStatus(outcome.authStatus), true, "none").pipe(
        Effect.ignore,
      );
      return;
    }
    if (isResultStale()) return;

    if (outcome._tag === "Success") {
      const parsed = parseSearchThreadsResponse(outcome.value, slot.availableThreads);
      if (Option.isSome(parsed)) {
        let resolvedTitles: Option.Option<ReadonlyMap<string, string>> = Option.none();
        if (parsed.value.unresolvedMatchIds.length > 0) {
          slot.rpcSeq += 1;
          const titlesRequestId = `titles-${slot.rpcSeq}`;
          const titlesEncoded = encodeGetThreadTitlesRpcRequest(
            titlesRequestId,
            parsed.value.unresolvedMatchIds,
          );
          if (Option.isSome(titlesEncoded)) {
            const titlesOutcome = yield* sendWsRpc(slot, titlesRequestId, titlesEncoded.value, ws);
            if (isCredentialFenced()) return;
            if (titlesOutcome._tag === "Failure" && titlesOutcome.authStatus !== undefined) {
              yield* applyClassification(
                slot,
                classifyHttpStatus(titlesOutcome.authStatus),
                true,
                "none",
              ).pipe(Effect.ignore);
              return;
            }
            if (isResultStale()) return;
            if (titlesOutcome._tag === "Success") {
              resolvedTitles = parseThreadTitlesResult(titlesOutcome.value);
            }
          }
        }

        // Publish local + `getThreadTitles` results immediately so slow or unresponsive
        // `getThreadFamily` lookups never block the search UI.
        const parsedResponse = parsed.value;
        const finalResolvedTitles = resolvedTitles;
        const published = yield* slot.swapLock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (isResultStale()) return false;
              const localMatches = matchLocalThreadTitles(
                slot.availableThreads,
                trimmed,
                WS_RPC_PAGE_LIMIT,
              );
              const results = combineSearchThreadsResults({
                localMatches,
                response: parsedResponse,
                resolvedTitles: finalResolvedTitles,
                limit: WS_RPC_PAGE_LIMIT,
              });
              slot.search = { query: trimmed, results };
              yield* syncConnectedState(slot);
              return true;
            }),
          ),
        );
        if (!published || parsedResponse.unresolvedMatchIds.length === 0) {
          return;
        }

        // Enrich unresolved search hits with real thread `updatedAt` in the background via bounded
        // `getThreadFamily` calls (prioritizing colliding titles, never using `messageCreatedAt`).
        const titlesMap = Option.getOrUndefined(finalResolvedTitles);
        const candidateIds =
          titlesMap !== undefined
            ? parsedResponse.unresolvedMatchIds.filter((id) => titlesMap.has(id))
            : parsedResponse.unresolvedMatchIds;
        if (candidateIds.length === 0) {
          return;
        }
        const titleCounts = new Map<string, number>();
        const seenForCount = new Set<string>();
        const countTitle = (id: string, title: string) => {
          if (seenForCount.has(id)) return;
          seenForCount.add(id);
          const normalized = title.trim();
          titleCounts.set(normalized, (titleCounts.get(normalized) ?? 0) + 1);
        };
        for (const entry of matchLocalThreadTitles(
          slot.availableThreads,
          trimmed,
          WS_RPC_PAGE_LIMIT,
        )) {
          countTitle(entry.threadId, entry.title);
        }
        for (const entry of parsedResponse.serverThreads) {
          countTitle(entry.threadId, entry.title);
        }
        for (const entry of parsedResponse.matchedThreads) {
          countTitle(entry.threadId, entry.title);
        }
        for (const id of candidateIds) {
          countTitle(id, titlesMap?.get(id) ?? "");
        }
        const collidingIds: Array<string> = [];
        const uniqueIds: Array<string> = [];
        for (const id of candidateIds) {
          const title = (titlesMap?.get(id) ?? "").trim();
          if ((titleCounts.get(title) ?? 0) > 1) {
            collidingIds.push(id);
          } else {
            uniqueIds.push(id);
          }
        }
        const prioritizedIds = [...collidingIds, ...uniqueIds];
        const resolvedShells = new Map<string, NativeChatThreadSummary>();
        let selfFiber: Fiber.Fiber<unknown, unknown> | undefined;
        const enrichFiber = yield* Effect.gen(function* () {
          const familyDeadlineMs = (yield* Clock.currentTimeMillis) + WS_RPC_FAMILY_BUDGET_MS;
          let familyLookups = 0;
          for (const threadId of prioritizedIds) {
            if (familyLookups >= MAX_THREAD_FAMILY_LOOKUPS) break;
            if (resolvedShells.has(threadId)) continue;
            if (isResultStale()) return;
            const remainingMs = familyDeadlineMs - (yield* Clock.currentTimeMillis);
            if (remainingMs <= 0) break;
            slot.rpcSeq += 1;
            const familyRequestId = `family-${slot.rpcSeq}`;
            const familyEncoded = encodeGetThreadFamilyRpcRequest(familyRequestId, threadId);
            if (Option.isNone(familyEncoded)) continue;
            familyLookups += 1;
            const familyOutcome = yield* sendWsRpc(
              slot,
              familyRequestId,
              familyEncoded.value,
              ws,
              Duration.millis(remainingMs),
            );
            if (isCredentialFenced()) return;
            if (familyOutcome._tag === "Failure" && familyOutcome.authStatus !== undefined) {
              yield* applyClassification(
                slot,
                classifyHttpStatus(familyOutcome.authStatus),
                true,
                "none",
              ).pipe(Effect.ignore, Effect.forkIn(managerScope));
              return;
            }
            if (isResultStale()) return;
            if (familyOutcome._tag === "Timeout" || familyOutcome._tag === "Closed") break;
            if (familyOutcome._tag === "Success") {
              const familyThreads = parseThreadFamilyResult(familyOutcome.value);
              if (Option.isSome(familyThreads) && familyThreads.value.length > 0) {
                for (const entry of familyThreads.value) {
                  resolvedShells.set(entry.threadId, entry);
                }
                yield* slot.swapLock.withPermits(1)(
                  Effect.uninterruptible(
                    Effect.gen(function* () {
                      if (isResultStale()) return;
                      const updatedAvailable: Array<NativeChatThreadSummary> = [];
                      for (const existing of slot.availableThreads) {
                        const enriched =
                          existing.updatedAt === undefined
                            ? resolvedShells.get(existing.threadId)
                            : undefined;
                        updatedAvailable.push(enriched ?? existing);
                      }
                      slot.availableThreads = updatedAvailable;
                      const localMatches = matchLocalThreadTitles(
                        slot.availableThreads,
                        trimmed,
                        WS_RPC_PAGE_LIMIT,
                      );
                      const results = combineSearchThreadsResults({
                        localMatches,
                        response: parsedResponse,
                        resolvedTitles: finalResolvedTitles,
                        resolvedShells,
                        limit: WS_RPC_PAGE_LIMIT,
                      });
                      slot.search = { query: trimmed, results };
                      yield* syncConnectedState(slot);
                    }),
                  ),
                );
              }
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (
                Option.isSome(slot.searchFamilyFiber) &&
                slot.searchFamilyFiber.value === selfFiber
              ) {
                slot.searchFamilyFiber = Option.none();
              }
            }),
          ),
          Effect.forkIn(managerScope),
        );
        selfFiber = enrichFiber;
        slot.searchFamilyFiber = Option.some(enrichFiber);
        return;
      }
    }

    yield* slot.swapLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (isResultStale()) return;
          slot.search = { query: trimmed, results: [], failed: true };
          yield* syncConnectedState(slot);
        }),
      ),
    );
  });

  const subscribeThread = Effect.fn("NativeChatSession.subscribeThread")(function* (
    environmentId: string,
    threadId: string,
  ) {
    const slot = yield* requireSlot(environmentId);
    slot.activeThreads.add(threadId);
    // Preserve human title/updatedAt for a thread discovered via search even after clearing search.
    const fromSearch = slot.search?.results.find((entry) => entry.threadId === threadId);
    if (
      fromSearch !== undefined &&
      !slot.availableThreads.some((entry) => entry.threadId === threadId)
    ) {
      slot.availableThreads = mergeThreadEntries([fromSearch], slot.availableThreads);
    }
    if (Option.isSome(slot.activeWs)) {
      const encoded = encodeThreadSubscribeFrame({ type: "subscribe", threadId });
      if (Option.isSome(encoded)) {
        yield* slot.activeWs.value.ws.send(encoded.value).pipe(
          Effect.mapError(
            (error) =>
              new NativeChatSessionError({
                reason: "outage",
                environmentId,
                detail: error.message,
              }),
          ),
        );
      }
      yield* syncConnectedState(slot);
    }
  });

  const sendThreadMessage = Effect.fn("NativeChatSession.sendThreadMessage")(function* (
    environmentId: string,
    threadId: string,
    payload: string,
  ) {
    const slot = yield* requireSlot(environmentId);
    if (Option.isNone(slot.activeWs)) {
      return yield* new NativeChatSessionError({ reason: "not-connected", environmentId });
    }
    const encoded = encodeThreadMessageFrame({ type: "message", threadId, payload });
    if (Option.isNone(encoded)) {
      return yield* new NativeChatSessionError({ reason: "outage", environmentId });
    }
    yield* slot.activeWs.value.ws.send(encoded.value).pipe(
      Effect.mapError(
        (error) =>
          new NativeChatSessionError({
            reason: "outage",
            environmentId,
            detail: error.message,
          }),
      ),
    );
  });

  const disconnect = Effect.fn("NativeChatSession.disconnect")(function* (
    environmentId: string,
    disconnectOptions?: { readonly removeIfWiped?: boolean },
  ) {
    const slot = yield* requireSlot(environmentId);
    const active = slot.activeCredential;
    const wipeError = yield* wipeSlotCredentials(
      slot,
      { phase: "idle" },
      disconnectOptions?.removeIfWiped === true
        ? () => {
            if (slots.get(environmentId) === slot) {
              slots.delete(environmentId);
            }
          }
        : undefined,
    );
    if (Option.isSome(active)) {
      active.value.keyPair.destroy();
    }
    if (Option.isSome(wipeError)) {
      return yield* new NativeChatSessionError({
        reason: "wipe-failed",
        environmentId,
        detail: wipeError.value,
      });
    }
    yield* retryPendingWipes();
  });

  const handleSystemWake = Effect.fn("NativeChatSession.handleSystemWake")(function* (
    environmentId: string,
  ) {
    const slot = yield* requireSlot(environmentId);
    if (Option.isNone(slot.activeCredential)) return;
    const credential = slot.activeCredential.value;
    const currentMs = yield* nowMs;
    if (currentMs >= credential.sessionExpiresAtMs) {
      yield* expireActiveCredential(slot, credential.generation);
      yield* performSilentRePair(slot, true).pipe(Effect.ignore);
      return;
    }
    const backwardJump = currentMs < slot.lastObservedWallMs - CLOCK_BACKWARD_TOLERANCE_MS;
    const unboundedRemaining =
      credential.sessionExpiresAtMs - currentMs > MAX_CHAT_SESSION_TTL_MS + CLOCK_SKEW_MS;
    const pastRePairWindow = currentMs >= credential.sessionExpiresAtMs - rePairLeadMs;
    if (backwardJump || unboundedRemaining || pastRePairWindow) {
      yield* performSilentRePair(slot, true).pipe(Effect.ignore);
      return;
    }
    slot.lastObservedWallMs = Math.max(slot.lastObservedWallMs, currentMs);
    if (currentMs >= credential.accessTokenExpiresAtMs - renewLeadMs) {
      yield* performAccessTokenRenewal(slot).pipe(Effect.ignore);
      return;
    }
    yield* scheduleNextMaintenance(slot);
  });

  const snapshot = Effect.fn("NativeChatSession.snapshot")(function* (environmentId: string) {
    const slot = yield* requireSlot(environmentId);
    return yield* snapshotOf(slot);
  });

  const listSnapshots = Effect.suspend(() => Effect.forEach([...slots.values()], snapshotOf));

  const changes = Effect.fn("NativeChatSession.changes")(function* (environmentId: string) {
    const slot = yield* requireSlot(environmentId);
    return SubscriptionRef.changes(slot.stateRef);
  });

  const diagnostics = Effect.fn("NativeChatSession.diagnostics")(function* (environmentId: string) {
    const slot = yield* requireSlot(environmentId);
    return {
      credentialGeneration: slot.credentialGeneration,
      staleRenewalsDiscarded: slot.staleRenewalsDiscarded,
      revokedSessions: [...slot.revokedSessions],
      activeKeyDestroyed: Option.match(slot.activeCredential, {
        onNone: () => undefined,
        onSome: (credential) => credential.keyPair.isDestroyed(),
      }),
      wipeErrors: [...slot.wipeErrors],
    } satisfies NativeChatSessionDiagnostics;
  });

  const getActiveGrant = Effect.fn("NativeChatSession.getActiveGrant")(function* (
    environmentId: string,
  ) {
    const slot = slots.get(environmentId);
    if (slot === undefined || Option.isNone(slot.activeCredential)) {
      return Option.none<ActiveChatGrant>();
    }
    const credential = slot.activeCredential.value;
    if (credential.keyPair.isDestroyed()) {
      return Option.none<ActiveChatGrant>();
    }
    const currentMs = yield* nowMs;
    if (currentMs >= credential.sessionExpiresAtMs) {
      return Option.none<ActiveChatGrant>();
    }
    return Option.some<ActiveChatGrant>({
      target: slot.target,
      accessToken: credential.accessToken,
      gatewayLeaseId: credential.gatewayLeaseId,
      dpopKeyPair: credential.keyPair,
      generation: credential.generation,
    });
  });

  const reportUpstreamRefusal = Effect.fn("NativeChatSession.reportUpstreamRefusal")(function* (
    environmentId: string,
    generation: number,
    status: 401 | 403 | 409,
  ) {
    const slot = slots.get(environmentId);
    if (slot === undefined || Option.isNone(slot.activeCredential)) return;
    if (slot.activeCredential.value.generation !== generation) return;
    const reason = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "conflict";
    yield* wipeSlotCredentials(slot, { phase: "refused", status, reason });
  });

  const onCredentialsInvalidated: NativeChatSessionShape["onCredentialsInvalidated"] = (
    listener,
  ) => {
    invalidationListeners.add(listener);
    return () => {
      invalidationListeners.delete(listener);
    };
  };

  return {
    registerEnvironment,
    connect,
    silentRePair,
    renewAccessToken,
    refreshThreads,
    loadOlderThreads,
    searchThreads,
    subscribeThread,
    sendThreadMessage,
    disconnect,
    hasPendingWipeFailures: Effect.sync(hasUnresolvedWipe),
    retryPendingWipes: retryPendingWipes(),
    handleSystemWake,
    handleSignOut,
    snapshot,
    listSnapshots,
    changes,
    diagnostics,
    getActiveGrant,
    reportUpstreamRefusal,
    onCredentialsInvalidated,
  } satisfies NativeChatSessionShape;
});
