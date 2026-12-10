// @effect-diagnostics-next-line nodeBuiltinImport:off - Static boundary assertions on source files and temp directory checks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Paths for static boundary checks and temp dirs.
import * as NodePath from "node:path";

import { NodeFileSystem, NodePath as EffectNodePath } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { AuthUnreachableError, SignedOutError, type AuthState } from "./AuthClient.ts";
import {
  DEFAULT_REPAIR_LEAD_MS,
  make,
  NativeChatPairingAuthError,
  NativeChatSession,
  NativeChatSessionError,
  RETRY_BACKOFF_MS,
  WS_RPC_FAMILY_BUDGET_MS,
  type NativeChatEnvironmentSnapshot,
  type NativeChatPairingAuth,
  type NativeChatSessionDiagnostics,
  type NativeChatSessionOptions,
  type NativeChatSessionShape,
  type NativeChatState,
} from "./NativeChatSession.ts";
import {
  MAX_CHAT_SESSION_TTL_MS,
  MAX_THREAD_FAMILY_LOOKUPS,
  NativeChatTransportError,
  type DpopKeyPair,
  type EnvironmentChatTarget,
  type NativeChatTransportShape,
  type NativeChatWebSocket,
  type NativeChatWebSocketClose,
} from "./NativeChatTransport.ts";
import type { Keystore } from "./NodeKeys.ts";

const TARGET: EnvironmentChatTarget = {
  environmentId: "env-session-01",
  chatOrigin: "https://t3code.env-session-01.example.lazurio.io",
};

const BASE_NOW_MS = 1_760_000_000_000;
const FileSystemLayer = Layer.mergeAll(NodeFileSystem.layer, EffectNodePath.layer);
const isNativeChatSessionError = Schema.is(NativeChatSessionError);

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lazurio-chat-session-"))),
    use,
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

const makeMemoryKeystore = (options: { failSeal?: () => boolean } = {}): Keystore => ({
  available: () => true,
  backend: () => undefined,
  seal: (text) => {
    if (options.failSeal?.() === true) throw new Error("sealed write forced failure");
    return Buffer.from(`sealed:${text}`, "utf8");
  },
  open: (sealed) => {
    const raw = Buffer.from(sealed).toString("utf8");
    if (!raw.startsWith("sealed:")) throw new Error("corrupt sealed payload");
    return raw.slice("sealed:".length);
  },
});

interface FakeSocketHandle {
  readonly ws: NativeChatWebSocket;
  readonly sent: Array<string>;
  readonly keyPair: DpopKeyPair;
  readonly pushMessage: (payload: string) => void;
  readonly serverClose: (code: number, reason: string) => Effect.Effect<void>;
}

const makeFakeSocket = (keyPair: DpopKeyPair) =>
  Effect.gen(function* () {
    const sent: Array<string> = [];
    const inbox = yield* Queue.unbounded<string>();
    const closedDeferred = yield* Deferred.make<NativeChatWebSocketClose>();
    let closed = false;
    const serverClose = (code: number, reason: string) =>
      Effect.sync(() => {
        if (closed) return;
        closed = true;
        Deferred.doneUnsafe(closedDeferred, Effect.succeed({ code, reason }));
      });
    const pushMessage = (payload: string) => {
      if (!closed) Queue.offerUnsafe(inbox, payload);
    };
    const ws: NativeChatWebSocket = {
      redactedUrl: `wss://t3code.env-session-01.example.lazurio.io/ws`,
      send: (payload) =>
        Effect.suspend(() => {
          if (closed) {
            return Effect.fail(new NativeChatTransportError({ reason: "websocket-closed" }));
          }
          sent.push(typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8"));
          return Effect.void;
        }),
      messages: Stream.fromQueue(inbox),
      frames: Stream.fromQueue(inbox),
      close: (code = 1000, reason = "") => serverClose(code, reason),
      awaitClose: Deferred.await(closedDeferred),
    };
    return { ws, sent, keyPair, pushMessage, serverClose } satisfies FakeSocketHandle;
  });

interface Harness {
  readonly authRef: SubscriptionRef.SubscriptionRef<AuthState>;
  readonly auth: NativeChatPairingAuth;
  readonly transport: NativeChatTransportShape;
  readonly sockets: Array<FakeSocketHandle>;
  readonly keysSeen: Array<DpopKeyPair>;
  readonly pairedKeyThumbprints: Array<string>;
  readonly revokeCalls: Array<{
    readonly sessionId: string;
    readonly authenticatorToken: string;
  }>;
  readonly state: {
    nowMs: number;
    pairCount: number;
    exchangeCount: number;
    ticketCount: number;
    authMode: "ok" | "scope-not-granted" | "signed-out" | "unreachable" | "unauthorized";
    authSessionId: string | undefined;
    pairStatus: number;
    pairErrorCode: string | undefined;
    pairUnsupportedGateway: boolean;
    exchangeStatus: number;
    ticketStatus: number;
    ticketErrorCode: string | undefined;
    listThreadsStatus: number;
    listedThreads: ReadonlyArray<{
      readonly threadId: string;
      readonly title: string;
      readonly updatedAt?: string;
    }>;
    listedOlderSettled: { readonly before: string; readonly count: number } | undefined;
    listedSnapshotTruncated: boolean;
    onWsSend: ((payload: string, reply: (frame: string) => void) => void) | undefined;
    accessTokenTtlMs: number;
    sessionTtlMs: number;
    gateFirstExchange: Deferred.Deferred<void> | undefined;
    enteredFirstExchange: Deferred.Deferred<void> | undefined;
    gateNextPair: Deferred.Deferred<void> | undefined;
    enteredNextPair: Deferred.Deferred<void> | undefined;
    gateNextTicket: Deferred.Deferred<void> | undefined;
    enteredNextTicket: Deferred.Deferred<void> | undefined;
    gateNextSend: Deferred.Deferred<void> | undefined;
    enteredNextSend: Deferred.Deferred<void> | undefined;
    interruptedNextSend: Deferred.Deferred<void> | undefined;
  };
  readonly resolveSessionId: NonNullable<NativeChatSessionOptions["resolveSessionId"]>;
}

const makeHarness = Effect.fn("NativeChatSessionTest.makeHarness")(function* () {
  const authRef = yield* SubscriptionRef.make<AuthState>("signedIn");
  const sockets: Array<FakeSocketHandle> = [];
  const keysSeen: Array<DpopKeyPair> = [];
  const pairedKeyThumbprints: Array<string> = [];
  const revokeCalls: Array<{
    readonly sessionId: string;
    readonly authenticatorToken: string;
  }> = [];
  const tokenToSessionId = new Map<string, string>();
  const state: Harness["state"] = {
    nowMs: BASE_NOW_MS,
    pairCount: 0,
    exchangeCount: 0,
    ticketCount: 0,
    authMode: "ok",
    authSessionId: "auth-session-1",
    pairStatus: 200,
    pairErrorCode: undefined,
    pairUnsupportedGateway: false,
    exchangeStatus: 200,
    ticketStatus: 200,
    ticketErrorCode: undefined,
    listThreadsStatus: 200,
    listedThreads: [
      { threadId: "thread-plan", title: "Quarterly planning" },
      { threadId: "thread-release", title: "Release preparation" },
    ],
    listedOlderSettled: undefined,
    listedSnapshotTruncated: false,
    onWsSend: undefined,
    accessTokenTtlMs: 5 * 60 * 1000,
    sessionTtlMs: MAX_CHAT_SESSION_TTL_MS,
    gateFirstExchange: undefined,
    enteredFirstExchange: undefined,
    gateNextPair: undefined,
    enteredNextPair: undefined,
    gateNextTicket: undefined,
    enteredNextTicket: undefined,
    gateNextSend: undefined,
    enteredNextSend: undefined,
    interruptedNextSend: undefined,
  };

  const auth: NativeChatPairingAuth = {
    state: SubscriptionRef.get(authRef),
    changes: SubscriptionRef.changes(authRef),
    sessionId: Effect.sync(() => Option.fromNullishOr(state.authSessionId)),
    nativeChatPairingToken: Effect.suspend((): NativeChatPairingAuth["nativeChatPairingToken"] => {
      switch (state.authMode) {
        case "scope-not-granted":
          return Effect.fail(new NativeChatPairingAuthError({ reason: "scope-not-granted" }));
        case "signed-out":
          return Effect.fail(new SignedOutError({}));
        case "unreachable":
          return Effect.fail(new AuthUnreachableError({ operation: "refresh", status: 503 }));
        case "unauthorized":
          return Effect.fail(
            new NativeChatPairingAuthError({ reason: "unauthorized", status: 401 }),
          );
        case "ok":
          return Effect.succeed(Redacted.make(`pairing-token-${state.pairCount + 1}`));
      }
    }),
  };

  const transport: NativeChatTransportShape = {
    pair: (target, _token, dpopKeyPair) =>
      Effect.gen(function* () {
        pairedKeyThumbprints.push(dpopKeyPair.thumbprint);
        const gate = state.gateNextPair;
        const entered = state.enteredNextPair;
        if (gate !== undefined) {
          state.gateNextPair = undefined;
          state.enteredNextPair = undefined;
          if (entered !== undefined) yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(gate);
        }
        state.pairCount += 1;
        if (state.pairUnsupportedGateway) {
          return yield* new NativeChatTransportError({
            reason: "unsupported-gateway",
            url: target.chatOrigin,
            detail: "unsupported gateway version",
          });
        }
        if (state.pairStatus !== 200) {
          return yield* new NativeChatTransportError({
            reason: "http-status",
            status: state.pairStatus,
            url: target.chatOrigin,
            ...(state.pairErrorCode === undefined ? {} : { errorCode: state.pairErrorCode }),
          });
        }
        return {
          environmentId: target.environmentId,
          chatOrigin: target.chatOrigin,
          credential: Redacted.make(`boot-cred-${state.pairCount}`),
          expiresAtMs: state.nowMs + 60_000,
          leaseExpiresAtMs: state.nowMs + 240_000,
          sessionExpiresAtMs: state.nowMs + state.sessionTtlMs,
        };
      }),

    exchangeBootstrap: (target, pairing, dpopKeyPair) =>
      Effect.gen(function* () {
        keysSeen.push(dpopKeyPair);
        const gate = state.gateFirstExchange;
        const entered = state.enteredFirstExchange;
        if (gate !== undefined) {
          state.gateFirstExchange = undefined;
          state.enteredFirstExchange = undefined;
          if (entered !== undefined) yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(gate);
        }
        state.exchangeCount += 1;
        if (state.exchangeStatus !== 200) {
          return yield* new NativeChatTransportError({
            reason: "http-status",
            status: state.exchangeStatus,
            url: target.chatOrigin,
          });
        }
        const tokenValue = `access-token-${state.exchangeCount}`;
        const sessionId = `session-${state.exchangeCount}`;
        tokenToSessionId.set(tokenValue, sessionId);
        return {
          accessToken: Redacted.make(tokenValue),
          accessTokenExpiresAtMs: Math.min(
            state.nowMs + state.accessTokenTtlMs,
            pairing.sessionExpiresAtMs,
          ),
          scope: "orchestration:read orchestration:operate",
        };
      }),

    revokeClientSession: (_target, sessionId, _dpopKeyPair, accessToken) =>
      Effect.sync(() => {
        revokeCalls.push({
          sessionId,
          authenticatorToken: Redacted.value(accessToken),
        });
        return true;
      }),

    issueWebSocketTicketFor: (target, _accessToken, _dpopKeyPair, _use) =>
      Effect.gen(function* () {
        state.ticketCount += 1;
        if (state.ticketStatus !== 200) {
          return yield* new NativeChatTransportError({
            reason: "http-status",
            status: state.ticketStatus,
            url: target.chatOrigin,
            ...(state.ticketErrorCode === undefined ? {} : { errorCode: state.ticketErrorCode }),
          });
        }
        return {
          ticket: Redacted.make(`ws-ticket-${state.ticketCount}`),
          expiresAtMs: state.nowMs + 30_000,
        };
      }),

    issueWebSocketTicket: (target) =>
      Effect.gen(function* () {
        const gate = state.gateNextTicket;
        const entered = state.enteredNextTicket;
        if (gate !== undefined) {
          state.gateNextTicket = undefined;
          state.enteredNextTicket = undefined;
          if (entered !== undefined) yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(gate);
        }
        state.ticketCount += 1;
        if (state.ticketStatus !== 200) {
          return yield* new NativeChatTransportError({
            reason: "http-status",
            status: state.ticketStatus,
            url: target.chatOrigin,
            ...(state.ticketErrorCode === undefined ? {} : { errorCode: state.ticketErrorCode }),
          });
        }
        return {
          ticket: Redacted.make(`ws-ticket-${state.ticketCount}`),
          expiresAtMs: state.nowMs + 30_000,
        };
      }),

    listThreads: (target) =>
      Effect.gen(function* () {
        if (state.listThreadsStatus !== 200) {
          return yield* new NativeChatTransportError({
            reason: "http-status",
            status: state.listThreadsStatus,
            url: target.chatOrigin,
          });
        }
        return {
          threads: state.listedThreads,
          ...(state.listedOlderSettled === undefined
            ? {}
            : { olderSettled: state.listedOlderSettled }),
          ...(state.listedSnapshotTruncated ? { snapshotTruncated: true } : {}),
        };
      }),

    requestAuthenticatedHttp: (target) =>
      Effect.fail(
        new NativeChatTransportError({
          reason: "http-status",
          status: 501,
          url: target.chatOrigin,
        }),
      ),

    connectWebSocketPath: (_target, _ticket, dpopKeyPair) =>
      makeFakeSocket(dpopKeyPair).pipe(Effect.map((handle) => handle.ws)),

    connectWebSocket: (_target, _ticket, dpopKeyPair) =>
      Effect.gen(function* () {
        const handle = yield* makeFakeSocket(dpopKeyPair);
        const origSend = handle.ws.send;
        const wrappedWs: NativeChatWebSocket = {
          ...handle.ws,
          send: (payload) =>
            Effect.gen(function* () {
              const gate = state.gateNextSend;
              const entered = state.enteredNextSend;
              const interrupted = state.interruptedNextSend;
              if (gate !== undefined) {
                state.gateNextSend = undefined;
                state.enteredNextSend = undefined;
                state.interruptedNextSend = undefined;
                if (entered !== undefined) yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(gate).pipe(
                  Effect.onInterrupt(() =>
                    interrupted !== undefined
                      ? Deferred.succeed(interrupted, undefined)
                      : Effect.void,
                  ),
                );
              }
              yield* origSend(payload);
              state.onWsSend?.(
                typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8"),
                handle.pushMessage,
              );
            }),
        };
        const wrappedHandle: FakeSocketHandle = { ...handle, ws: wrappedWs };
        sockets.push(wrappedHandle);
        return wrappedWs;
      }),
  };

  const resolveSessionId: NonNullable<NativeChatSessionOptions["resolveSessionId"]> = (
    _target,
    accessToken,
  ) => Effect.sync(() => Option.fromNullishOr(tokenToSessionId.get(Redacted.value(accessToken))));

  return {
    authRef,
    auth,
    transport,
    sockets,
    keysSeen,
    pairedKeyThumbprints,
    revokeCalls,
    state,
    resolveSessionId,
  } satisfies Harness;
});

describe("NativeChatSession", () => {
  it.effect(
    "connects, seals credentials with 0o600, restores across restarts, and executes atomic <8h silent re-pair with gen N+1 revocation of gen N",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();
          const revokedEvents: Array<string> = [];

          // 1. Initial connect & thread subscription
          const firstManager: NativeChatSessionShape = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
            onSessionRevoked: (_env, sessionId) => revokedEvents.push(sessionId),
          });
          const sessionLayer = Layer.succeed(NativeChatSession, firstManager);

          const initial: NativeChatEnvironmentSnapshot = yield* Effect.gen(function* () {
            const service = yield* NativeChatSession;
            const snap = yield* service.connect(TARGET);
            yield* service.subscribeThread(TARGET.environmentId, "thread-alpha");
            yield* service.sendThreadMessage(TARGET.environmentId, "thread-alpha", "hello");
            const all = yield* service.listSnapshots;
            assert.strictEqual(all.length, 1);
            return snap;
          }).pipe(Effect.provide(sessionLayer));

          assert.strictEqual(initial.credentialGeneration, 1);
          assert.strictEqual(initial.state.phase, "connected");
          assert.strictEqual(harness.state.pairCount, 1);
          const firstKey = harness.keysSeen[0];
          assert.isDefined(firstKey);
          assert.isFalse(firstKey?.isDestroyed() ?? true);

          // Verify sealed file exists on disk with 0o600 permissions and no plaintext access token
          const files = NodeFS.readdirSync(storageDir);
          assert.strictEqual(files.length, 1);
          const sealedPath = NodePath.join(storageDir, files[0] ?? "");
          const mode = NodeFS.statSync(sealedPath).mode & 0o777;
          assert.include([0o600, 0o666], mode);

          // 2. Explicit silent re-pair: rotates keypair, reconnects WS, resubscribes thread-alpha,
          // revokes gen-1 session authenticated with gen-2 token, destroys gen-1 key.
          const afterSwap = yield* firstManager.silentRePair(TARGET.environmentId);
          assert.strictEqual(afterSwap.credentialGeneration, 2);
          assert.strictEqual(afterSwap.state.phase, "connected");
          if (afterSwap.state.phase === "connected") {
            assert.deepStrictEqual(afterSwap.state.activeThreads, ["thread-alpha"]);
          }
          assert.isTrue(firstKey?.isDestroyed() ?? false);
          assert.deepStrictEqual(revokedEvents, ["session-1"]);
          assert.strictEqual(harness.revokeCalls.length, 1);
          assert.strictEqual(harness.revokeCalls[0]?.sessionId, "session-1");
          assert.strictEqual(harness.revokeCalls[0]?.authenticatorToken, "access-token-2");
          const secondSocket = harness.sockets[1];
          assert.isDefined(secondSocket);
          assert.include(
            secondSocket?.sent ?? [],
            JSON.stringify({ type: "subscribe", threadId: "thread-alpha" }),
          );

          const diag: NativeChatSessionDiagnostics = yield* firstManager.diagnostics(
            TARGET.environmentId,
          );
          assert.strictEqual(diag.credentialGeneration, 2);
          assert.deepStrictEqual(diag.revokedSessions, ["session-1"]);
          assert.strictEqual(diag.activeKeyDestroyed, false);

          // 3. New manager restores sealed gen-2 session from disk without re-pairing
          const pairCountBeforeRestore = harness.state.pairCount;
          const restoredManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          const restored = yield* restoredManager.connect(TARGET);
          assert.strictEqual(restored.credentialGeneration, 2);
          assert.strictEqual(restored.state.phase, "connected");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRestore);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect("schedules proactive <8h silent re-pair via TestClock before the 8-hour ceiling", () =>
    withTempDir((storageDir) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const revokedSession = yield* Deferred.make<string>();
        // Access token lasts the full 8h so maintenance schedules silent re-pair at 7h30m.
        harness.state.accessTokenTtlMs = MAX_CHAT_SESSION_TTL_MS;
        const manager = yield* make({
          auth: harness.auth,
          transport: harness.transport,
          keystore: makeMemoryKeystore(),
          storageDir,
          allowWithoutKeystore: false,
          resolveSessionId: harness.resolveSessionId,
          nowMs: Effect.sync(() => harness.state.nowMs),
          onSessionRevoked: (_env, sessionId) => {
            Deferred.doneUnsafe(revokedSession, Effect.succeed(sessionId));
          },
        });
        yield* manager.connect(TARGET);
        assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 1);

        // Same-key access-token renewal halfway through must NOT slide the <8h key-rotation ceiling.
        const halfMs = 4 * 60 * 60 * 1000;
        harness.state.nowMs += halfMs;
        yield* TestClock.adjust(Duration.millis(halfMs));
        assert.isTrue(yield* manager.renewAccessToken(TARGET.environmentId));
        assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 1);

        const stateChanges = yield* manager.changes(TARGET.environmentId);
        const gen2Fiber = yield* stateChanges.pipe(
          Stream.filter((s: NativeChatState) => s.phase === "connected" && s.generation === 2),
          Stream.runHead,
          Effect.forkChild,
        );

        const remainingWaitMs = MAX_CHAT_SESSION_TTL_MS - DEFAULT_REPAIR_LEAD_MS - halfMs;
        harness.state.nowMs += remainingWaitMs;
        yield* TestClock.adjust(Duration.millis(remainingWaitMs));
        assert.isTrue(Option.isSome(yield* Fiber.join(gen2Fiber)));
        assert.strictEqual(yield* Deferred.await(revokedSession), "session-2");

        const after = yield* manager.snapshot(TARGET.environmentId);
        assert.strictEqual(after.credentialGeneration, 2);
        assert.strictEqual(after.state.phase, "connected");
        assert.strictEqual(harness.revokeCalls[0]?.sessionId, "session-2");
      }),
    ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "enforces 0252 fail-closed wipes on WS 4403 and 4401->403 and applies 15s->30s->60s->120s backoff on Auth outages",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const manager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore: makeMemoryKeystore(),
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* manager.connect(TARGET);
          const ws1 = harness.sockets[0];
          const key1 = harness.keysSeen[0];
          assert.isDefined(ws1);
          assert.isDefined(key1);

          // 1. Server closes WS with 4403 (0252 lease revoked) -> immediate wipe, zero retry
          if (ws1 === undefined) {
            throw new Error("expected initial websocket handle");
          }
          const stateChanges = yield* manager.changes(TARGET.environmentId);
          const refusedFiber = yield* stateChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "refused"),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* ws1.serverClose(4403, "lease revoked");
          const refused = yield* Fiber.join(refusedFiber);
          assert.isTrue(Option.isSome(refused));
          if (Option.isSome(refused) && refused.value.phase === "refused") {
            assert.strictEqual(refused.value.reason, "lease-revoked");
            assert.strictEqual(refused.value.status, 403);
          }
          assert.isTrue(key1?.isDestroyed() ?? false);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          const pairCountAfterRevoke = harness.state.pairCount;
          yield* TestClock.adjust(Duration.minutes(5));
          assert.strictEqual(harness.state.pairCount, pairCountAfterRevoke);

          // 2. Reconnect, then WS 4401 followed by 403 on pairing -> immediate wipe, zero retry
          yield* manager.connect(TARGET);
          const ws2 = harness.sockets[harness.sockets.length - 1];
          const key2 = harness.keysSeen[harness.keysSeen.length - 1];
          if (ws2 === undefined) {
            throw new Error("expected second websocket handle");
          }
          harness.state.pairStatus = 403;
          const refused401Fiber = yield* stateChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "refused"),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* ws2.serverClose(4401, "lease expired");
          const refused401 = yield* Fiber.join(refused401Fiber);
          assert.isTrue(Option.isSome(refused401));
          if (Option.isSome(refused401) && refused401.value.phase === "refused") {
            assert.strictEqual(refused401.value.reason, "forbidden");
            assert.strictEqual(refused401.value.status, 403);
          }
          assert.isTrue(key2?.isDestroyed() ?? false);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          harness.state.pairStatus = 200;

          // 3. Reconnect, then Auth outage -> bounded backoff 15s -> 30s -> 60s -> 120s, then recover
          yield* manager.connect(TARGET);
          harness.state.authMode = "unreachable";
          const outageErr = yield* Effect.flip(manager.silentRePair(TARGET.environmentId));
          assert.strictEqual(outageErr.reason, "outage");

          for (let attempt = 1; attempt <= RETRY_BACKOFF_MS.length; attempt += 1) {
            const snap = yield* manager.snapshot(TARGET.environmentId);
            assert.strictEqual(snap.state.phase, "outage");
            if (snap.state.phase === "outage") {
              assert.strictEqual(snap.state.attempt, attempt);
              assert.strictEqual(snap.state.retryInMs, RETRY_BACKOFF_MS[attempt - 1]);
            }
            if (attempt < RETRY_BACKOFF_MS.length) {
              const nextAttempt = attempt + 1;
              const nextOutageFiber = yield* stateChanges.pipe(
                Stream.filter(
                  (s: NativeChatState) => s.phase === "outage" && s.attempt === nextAttempt,
                ),
                Stream.runHead,
                Effect.forkChild,
              );
              yield* TestClock.adjust(Duration.millis(RETRY_BACKOFF_MS[attempt - 1] ?? 15_000));
              assert.isTrue(Option.isSome(yield* Fiber.join(nextOutageFiber)));
            }
          }

          // Auth returns healthy on next retry -> reconnects cleanly
          harness.state.authMode = "ok";
          const recoveredFiber = yield* stateChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "connected"),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.millis(120_000));
          assert.isTrue(Option.isSome(yield* Fiber.join(recoveredFiber)));
          const recovered = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(recovered.state.phase, "connected");
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "meets the 0252 <= 300s fail-closed revocation SLA on TestClock (revocation -> credentials wiped -> WS closed)",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const SLA_CEILING_MS = 300_000;
          const harness = yield* makeHarness();
          // Mirror the 240s lease window used by native chat pairing.
          harness.state.accessTokenTtlMs = 240_000;
          const manager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore: makeMemoryKeystore(),
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* manager.connect(TARGET);
          const stateChanges = yield* manager.changes(TARGET.environmentId);

          // Case A: Quiet revocation with no WS push (server returns 403 on scheduled renewal).
          const wsQuiet = harness.sockets[harness.sockets.length - 1];
          const keyQuiet = harness.keysSeen[harness.keysSeen.length - 1];
          if (wsQuiet === undefined) {
            throw new Error("expected active websocket handle");
          }
          harness.state.pairStatus = 403;
          const quietRevokedAtMs = yield* Clock.currentTimeMillis;
          const quietRefusedFiber = yield* stateChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "refused"),
            Stream.runHead,
            Effect.forkChild,
          );
          const renewWaitMs = 180_000;
          harness.state.nowMs += renewWaitMs;
          yield* TestClock.adjust(Duration.millis(renewWaitMs));
          const quietRefused = yield* Fiber.join(quietRefusedFiber);
          const quietWipedAtMs = yield* Clock.currentTimeMillis;
          const quietElapsedMs = quietWipedAtMs - quietRevokedAtMs;

          assert.isTrue(Option.isSome(quietRefused));
          assert.isAtMost(quietElapsedMs, SLA_CEILING_MS);
          assert.strictEqual(quietElapsedMs, renewWaitMs);
          assert.isTrue(keyQuiet?.isDestroyed() ?? false);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          const quietClose = yield* wsQuiet.ws.awaitClose;
          assert.strictEqual(quietClose.code, 1000);
          const sendAfterQuietWipe = yield* Effect.flip(
            manager.sendThreadMessage(TARGET.environmentId, "thread-1", "blocked"),
          );
          assert.strictEqual(sendAfterQuietWipe.reason, "not-connected");
          const pairCountAfterQuietWipe = harness.state.pairCount;
          yield* TestClock.adjust(Duration.millis(SLA_CEILING_MS));
          assert.strictEqual(harness.state.pairCount, pairCountAfterQuietWipe);

          // Case B: Active WS 4409 conflict close -> immediate 0ms fail-closed wipe and closure.
          harness.state.pairStatus = 200;
          yield* manager.connect(TARGET);
          const wsConflict = harness.sockets[harness.sockets.length - 1];
          const keyConflict = harness.keysSeen[harness.keysSeen.length - 1];
          if (wsConflict === undefined) {
            throw new Error("expected conflict websocket handle");
          }
          const conflictRevokedAtMs = yield* Clock.currentTimeMillis;
          const conflictRefusedFiber = yield* stateChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "refused"),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* wsConflict.serverClose(4409, "session conflict");
          const conflictRefused = yield* Fiber.join(conflictRefusedFiber);
          const conflictWipedAtMs = yield* Clock.currentTimeMillis;

          assert.isTrue(Option.isSome(conflictRefused));
          if (Option.isSome(conflictRefused) && conflictRefused.value.phase === "refused") {
            assert.strictEqual(conflictRefused.value.reason, "conflict");
            assert.strictEqual(conflictRefused.value.status, 409);
          }
          assert.isAtMost(conflictWipedAtMs - conflictRevokedAtMs, SLA_CEILING_MS);
          assert.strictEqual(conflictWipedAtMs - conflictRevokedAtMs, 0);
          assert.isTrue(keyConflict?.isDestroyed() ?? false);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          const wsSendErr = yield* Effect.flip(wsConflict.ws.send("ping"));
          assert.strictEqual(wsSendErr.reason, "websocket-closed");
          const pairCountAfterConflict = harness.state.pairCount;
          yield* TestClock.adjust(Duration.millis(SLA_CEILING_MS));
          assert.strictEqual(harness.state.pairCount, pairCountAfterConflict);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "handles sleep past expiry, backward wall-clock jumps, concurrent re-pair + sign-out, and stale renewal discard",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const discardedGenerations: Array<number> = [];
          const manager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore: makeMemoryKeystore(),
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
            onStaleRenewalDiscarded: (_env, gen) => discardedGenerations.push(gen),
          });
          yield* manager.connect(TARGET);
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            1,
          );

          // 1. Machine sleep past 8h expiry -> wake triggers re-pair (gen 1 -> gen 2)
          harness.state.nowMs += MAX_CHAT_SESSION_TTL_MS + 60_000;
          yield* manager.handleSystemWake(TARGET.environmentId);
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            2,
          );

          // 2. Backward wall-clock jump (>5s) -> wake triggers immediate re-pair (gen 2 -> gen 3)
          harness.state.nowMs -= 60_000;
          yield* manager.handleSystemWake(TARGET.environmentId);
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            3,
          );

          // 3. Stale gen-3 renewal completes after gen-4 silentRePair -> discarded cleanly
          const enteredRenewal = yield* Deferred.make<void>();
          const releaseRenewal = yield* Deferred.make<void>();
          harness.state.enteredFirstExchange = enteredRenewal;
          harness.state.gateFirstExchange = releaseRenewal;
          const renewalFiber = yield* manager
            .renewAccessToken(TARGET.environmentId)
            .pipe(Effect.forkChild);
          yield* Deferred.await(enteredRenewal);

          // While renewal is paused, run silentRePair -> advances to gen 4
          const afterRePair = yield* manager.silentRePair(TARGET.environmentId);
          assert.strictEqual(afterRePair.credentialGeneration, 4);

          // Unblock the stale gen-3 renewal -> must be discarded
          yield* Deferred.succeed(releaseRenewal, undefined);
          const applied = yield* Fiber.join(renewalFiber);
          assert.isFalse(applied);
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            4,
          );
          assert.isAtLeast(
            (yield* manager.diagnostics(TARGET.environmentId)).staleRenewalsDiscarded,
            1,
          );
          assert.include(discardedGenerations, 3);

          // 4. Concurrent silentRePair + sign-out -> sign-out wins, candidate key destroyed, disk wiped
          const enteredPair = yield* Deferred.make<void>();
          const releasePair = yield* Deferred.make<void>();
          harness.state.enteredNextPair = enteredPair;
          harness.state.gateNextPair = releasePair;
          const swapFiber = yield* manager
            .silentRePair(TARGET.environmentId)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(enteredPair);

          yield* SubscriptionRef.set(harness.authRef, "signedOut");
          yield* manager.handleSignOut;
          yield* Deferred.succeed(releasePair, undefined);
          yield* Fiber.join(swapFiber);

          const postSignOut = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(postSignOut.state.phase, "needs-sign-in");
          if (postSignOut.state.phase === "needs-sign-in") {
            assert.strictEqual(postSignOut.state.reason, "signed-out");
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "handles partial swap failures, duplicate Environments, revoked-while-offline, missing scope, and disconnect",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          let shouldFailSeal = false;
          const keystore = makeMemoryKeystore({ failSeal: () => shouldFailSeal });
          const manager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });

          // 1. Missing lazurio-native-chat-pairing scope -> needs-sign-in (scope-not-granted)
          harness.state.authMode = "scope-not-granted";
          const scopeErr = yield* Effect.flip(manager.connect(TARGET));
          assert.strictEqual(scopeErr.reason, "scope-not-granted");
          const scopeSnap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(scopeSnap.state.phase, "needs-sign-in");
          if (scopeSnap.state.phase === "needs-sign-in") {
            assert.strictEqual(scopeSnap.state.reason, "scope-not-granted");
          }
          harness.state.authMode = "ok";

          // 2. Duplicate Environment registration & conflicting chatOrigin refused
          const dupErr = yield* Effect.flip(manager.registerEnvironment(TARGET));
          assert.strictEqual(dupErr.reason, "duplicate-environment");
          const conflictOriginErr = yield* Effect.flip(
            manager.connect({
              environmentId: TARGET.environmentId,
              chatOrigin: "https://t3code.other.example.lazurio.io",
            }),
          );
          assert.strictEqual(conflictOriginErr.reason, "duplicate-environment");
          const sameOriginOtherIdErr = yield* Effect.flip(
            manager.registerEnvironment({
              environmentId: "env-duplicate-origin",
              chatOrigin: TARGET.chatOrigin,
            }),
          );
          assert.strictEqual(sameOriginOtherIdErr.reason, "duplicate-environment");

          // 3. Connect gen 1, then partial swap failure on exchangeBootstrap (503) -> gen 1 preserved
          yield* manager.connect(TARGET);
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            1,
          );
          harness.state.exchangeStatus = 503;
          const exchangeFail = yield* Effect.flip(manager.silentRePair(TARGET.environmentId));
          assert.strictEqual(exchangeFail.reason, "outage");
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            1,
          );
          assert.isTrue(harness.keysSeen[harness.keysSeen.length - 1]?.isDestroyed() ?? false);
          harness.state.exchangeStatus = 200;

          // 4. Partial swap failure on Keystore persist -> candidate key destroyed, gen 1 preserved
          shouldFailSeal = true;
          const persistFail = yield* Effect.flip(manager.silentRePair(TARGET.environmentId));
          assert.strictEqual(persistFail.reason, "persist-failed");
          assert.strictEqual(
            (yield* manager.snapshot(TARGET.environmentId)).credentialGeneration,
            1,
          );
          assert.isTrue(harness.keysSeen[harness.keysSeen.length - 1]?.isDestroyed() ?? false);
          shouldFailSeal = false;

          // 5. Revoked-while-offline: fresh manager restores gen 1, ticket RPC returns 403 -> wipes disk, stops
          harness.state.ticketStatus = 403;
          const offlineManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          const offlineErr = yield* Effect.flip(offlineManager.connect(TARGET));
          assert.isTrue(isNativeChatSessionError(offlineErr));
          assert.strictEqual(offlineErr.reason, "refused");
          assert.strictEqual(offlineErr.status, 403);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 6. Disconnect wipes active session cleanly
          yield* manager.disconnect(TARGET.environmentId);
          assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).state.phase, "idle");
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "wipes persisted Chat sessions for unregistered Environments on sign-out after restart",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();

          // 1. Initial manager pairs and persists gen 1 to disk.
          const firstManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* firstManager.connect(TARGET);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 1);
          const pairCountBeforeSignOut = harness.state.pairCount;

          // 2. Restarted manager signs out BEFORE registering or connecting TARGET.
          const restartedManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* SubscriptionRef.set(harness.authRef, "signedOut");
          yield* restartedManager.handleSignOut;
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 3. Subsequent sign-in and connect MUST pair fresh (never restore wiped disk file).
          yield* SubscriptionRef.set(harness.authRef, "signedIn");
          const freshManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          const reconnected = yield* freshManager.connect(TARGET);
          assert.strictEqual(reconnected.credentialGeneration, 1);
          assert.strictEqual(harness.state.pairCount, pairCountBeforeSignOut + 1);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "fences in-flight restore connections against sign-out/disconnect and destroys superseded gen N key on post-commit cancellation",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();

          // Seed a persisted gen-1 session on disk.
          const seedManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* seedManager.connect(TARGET);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 1);

          // 1A. Sign-out while restore ticket RPC is in flight -> connect aborted, no socket opened.
          const restoreManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          const enteredRestoreTicket = yield* Deferred.make<void>();
          const releaseRestoreTicket = yield* Deferred.make<void>();
          harness.state.enteredNextTicket = enteredRestoreTicket;
          harness.state.gateNextTicket = releaseRestoreTicket;
          const socketsBeforeRestore = harness.sockets.length;

          const restoreFiber = yield* restoreManager
            .connect(TARGET)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(enteredRestoreTicket);

          yield* SubscriptionRef.set(harness.authRef, "signedOut");
          yield* restoreManager.handleSignOut;
          yield* Deferred.succeed(releaseRestoreTicket, undefined);
          const restoreResult = yield* Fiber.join(restoreFiber);
          assert.strictEqual(restoreResult._tag, "Failure");
          assert.strictEqual(harness.sockets.length, socketsBeforeRestore);
          assert.strictEqual(
            (yield* restoreManager.snapshot(TARGET.environmentId)).state.phase,
            "needs-sign-in",
          );
          const sendBlocked = yield* Effect.flip(
            restoreManager.sendThreadMessage(TARGET.environmentId, "thread-1", "blocked"),
          );
          assert.strictEqual(sendBlocked.reason, "not-connected");

          // 1B. Disconnect after replacement WS opens while thread resubscribe is in flight ->
          // BOTH the prior socket and the replacement socket are closed; state stays idle.
          yield* SubscriptionRef.set(harness.authRef, "signedIn");
          const lateManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* lateManager.connect(TARGET);
          const existingSocket = harness.sockets[harness.sockets.length - 1];
          assert.isDefined(existingSocket);
          yield* lateManager.subscribeThread(TARGET.environmentId, "thread-restore");
          const enteredResubscribe = yield* Deferred.make<void>();
          const releaseResubscribe = yield* Deferred.make<void>();
          harness.state.enteredNextSend = enteredResubscribe;
          harness.state.gateNextSend = releaseResubscribe;
          const rePairLateFiber = yield* lateManager
            .silentRePair(TARGET.environmentId)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(enteredResubscribe);
          const lateSocket = harness.sockets[harness.sockets.length - 1];
          assert.isDefined(lateSocket);
          assert.notStrictEqual(existingSocket, lateSocket);

          yield* lateManager.disconnect(TARGET.environmentId);
          yield* Deferred.succeed(releaseResubscribe, undefined);
          const lateResult = yield* Fiber.join(rePairLateFiber);
          assert.strictEqual(lateResult._tag, "Failure");
          if (existingSocket !== undefined) {
            const priorClosed = yield* existingSocket.ws.awaitClose;
            assert.strictEqual(priorClosed.code, 1000);
          }
          if (lateSocket !== undefined) {
            const closed = yield* lateSocket.ws.awaitClose;
            assert.strictEqual(closed.code, 1000);
          }
          assert.strictEqual(
            (yield* lateManager.snapshot(TARGET.environmentId)).state.phase,
            "idle",
          );

          // 2. Post-commit cancellation during silentRePair Step 6 (WS connect) destroys BOTH
          // superseded gen-1 key AND newly committed gen-2 key.
          yield* SubscriptionRef.set(harness.authRef, "signedIn");
          const swapManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* swapManager.connect(TARGET);
          const gen1Key = harness.keysSeen[harness.keysSeen.length - 1];
          assert.isDefined(gen1Key);
          assert.isFalse(gen1Key?.isDestroyed() ?? true);

          // Gate issueWebSocketTicket, which runs strictly AFTER gen 2 commits under swapLock.
          const enteredStep6 = yield* Deferred.make<void>();
          const releaseStep6 = yield* Deferred.make<void>();
          harness.state.enteredNextTicket = enteredStep6;
          harness.state.gateNextTicket = releaseStep6;
          const swapFiber = yield* swapManager
            .silentRePair(TARGET.environmentId)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(enteredStep6);

          const gen2Key = harness.keysSeen[harness.keysSeen.length - 1];
          assert.isDefined(gen2Key);
          assert.notStrictEqual(gen1Key, gen2Key);

          yield* SubscriptionRef.set(harness.authRef, "signedOut");
          yield* swapManager.handleSignOut;
          yield* Deferred.succeed(releaseStep6, undefined);
          const swapResult = yield* Fiber.join(swapFiber);
          assert.strictEqual(swapResult._tag, "Failure");
          assert.isTrue(gen1Key?.isDestroyed() ?? false);
          assert.isTrue(gen2Key?.isDestroyed() ?? false);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "preserves bounded retry and <8h deadline on scheduled persist failures and enforces expiry across prolonged outages",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          let shouldFailSeal = false;
          const keystore = makeMemoryKeystore({ failSeal: () => shouldFailSeal });

          // 1. Scheduled renewal fails on keystore.seal -> schedules bounded 15s retry -> recovers.
          harness.state.accessTokenTtlMs = 120_000;
          harness.state.sessionTtlMs = MAX_CHAT_SESSION_TTL_MS;
          const renewManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* renewManager.connect(TARGET);
          const exchangesAfterConnect = harness.state.exchangeCount;

          shouldFailSeal = true;
          harness.state.nowMs += 60_000;
          yield* TestClock.adjust(Duration.millis(60_000));
          assert.strictEqual(harness.state.exchangeCount, exchangesAfterConnect + 1);

          shouldFailSeal = false;
          harness.state.nowMs += 15_000;
          yield* TestClock.adjust(Duration.millis(15_000));
          assert.strictEqual(harness.state.exchangeCount, exchangesAfterConnect + 2);
          yield* renewManager.disconnect(TARGET.environmentId);

          // 2. Scheduled <8h silent re-pair fails on keystore.seal -> schedules bounded 15s retry -> rotates to gen 2.
          harness.state.accessTokenTtlMs = MAX_CHAT_SESSION_TTL_MS;
          const rePairManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* rePairManager.connect(TARGET);
          const rePairChanges = yield* rePairManager.changes(TARGET.environmentId);
          shouldFailSeal = true;
          const waitToRePairMs = MAX_CHAT_SESSION_TTL_MS - DEFAULT_REPAIR_LEAD_MS;
          harness.state.nowMs += waitToRePairMs;
          yield* TestClock.adjust(Duration.millis(waitToRePairMs));
          assert.strictEqual(
            (yield* rePairManager.snapshot(TARGET.environmentId)).credentialGeneration,
            1,
          );

          shouldFailSeal = false;
          const gen2RotatedFiber = yield* rePairChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "connected" && s.generation === 2),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.state.nowMs += 15_000;
          yield* TestClock.adjust(Duration.millis(15_000));
          assert.isTrue(Option.isSome(yield* Fiber.join(gen2RotatedFiber)));
          assert.strictEqual(
            (yield* rePairManager.snapshot(TARGET.environmentId)).credentialGeneration,
            2,
          );
          yield* rePairManager.disconnect(TARGET.environmentId);

          // 3. Prolonged Auth outage spanning sessionExpiresAtMs independently expires old key,
          // wipes disk file, and closes old WS, then pairs fresh once Auth recovers.
          harness.state.sessionTtlMs = 60_000;
          harness.state.accessTokenTtlMs = 60_000;
          const outageManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            rePairLeadMs: 10_000,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* outageManager.connect(TARGET);
          const outageChanges = yield* outageManager.changes(TARGET.environmentId);
          const wsBeforeOutage = harness.sockets[harness.sockets.length - 1];
          const keyBeforeOutage = harness.keysSeen[harness.keysSeen.length - 1];
          assert.isDefined(wsBeforeOutage);
          assert.isDefined(keyBeforeOutage);

          harness.state.authMode = "unreachable";
          const outageErr = yield* Effect.flip(outageManager.silentRePair(TARGET.environmentId));
          assert.strictEqual(outageErr.reason, "outage");

          // Advance past the 60s hard session expiry ceiling while Auth remains unreachable.
          harness.state.nowMs += 60_000;
          yield* TestClock.adjust(Duration.millis(60_000));

          if (wsBeforeOutage !== undefined) {
            const expiredClose = yield* wsBeforeOutage.ws.awaitClose;
            assert.strictEqual(expiredClose.code, 1000);
          }
          assert.isTrue(keyBeforeOutage?.isDestroyed() ?? false);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          const outageDiag = yield* outageManager.diagnostics(TARGET.environmentId);
          assert.isUndefined(outageDiag.activeKeyDestroyed);

          // Auth recovers -> next scheduled outage retry pairs fresh generation 2.
          harness.state.authMode = "ok";
          const recoveredFiber = yield* outageChanges.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "connected" && s.generation === 2),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.state.nowMs += 120_000;
          yield* TestClock.adjust(Duration.millis(120_000));
          assert.isTrue(Option.isSome(yield* Fiber.join(recoveredFiber)));
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "surfaces credential deletion failures visibly and prevents stale sealed files from being restored",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          let failRemove = false;
          let failRemoveNew = false;
          let readOnlyFs = false;
          let enteredNextRemove: Deferred.Deferred<void> | undefined;
          let gateNextRemove: Deferred.Deferred<void> | undefined;
          const baseFs = yield* FileSystem.FileSystem;
          const failingFs: FileSystem.FileSystem = {
            ...baseFs,
            remove: (targetPath, options) =>
              Effect.gen(function* () {
                if (gateNextRemove !== undefined && targetPath.endsWith(".chat.sealed")) {
                  const gate = gateNextRemove;
                  const entered = enteredNextRemove;
                  gateNextRemove = undefined;
                  enteredNextRemove = undefined;
                  if (entered !== undefined) yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(gate);
                }
                if (
                  readOnlyFs ||
                  (failRemove && targetPath.endsWith(".chat.sealed")) ||
                  (failRemoveNew && targetPath.endsWith(".chat.sealed.new"))
                ) {
                  return yield* PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: targetPath,
                    description: "injected remove failure",
                  });
                }
                return yield* baseFs.remove(targetPath, options);
              }),
            writeFile: (targetPath, data, options) => {
              if (readOnlyFs) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFile",
                    pathOrDescriptor: targetPath,
                    description: "injected write failure",
                  }),
                );
              }
              return baseFs.writeFile(targetPath, data, options);
            },
          };
          const failingFsLayer = Layer.succeed(FileSystem.FileSystem, failingFs);

          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();
          const wipeFailureCallbacks: Array<string> = [];

          // 1. remove fails, zero-byte overwrite succeeds -> disconnect surfaces wipe-failed,
          // state marks wipeFailed, and even a brand-new manager after restart cannot restore.
          const manager1 = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
            onCredentialWipeFailed: (_env, _path, detail) => wipeFailureCallbacks.push(detail),
          }).pipe(Effect.provide(failingFsLayer));

          yield* manager1.connect(TARGET);
          const key1 = harness.keysSeen[harness.keysSeen.length - 1];
          failRemove = true;
          const disconnectErr = yield* Effect.flip(manager1.disconnect(TARGET.environmentId));
          assert.strictEqual(disconnectErr.reason, "wipe-failed");
          assert.isTrue(key1?.isDestroyed() ?? false);
          assert.isAtLeast(wipeFailureCallbacks.length, 1);
          const diag1 = yield* manager1.diagnostics(TARGET.environmentId);
          assert.isAtLeast(diag1.wipeErrors.length, 1);
          const snap1 = yield* manager1.snapshot(TARGET.environmentId);
          assert.strictEqual(snap1.state.phase, "idle");
          if (snap1.state.phase === "idle") {
            assert.isTrue(snap1.state.wipeFailed);
          }

          // Brand-new manager after restart sees zeroed file and MUST pair fresh (no restore).
          const pairCountBeforeRestart = harness.state.pairCount;
          failRemove = false;
          const restartedManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          yield* restartedManager.connect(TARGET);
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRestart + 1);

          // 2. Total read-only FS triple failure (remove, overwrite, AND .revoked fence write all
          // fail during sign-out) -> intact .chat.sealed remains with no .revoked file.
          readOnlyFs = true;
          harness.state.authSessionId = undefined;
          yield* SubscriptionRef.set(harness.authRef, "signedOut");
          yield* restartedManager.handleSignOut;
          const snapAfterSignOut = yield* restartedManager.snapshot(TARGET.environmentId);
          assert.strictEqual(snapAfterSignOut.state.phase, "needs-sign-in");
          if (snapAfterSignOut.state.phase === "needs-sign-in") {
            assert.isTrue(snapAfterSignOut.state.wipeFailed);
          }
          const filesAfterReadOnlyWipe = NodeFS.readdirSync(storageDir);
          assert.isTrue(filesAfterReadOnlyWipe.some((f) => f.endsWith(".chat.sealed")));
          assert.isFalse(filesAfterReadOnlyWipe.some((f) => f.endsWith(".chat.sealed.revoked")));

          // 2A. Still read-only after restart (even with same authSessionId and no .revoked fence):
          // startup derives pending-wipe state from non-writable storageDir + credential file,
          // keeps the warning visible, and refuses to pair fail-closed with wipe-failed.
          harness.state.authSessionId = "auth-session-1";
          yield* SubscriptionRef.set(harness.authRef, "signedIn");
          const pairCountBeforeRoRestart = harness.state.pairCount;
          const stillRoManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          assert.isTrue(yield* stillRoManager.hasPendingWipeFailures);
          const roConnectErr = yield* Effect.flip(stillRoManager.connect(TARGET));
          assert.strictEqual(roConnectErr.reason, "wipe-failed");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRoRestart);

          // 2B. FS remounted read-write after restart + new sign-in ("auth-session-2"):
          // authSessionId mismatch refuses to restore the intact stale file and pairs fresh.
          readOnlyFs = false;
          harness.state.authSessionId = "auth-session-2";
          const pairCountBeforeRwRestart = harness.state.pairCount;
          const postRoRestartManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          yield* postRoRestartManager.connect(TARGET);
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRwRestart + 1);

          // 3. Crash / interruption mid-wipe (between write-ahead .revoked fence and remove):
          // .revoked is already on disk BEFORE remove executes, so a fresh manager with the SAME
          // authSessionId refuses to restore the still-intact .chat.sealed file.
          const enteredRemove = yield* Deferred.make<void>();
          const releaseRemove = yield* Deferred.make<void>();
          enteredNextRemove = enteredRemove;
          gateNextRemove = releaseRemove;
          const midWipeFiber = yield* postRoRestartManager
            .disconnect(TARGET.environmentId)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(enteredRemove);

          const filesMidWipe = NodeFS.readdirSync(storageDir);
          assert.isTrue(filesMidWipe.some((f) => f.endsWith(".chat.sealed")));
          assert.isTrue(filesMidWipe.some((f) => f.endsWith(".chat.sealed.revoked")));

          const pairCountBeforeCrashRestart = harness.state.pairCount;
          const crashRestartManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          yield* crashRestartManager.connect(TARGET);
          assert.strictEqual(harness.state.pairCount, pairCountBeforeCrashRestart + 1);

          yield* Deferred.succeed(releaseRemove, undefined);
          yield* Fiber.join(midWipeFiber);

          // 4A. Residual read-only-then-writable disconnect with the SAME authSessionId:
          // disconnect tears down memory/WS and surfaces wipe-failed, but because 0 bytes changed
          // on disk and the Auth session is unchanged, a fresh manager after RW remount restores it.
          const disconnectSeedManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          yield* disconnectSeedManager.connect(TARGET);
          readOnlyFs = true;
          const roDisconnectErr = yield* Effect.flip(
            disconnectSeedManager.disconnect(TARGET.environmentId),
          );
          assert.strictEqual(roDisconnectErr.reason, "wipe-failed");
          const roDisconnectSnap = yield* disconnectSeedManager.snapshot(TARGET.environmentId);
          assert.strictEqual(roDisconnectSnap.state.phase, "idle");
          if (roDisconnectSnap.state.phase === "idle") {
            assert.isTrue(roDisconnectSnap.state.wipeFailed);
          }

          readOnlyFs = false;
          const pairCountBeforeSameAuthDisconnectRestart = harness.state.pairCount;
          const afterRoDisconnectManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          const restoredAfterRoDisconnect = yield* afterRoDisconnectManager.connect(TARGET);
          assert.strictEqual(restoredAfterRoDisconnect.state.phase, "connected");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeSameAuthDisconnectRestart);

          // 4B. Read-only-then-writable WS 4403 refusal with the SAME authSessionId:
          // local wipe surfaces wipeFailed during RO outage; after RW remount and restart, the
          // server's HTTP 403 ticket rejection fails closed and wipes the now-writable file.
          const wsBeforeRo4403 = harness.sockets[harness.sockets.length - 1];
          assert.isDefined(wsBeforeRo4403);
          const changesRo4403 = yield* afterRoDisconnectManager.changes(TARGET.environmentId);
          const refusedRo4403Fiber = yield* changesRo4403.pipe(
            Stream.filter((s: NativeChatState) => s.phase === "refused"),
            Stream.runHead,
            Effect.forkChild,
          );
          readOnlyFs = true;
          if (wsBeforeRo4403 !== undefined) {
            yield* wsBeforeRo4403.serverClose(4403, "lease revoked");
          }
          const refusedRo4403 = yield* Fiber.join(refusedRo4403Fiber);
          assert.isTrue(Option.isSome(refusedRo4403));
          if (Option.isSome(refusedRo4403) && refusedRo4403.value.phase === "refused") {
            assert.strictEqual(refusedRo4403.value.reason, "lease-revoked");
            assert.isTrue(refusedRo4403.value.wipeFailed);
          }

          readOnlyFs = false;
          harness.state.ticketStatus = 403;
          const pairCountBefore4403Restart = harness.state.pairCount;
          const afterRo4403Manager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          const restart4403Err = yield* Effect.flip(afterRo4403Manager.connect(TARGET));
          assert.strictEqual(restart4403Err.reason, "refused");
          assert.strictEqual(restart4403Err.status, 403);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          assert.strictEqual(harness.state.pairCount, pairCountBefore4403Restart);

          // 6. disconnect({ removeIfWiped: true }) removes the slot on clean wipe, retains a
          // visible wipeFailed entry when disk deletion fails, and removes it once disk recovers.
          harness.state.ticketStatus = 200;
          const removeManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          yield* removeManager.connect(TARGET);
          assert.strictEqual((yield* removeManager.listSnapshots).length, 1);

          readOnlyFs = true;
          const retainedErr = yield* Effect.flip(
            removeManager.disconnect(TARGET.environmentId, { removeIfWiped: true }),
          );
          assert.strictEqual(retainedErr.reason, "wipe-failed");
          const afterFailedRemove = yield* removeManager.listSnapshots;
          assert.strictEqual(afterFailedRemove.length, 1);
          assert.strictEqual(afterFailedRemove[0]?.state.phase, "idle");
          if (afterFailedRemove[0]?.state.phase === "idle") {
            assert.isTrue(afterFailedRemove[0].state.wipeFailed);
          }

          readOnlyFs = false;
          yield* removeManager.disconnect(TARGET.environmentId, { removeIfWiped: true });
          assert.deepStrictEqual(yield* removeManager.listSnapshots, []);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 7. Leftover temporary `.chat.sealed.new` that cannot be deleted ALSO triggers
          // wipe-failed and retains the warning slot even when the primary `.chat.sealed` file
          // is removed or absent; removing it once writable clears the slot completely.
          yield* removeManager.connect(TARGET);
          const sealedFile = NodeFS.readdirSync(storageDir).find((f) => f.endsWith(".chat.sealed"));
          assert.isDefined(sealedFile);
          if (sealedFile !== undefined) {
            NodeFS.writeFileSync(
              NodePath.join(storageDir, `${sealedFile}.new`),
              "stale-temp-sealed-credential",
            );
          }
          failRemoveNew = true;
          const tempWipeErr = yield* Effect.flip(
            removeManager.disconnect(TARGET.environmentId, { removeIfWiped: true }),
          );
          assert.strictEqual(tempWipeErr.reason, "wipe-failed");
          const afterTempWipeFail = yield* removeManager.listSnapshots;
          assert.strictEqual(afterTempWipeFail.length, 1);
          assert.strictEqual(afterTempWipeFail[0]?.state.phase, "idle");
          if (afterTempWipeFail[0]?.state.phase === "idle") {
            assert.isTrue(afterTempWipeFail[0].state.wipeFailed);
          }
          assert.isTrue(NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed.new")));
          assert.isFalse(NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed")));

          failRemoveNew = false;
          yield* removeManager.disconnect(TARGET.environmentId, { removeIfWiped: true });
          assert.deepStrictEqual(yield* removeManager.listSnapshots, []);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 8. Automatic retry of failed credential deletion at next startup AND on next
          // connection attempt: keeps warning visible while deletion keeps failing, then clears
          // files and warning cleanly once disk becomes writable again.
          yield* removeManager.connect(TARGET);
          const targetSealedName = NodeFS.readdirSync(storageDir).find((f) =>
            f.endsWith(".chat.sealed"),
          );
          assert.isDefined(targetSealedName);
          if (targetSealedName !== undefined) {
            NodeFS.writeFileSync(
              NodePath.join(storageDir, `${targetSealedName}.new`),
              "stale-temp-sealed-credential",
            );
          }

          // Simulate a locked/failing remove while .revoked fence can still be written.
          let failRemoveAll = true;
          const retryFsLayer = Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (realFs) =>
              FileSystem.makeNoop({
                ...realFs,
                remove: (targetPath, opts) => {
                  if (
                    failRemoveAll &&
                    (targetPath.endsWith(".chat.sealed") || targetPath.endsWith(".chat.sealed.new"))
                  ) {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "remove",
                        pathOrDescriptor: targetPath,
                        description: "locked credential file",
                      }),
                    );
                  }
                  return realFs.remove(targetPath, opts);
                },
              }),
            ),
          ).pipe(Layer.provide(FileSystemLayer));

          const managerBeforeRestart = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(retryFsLayer));
          // Write a .revoked fence + leftover .chat.sealed and .chat.sealed.new via failed disconnect.
          yield* managerBeforeRestart.registerEnvironment(TARGET);
          const initialFailedDisconnect = yield* Effect.flip(
            managerBeforeRestart.disconnect(TARGET.environmentId, { removeIfWiped: true }),
          );
          assert.strictEqual(initialFailedDisconnect.reason, "wipe-failed");
          assert.isTrue(yield* managerBeforeRestart.hasPendingWipeFailures);

          // 8A. Next startup while remove STILL fails: retries automatically, keeps warning, and
          // next connect() ALSO retries, fails closed with wipe-failed, and does NOT pair.
          const pairCountBeforeRetryFail = harness.state.pairCount;
          const managerRestartStillFailing = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(retryFsLayer));
          assert.isTrue(yield* managerRestartStillFailing.hasPendingWipeFailures);
          const connectWhileStillFailing = yield* Effect.flip(
            managerRestartStillFailing.connect(TARGET),
          );
          assert.strictEqual(connectWhileStillFailing.reason, "wipe-failed");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRetryFail);
          const failingSnapshot = yield* managerRestartStillFailing.snapshot(TARGET.environmentId);
          assert.strictEqual(failingSnapshot.state.phase, "idle");
          if (failingSnapshot.state.phase === "idle") {
            assert.isTrue(failingSnapshot.state.wipeFailed);
          }

          // 8B. Same-run recovery on next connect() once disk becomes writable: deletes both
          // `.chat.sealed` and `.chat.sealed.new` (plus `.revoked`), clears warning, and pairs.
          failRemoveAll = false;
          const recoveredOnConnect = yield* managerRestartStillFailing.connect(TARGET);
          assert.strictEqual(recoveredOnConnect.state.phase, "connected");
          assert.isFalse(yield* managerRestartStillFailing.hasPendingWipeFailures);
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRetryFail + 1);
          assert.isFalse(
            NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed.new")),
          );
          assert.isFalse(NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".revoked")));

          // 8C. Recovery automatically at next startup once disk becomes writable (even for a 0-byte
          // truncated `.chat.sealed` file with no `.revoked` fence, e.g. from a read-only dir).
          const sealedAfterRecover = NodeFS.readdirSync(storageDir).find((f) =>
            f.endsWith(".chat.sealed"),
          );
          assert.isDefined(sealedAfterRecover);
          if (sealedAfterRecover !== undefined) {
            NodeFS.writeFileSync(NodePath.join(storageDir, sealedAfterRecover), new Uint8Array(0));
            NodeFS.writeFileSync(
              NodePath.join(storageDir, `${sealedAfterRecover}.new`),
              "orphan-temp",
            );
          }
          failRemoveAll = true;
          const startupZeroByteFail = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(retryFsLayer));
          assert.isTrue(yield* startupZeroByteFail.hasPendingWipeFailures);

          failRemoveAll = false;
          const startupRecovered = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(retryFsLayer));
          assert.isFalse(yield* startupRecovered.hasPendingWipeFailures);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 8D. Restart with a read-only storage directory and an intact `.chat.sealed` file (no
          // `.revoked` fence and non-zero bytes): startup derives pending-wipe warning and refuses
          // pairing; once write access is restored, retry deletes the file and clears the warning.
          yield* startupRecovered.connect(TARGET);
          assert.isTrue(NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed")));
          assert.isFalse(NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".revoked")));

          readOnlyFs = true;
          const pairCountBeforeRoDirRestart = harness.state.pairCount;
          const roDirRestarted = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          }).pipe(Effect.provide(failingFsLayer));
          assert.isTrue(yield* roDirRestarted.hasPendingWipeFailures);
          const roDirConnectErr = yield* Effect.flip(roDirRestarted.connect(TARGET));
          assert.strictEqual(roDirConnectErr.reason, "wipe-failed");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRoDirRestart);
          const roDirSnap = yield* roDirRestarted.snapshot(TARGET.environmentId);
          assert.strictEqual(roDirSnap.state.phase, "idle");
          if (roDirSnap.state.phase === "idle") {
            assert.isTrue(roDirSnap.state.wipeFailed);
          }

          // Restore write access: pending wipe deletes the leftover file and clears the warning.
          readOnlyFs = false;
          assert.isTrue(yield* roDirRestarted.retryPendingWipes);
          assert.isFalse(yield* roDirRestarted.hasPendingWipeFailures);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          const roDirClearedSnap = yield* roDirRestarted.snapshot(TARGET.environmentId);
          assert.strictEqual(roDirClearedSnap.state.phase, "idle");
          if (roDirClearedSnap.state.phase === "idle") {
            assert.isUndefined(roDirClearedSnap.state.wipeFailed);
          }
          const roDirReconnected = yield* roDirRestarted.connect(TARGET);
          assert.strictEqual(roDirReconnected.state.phase, "connected");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeRoDirRestart + 1);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  const makeControlledFsLayer = (storageDir: string) => {
    const controls: {
      failRemove: boolean;
      failReadDir: boolean;
      failExistsDir: boolean;
      existsCalls: number;
      removeAttempts: number;
      enteredTempWrite: Deferred.Deferred<void> | undefined;
      releaseTempWrite: Deferred.Deferred<void> | undefined;
      readonly removedWhileInFlight: Array<string>;
    } = {
      failRemove: false,
      failReadDir: false,
      failExistsDir: false,
      existsCalls: 0,
      removeAttempts: 0,
      enteredTempWrite: undefined,
      releaseTempWrite: undefined,
      removedWhileInFlight: [],
    };
    let tempWriteInFlight = false;

    const layer = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (realFs) =>
        FileSystem.makeNoop({
          ...realFs,
          exists: (targetPath) => {
            if (targetPath === storageDir) {
              controls.existsCalls += 1;
              if (controls.failExistsDir) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "exists",
                    pathOrDescriptor: targetPath,
                    description: "simulated directory existence-check failure",
                  }),
                );
              }
            }
            return realFs.exists(targetPath);
          },
          readDirectory: (targetPath, opts) => {
            if (controls.failReadDir && targetPath === storageDir) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readDirectory",
                  pathOrDescriptor: targetPath,
                  description: "simulated directory scan failure",
                }),
              );
            }
            return realFs.readDirectory(targetPath, opts);
          },
          writeFile: (targetPath, data, opts) =>
            Effect.gen(function* () {
              yield* realFs.writeFile(targetPath, data, opts);
              if (
                targetPath.endsWith(".chat.sealed.new") &&
                controls.enteredTempWrite !== undefined &&
                controls.releaseTempWrite !== undefined
              ) {
                const entered = controls.enteredTempWrite;
                const release = controls.releaseTempWrite;
                controls.enteredTempWrite = undefined;
                controls.releaseTempWrite = undefined;
                tempWriteInFlight = true;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                tempWriteInFlight = false;
              }
            }),
          remove: (targetPath, opts) => {
            if (tempWriteInFlight && targetPath.endsWith(".chat.sealed.new")) {
              controls.removedWhileInFlight.push(targetPath);
            }
            if (targetPath.endsWith(".chat.sealed") || targetPath.endsWith(".chat.sealed.new")) {
              controls.removeAttempts += 1;
              if (controls.failRemove) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: targetPath,
                    description: "simulated locked credential file",
                  }),
                );
              }
            }
            return realFs.remove(targetPath, opts);
          },
        }),
      ),
    ).pipe(Layer.provide(FileSystemLayer));

    return { layer, controls };
  };

  // Deterministic auth observer hook: `setAuth` returns only after `NativeChatSession`'s
  // `authObserver` has finished processing the transition and pulled the next item.
  const makeObservedAuth = (harness: Harness) =>
    Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<AuthState>();
      const settled = yield* Queue.unbounded<AuthState>();
      const initial = yield* SubscriptionRef.get(harness.authRef);
      yield* Queue.offer(inbox, initial);
      const changes = Stream.unfold<AuthState | undefined, AuthState, never, never>(
        undefined,
        (previous) =>
          Effect.gen(function* () {
            if (previous !== undefined) {
              yield* Queue.offer(settled, previous);
            }
            const next = yield* Queue.take(inbox);
            return [next, next] as const;
          }),
      );
      const awaitInitial = Stream.fromQueue(settled).pipe(Stream.runHead, Effect.asVoid);
      const setAuth = (next: AuthState) =>
        Effect.gen(function* () {
          yield* SubscriptionRef.set(harness.authRef, next);
          yield* Queue.offer(inbox, next);
          yield* Stream.fromQueue(settled).pipe(
            Stream.filter((state) => state === next),
            Stream.runHead,
            Effect.asVoid,
          );
        });
      return {
        auth: { ...harness.auth, changes } satisfies NativeChatPairingAuth,
        awaitInitial,
        setAuth,
      };
    });

  it.effect(
    "schedules bounded same-run automatic wipe retries without user action, blocks connect on failed scans or cross-slot wipes, and never deletes an in-flight .chat.sealed.new write",
    () =>
      Effect.gen(function* () {
        const TARGET_B: EnvironmentChatTarget = {
          environmentId: "env-peer-02",
          chatOrigin: "https://t3code.env-peer-02.example.lazurio.io",
        };

        // 1. Bounded same-run automatic retry on TestClock with NO user action:
        // disconnect fails -> retries at 15s (still fails), backs off to 30s (still fails),
        // disk recovers while idle -> 60s retry removes leftover files and clears warning.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            let wipeFailuresSeen = 0;
            let waitForWipeFailuresTarget = Number.POSITIVE_INFINITY;
            let waitForWipeFailures: Deferred.Deferred<void> | undefined;

            const manager = yield* make({
              auth: harness.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
              onCredentialWipeFailed: () => {
                wipeFailuresSeen += 1;
                if (
                  waitForWipeFailures !== undefined &&
                  wipeFailuresSeen >= waitForWipeFailuresTarget
                ) {
                  const signal = waitForWipeFailures;
                  waitForWipeFailures = undefined;
                  waitForWipeFailuresTarget = Number.POSITIVE_INFINITY;
                  Deferred.doneUnsafe(signal, Effect.void);
                }
              },
            }).pipe(Effect.provide(controlledFsLayer));

            yield* manager.connect(TARGET);
            const sealedName = NodeFS.readdirSync(storageDir).find((f) =>
              f.endsWith(".chat.sealed"),
            );
            assert.isDefined(sealedName);
            if (sealedName !== undefined) {
              NodeFS.writeFileSync(
                NodePath.join(storageDir, `${sealedName}.new`),
                "abandoned-temp-credential",
              );
            }

            controls.failRemove = true;
            const firstDisconnectErr = yield* Effect.flip(manager.disconnect(TARGET.environmentId));
            assert.strictEqual(firstDisconnectErr.reason, "wipe-failed");
            assert.isTrue(yield* manager.hasPendingWipeFailures);

            const attemptsAfterDisconnect = controls.removeAttempts;
            // Before 15s: no background retry has fired yet.
            yield* TestClock.adjust("14 seconds");
            assert.strictEqual(controls.removeAttempts, attemptsAfterDisconnect);
            // At 15s: first bounded retry runs for both files and schedules the 30s backoff.
            const retry1Done = yield* Deferred.make<void>();
            waitForWipeFailuresTarget = wipeFailuresSeen + 2;
            waitForWipeFailures = retry1Done;
            yield* TestClock.adjust("1 second");
            yield* Deferred.await(retry1Done);
            assert.isAbove(controls.removeAttempts, attemptsAfterDisconnect);
            assert.isTrue(yield* manager.hasPendingWipeFailures);

            // Second retry backs off to 30s (does not fire at 29s, fires at +1s).
            const attemptsAfterFirstRetry = controls.removeAttempts;
            yield* TestClock.adjust("29 seconds");
            assert.strictEqual(controls.removeAttempts, attemptsAfterFirstRetry);
            const retry2Done = yield* Deferred.make<void>();
            waitForWipeFailuresTarget = wipeFailuresSeen + 2;
            waitForWipeFailures = retry2Done;
            yield* TestClock.adjust("1 second");
            yield* Deferred.await(retry2Done);
            assert.isAbove(controls.removeAttempts, attemptsAfterFirstRetry);
            assert.isTrue(yield* manager.hasPendingWipeFailures);

            // Disk recovers while the app stays completely idle (zero user actions):
            // third bounded retry (60s) removes both files and clears all warnings automatically.
            const slotChanges = yield* manager.changes(TARGET.environmentId);
            const clearedFiber = yield* slotChanges.pipe(
              Stream.filter((s: NativeChatState) => s.phase === "idle" && s.wipeFailed !== true),
              Stream.runHead,
              Effect.forkChild,
            );
            controls.failRemove = false;
            yield* TestClock.adjust("60 seconds");
            assert.isTrue(Option.isSome(yield* Fiber.join(clearedFiber)));
            assert.isFalse(yield* manager.hasPendingWipeFailures);
            assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
            const idleClearedSnap = yield* manager.snapshot(TARGET.environmentId);
            assert.strictEqual(idleClearedSnap.state.phase, "idle");
            if (idleClearedSnap.state.phase === "idle") {
              assert.isUndefined(idleClearedSnap.state.wipeFailed);
            }
          }),
        ).pipe(Effect.scoped);

        // 2A. Cross-slot pending wipe blocks connect() for ANOTHER Environment fail-closed.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            const manager = yield* make({
              auth: harness.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
            }).pipe(Effect.provide(controlledFsLayer));

            yield* manager.connect(TARGET);
            controls.failRemove = true;
            const slotAWipeErr = yield* Effect.flip(manager.disconnect(TARGET.environmentId));
            assert.strictEqual(slotAWipeErr.reason, "wipe-failed");
            assert.isTrue(yield* manager.hasPendingWipeFailures);

            const pairCountBeforeCrossSlot = harness.state.pairCount;
            const crossSlotErr = yield* Effect.flip(manager.connect(TARGET_B));
            assert.strictEqual(crossSlotErr.reason, "wipe-failed");
            assert.strictEqual(harness.state.pairCount, pairCountBeforeCrossSlot);

            // Once disk recovers, connect(TARGET_B) cleans up slot A's leftover file and pairs B.
            controls.failRemove = false;
            const connectedB = yield* manager.connect(TARGET_B);
            assert.strictEqual(connectedB.state.phase, "connected");
            assert.isFalse(yield* manager.hasPendingWipeFailures);
            assert.strictEqual(harness.state.pairCount, pairCountBeforeCrossSlot + 1);
            assert.strictEqual(
              NodeFS.readdirSync(storageDir).filter((f) => f.endsWith(".chat.sealed")).length,
              1,
            );
          }),
        ).pipe(Effect.scoped);

        // 2B. Unresolved directory scan failure blocks connect() fail-closed until scan recovers.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            controls.failReadDir = true;
            const scanFailManager = yield* make({
              auth: harness.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
            }).pipe(Effect.provide(controlledFsLayer));
            assert.isTrue(yield* scanFailManager.hasPendingWipeFailures);

            const pairCountBeforeScanFail = harness.state.pairCount;
            const scanFailConnectErr = yield* Effect.flip(scanFailManager.connect(TARGET));
            assert.strictEqual(scanFailConnectErr.reason, "wipe-failed");
            assert.strictEqual(harness.state.pairCount, pairCountBeforeScanFail);

            controls.failReadDir = false;
            const afterScanRecover = yield* scanFailManager.connect(TARGET);
            assert.strictEqual(afterScanRecover.state.phase, "connected");
            assert.isFalse(yield* scanFailManager.hasPendingWipeFailures);
          }),
        ).pipe(Effect.scoped);

        // 3. Interleaving retryPendingWipes with an in-flight persistCredential `.chat.sealed.new`
        // write: retry serializes with persistence and NEVER removes the live temp file.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            const innerLock = yield* Semaphore.make(1);
            let lockHeld = false;
            let contendedEntered = false;
            const lockContended = yield* Deferred.make<void>();
            const observingLock = {
              withPermits:
                (permits: number) =>
                <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.suspend(() => {
                    const contended = lockHeld;
                    if (contended) {
                      Deferred.doneUnsafe(lockContended, Effect.void);
                    }
                    return innerLock.withPermits(permits)(
                      Effect.acquireUseRelease(
                        Effect.sync(() => {
                          lockHeld = true;
                          if (contended) contendedEntered = true;
                        }),
                        () => effect,
                        () =>
                          Effect.sync(() => {
                            lockHeld = false;
                          }),
                      ),
                    );
                  }),
            };
            const manager = yield* make({
              auth: harness.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
              storageLock: observingLock,
            }).pipe(Effect.provide(controlledFsLayer));

            const entered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            controls.enteredTempWrite = entered;
            controls.releaseTempWrite = release;

            const connectFiber = yield* manager.connect(TARGET_B).pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            assert.isTrue(
              NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed.new")),
            );

            const existsBeforeRetry = controls.existsCalls;
            const concurrentRetryFiber = yield* manager.retryPendingWipes.pipe(Effect.forkChild);
            yield* Deferred.await(lockContended);
            assert.isFalse(contendedEntered);
            assert.isUndefined(concurrentRetryFiber.pollUnsafe());
            assert.strictEqual(controls.existsCalls, existsBeforeRetry);
            assert.deepStrictEqual(controls.removedWhileInFlight, []);

            yield* Deferred.succeed(release, undefined);
            const connectedAfterInterleave = yield* Fiber.join(connectFiber);
            const retryResult = yield* Fiber.join(concurrentRetryFiber);
            assert.isTrue(contendedEntered);
            assert.isAbove(controls.existsCalls, existsBeforeRetry);
            assert.strictEqual(connectedAfterInterleave.state.phase, "connected");
            assert.isTrue(retryResult);
            assert.deepStrictEqual(controls.removedWhileInFlight, []);
            assert.isTrue(NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed")));
            assert.isFalse(
              NodeFS.readdirSync(storageDir).some((f) => f.endsWith(".chat.sealed.new")),
            );
          }),
        ).pipe(Effect.scoped);

        // 4. Sign-out (including startup while signed out) with a failed directory scan and a
        // nonempty, unfenced credential for an unregistered Environment (no registered slot):
        // retains wipe-all intent across scan failure (even if signed back in before recovery)
        // and removes the nonempty credential once the scan succeeds.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            const unregisteredSealed = NodePath.join(storageDir, "unregistered-env.chat.sealed");
            NodeFS.writeFileSync(unregisteredSealed, "nonempty-sealed-credential-bytes");
            assert.isTrue(NodeFS.existsSync(unregisteredSealed));
            assert.isFalse(NodeFS.existsSync(`${unregisteredSealed}.revoked`));

            yield* SubscriptionRef.set(harness.authRef, "signedOut");
            harness.state.authSessionId = undefined;
            const observed = yield* makeObservedAuth(harness);
            controls.failReadDir = true;
            const signedOutScanFailManager = yield* make({
              auth: observed.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
            }).pipe(Effect.provide(controlledFsLayer));
            yield* observed.awaitInitial;
            assert.isTrue(yield* signedOutScanFailManager.hasPendingWipeFailures);
            assert.isTrue(NodeFS.existsSync(unregisteredSealed));

            // Even after signing back in before the directory scan recovers, connect() fails closed
            // while scan still fails, and once scan succeeds (even with remove failing first!) the
            // nonempty unfenced credential is still targeted and deleted before warning clears.
            harness.state.authSessionId = "auth-session-3";
            yield* observed.setAuth("signedIn");
            const signedInWhileScanFails = yield* Effect.flip(
              signedOutScanFailManager.connect(TARGET_B),
            );
            assert.strictEqual(signedInWhileScanFails.reason, "wipe-failed");
            assert.isTrue(NodeFS.existsSync(unregisteredSealed));

            // Scan recovers while remove still fails -> pending wipe transitions to the file itself
            // and keeps warning visible until removal actually succeeds.
            controls.failReadDir = false;
            controls.failRemove = true;
            assert.isFalse(yield* signedOutScanFailManager.retryPendingWipes);
            assert.isTrue(yield* signedOutScanFailManager.hasPendingWipeFailures);
            assert.isTrue(NodeFS.existsSync(unregisteredSealed));

            // Remove recovers -> retry removes the nonempty unregistered credential & clears warning.
            controls.failRemove = false;
            assert.isTrue(yield* signedOutScanFailManager.retryPendingWipes);
            assert.isFalse(yield* signedOutScanFailManager.hasPendingWipeFailures);
            assert.isFalse(NodeFS.existsSync(unregisteredSealed));
            assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          }),
        ).pipe(Effect.scoped);

        // 5A. Existence-check error during sign-out (nonempty unfenced credential, no registered
        // slot): fails closed instead of treating error as absence; recovery wipes the file.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            const signOutExistsFile = NodePath.join(
              storageDir,
              "unregistered-exists-signout.chat.sealed",
            );
            NodeFS.writeFileSync(signOutExistsFile, "nonempty-sealed-signout-exists");
            yield* SubscriptionRef.set(harness.authRef, "signedOut");
            harness.state.authSessionId = undefined;
            const observed = yield* makeObservedAuth(harness);
            controls.failExistsDir = true;
            const signOutExistsManager = yield* make({
              auth: observed.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
            }).pipe(Effect.provide(controlledFsLayer));
            yield* observed.awaitInitial;
            assert.isTrue(yield* signOutExistsManager.hasPendingWipeFailures);
            assert.isTrue(NodeFS.existsSync(signOutExistsFile));

            harness.state.authSessionId = "auth-session-4";
            yield* observed.setAuth("signedIn");
            const connectDuringExistsErr = yield* Effect.flip(
              signOutExistsManager.connect(TARGET_B),
            );
            assert.strictEqual(connectDuringExistsErr.reason, "wipe-failed");
            assert.isTrue(NodeFS.existsSync(signOutExistsFile));

            controls.failExistsDir = false;
            assert.isTrue(yield* signOutExistsManager.retryPendingWipes);
            assert.isFalse(yield* signOutExistsManager.hasPendingWipeFailures);
            assert.isFalse(NodeFS.existsSync(signOutExistsFile));
            assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          }),
        ).pipe(Effect.scoped);

        // 5B. Transient existence-check error during retry AFTER a failed sign-out readDirectory
        // scan must NOT clear pendingWipeAllCredentials: once access recovers, the nonempty
        // unfenced credential for an unregistered Environment is still wiped.
        yield* withTempDir((storageDir) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness();
            const keystore = makeMemoryKeystore();
            const { layer: controlledFsLayer, controls } = makeControlledFsLayer(storageDir);
            const retryExistsFile = NodePath.join(
              storageDir,
              "unregistered-exists-retry.chat.sealed",
            );
            NodeFS.writeFileSync(retryExistsFile, "nonempty-sealed-retry-exists");
            yield* SubscriptionRef.set(harness.authRef, "signedOut");
            harness.state.authSessionId = undefined;
            const observed = yield* makeObservedAuth(harness);
            controls.failReadDir = true;
            const retryExistsManager = yield* make({
              auth: observed.auth,
              transport: harness.transport,
              keystore,
              storageDir,
              allowWithoutKeystore: false,
              resolveSessionId: harness.resolveSessionId,
              nowMs: Effect.sync(() => harness.state.nowMs),
            }).pipe(Effect.provide(controlledFsLayer));
            yield* observed.awaitInitial;
            assert.isTrue(yield* retryExistsManager.hasPendingWipeFailures);

            // User signs back in; readDirectory would now succeed, but exists(storageDir) errors
            // transiently during retry -> must retain pendingWipeAllCredentials and stay fail-closed.
            harness.state.authSessionId = "auth-session-5";
            yield* observed.setAuth("signedIn");
            controls.failReadDir = false;
            controls.failExistsDir = true;
            assert.isFalse(yield* retryExistsManager.retryPendingWipes);
            assert.isTrue(yield* retryExistsManager.hasPendingWipeFailures);
            assert.isTrue(NodeFS.existsSync(retryExistsFile));

            // Access fully recovers -> retry scans storageDir, removes the nonempty credential, and
            // clears the warning.
            controls.failExistsDir = false;
            assert.isTrue(yield* retryExistsManager.retryPendingWipes);
            assert.isFalse(yield* retryExistsManager.hasPendingWipeFailures);
            assert.isFalse(NodeFS.existsSync(retryExistsFile));
            assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          }),
        ).pipe(Effect.scoped);
      }).pipe(Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "loads thread lists with automatic 503 recovery, paginates older settled threads, searches without leaking snippets, and wipes credentials on 401/403/409",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();

          // 6. Thread list loading, automatic recovery after 503, manual refresh for new threads,
          // and fail-closed credential wipe on 401/403/409 (0252).
          harness.state.authSessionId = "auth-session-6";
          const threadsManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });
          const connectedWithThreads = yield* threadsManager.connect(TARGET);
          assert.strictEqual(connectedWithThreads.state.phase, "connected");
          if (connectedWithThreads.state.phase === "connected") {
            assert.isUndefined(connectedWithThreads.state.threadsLoadFailed);
            assert.deepStrictEqual(connectedWithThreads.state.availableThreads, [
              { threadId: "thread-plan", title: "Quarterly planning" },
              { threadId: "thread-release", title: "Release preparation" },
            ]);
          }

          // Transient 503 on listThreads during connect keeps WS up, marks threadsLoadFailed=true
          // (distinct from an empty Environment), and automatically recovers on bounded retry.
          yield* threadsManager.disconnect(TARGET.environmentId);
          harness.state.listThreadsStatus = 503;
          const connectedOn503 = yield* threadsManager.connect(TARGET);
          assert.strictEqual(connectedOn503.state.phase, "connected");
          if (connectedOn503.state.phase === "connected") {
            assert.isTrue(connectedOn503.state.threadsLoadFailed);
            assert.deepStrictEqual(connectedOn503.state.availableThreads, []);
          }

          const threadChanges = yield* threadsManager.changes(TARGET.environmentId);
          const recoveredThreadsFiber = yield* threadChanges.pipe(
            Stream.filter(
              (state: NativeChatState) =>
                state.phase === "connected" && state.threadsLoadFailed !== true,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.state.listThreadsStatus = 200;
          yield* TestClock.adjust("15 seconds");
          assert.isTrue(Option.isSome(yield* Fiber.join(recoveredThreadsFiber)));
          const recoveredSnap = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(recoveredSnap.state.phase, "connected");
          if (recoveredSnap.state.phase === "connected") {
            assert.isUndefined(recoveredSnap.state.threadsLoadFailed);
            assert.deepStrictEqual(recoveredSnap.state.availableThreads, [
              { threadId: "thread-plan", title: "Quarterly planning" },
              { threadId: "thread-release", title: "Release preparation" },
            ]);
          }

          // Newly created thread appears via refreshThreads without reconnecting or re-pairing.
          harness.state.listedThreads = [
            { threadId: "thread-new", title: "Fresh thread" },
            { threadId: "thread-plan", title: "Quarterly planning" },
            { threadId: "thread-release", title: "Release preparation" },
          ];
          yield* threadsManager.refreshThreads(TARGET.environmentId);
          const refreshedSnap = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(refreshedSnap.state.phase, "connected");
          if (refreshedSnap.state.phase === "connected") {
            assert.isUndefined(refreshedSnap.state.threadsLoadFailed);
            assert.deepStrictEqual(refreshedSnap.state.availableThreads, [
              { threadId: "thread-new", title: "Fresh thread" },
              { threadId: "thread-plan", title: "Quarterly planning" },
              { threadId: "thread-release", title: "Release preparation" },
            ]);
          }

          // Hard 403 during refreshThreads fails closed, transitions to refused, and wipes credentials.
          harness.state.listThreadsStatus = 403;
          yield* threadsManager.refreshThreads(TARGET.environmentId);
          const refusedAfterRefresh = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(refusedAfterRefresh.state.phase, "refused");
          if (refusedAfterRefresh.state.phase === "refused") {
            assert.strictEqual(refusedAfterRefresh.state.status, 403);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // Hard refusals on initial connect listThreads (401, 403, 409) each fail closed and wipe.
          for (const hardStatus of [401, 403, 409] as const) {
            harness.state.listThreadsStatus = hardStatus;
            const refusedListErr = yield* Effect.flip(threadsManager.connect(TARGET));
            assert.strictEqual(refusedListErr.reason, "refused");
            assert.strictEqual(refusedListErr.status, hardStatus);
            assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          }
          harness.state.listThreadsStatus = 200;

          // 7. Real T3 server-shaped pagination (`counts: []` on `limit > 0`, separate `limit: 0`
          // count read) with > 50 older settled threads + normal/compact search combining local
          // titles and server results.
          const rpcRequests: Array<{
            readonly tag: string;
            readonly payload: Record<string, unknown>;
          }> = [];
          const makeSettledRow = (index: number) => ({
            id: `thread-omitted-${String(index).padStart(2, "0")}`,
            title: `Omitted older thread ${index}`,
            archivedAt: null,
            deletedAt: null,
            updatedAt: "2026-11-20T10:00:00Z",
            settledAt: "2026-11-20T10:00:00Z",
            lineage: { parentThreadId: null, relationshipToParent: null },
          });
          const olderDataset = Array.from({ length: 75 }, (_, idx) => makeSettledRow(idx + 1));
          let datasetLength = 75;
          let searchAuthRefuse = false;
          let titlesAuthRefuse = false;
          let countAuthRefuse = false;
          let serverIgnoresActiveTitles = false;
          let heldSearchDeferred: Deferred.Deferred<() => void> | undefined;
          let heldTitlesDeferred: Deferred.Deferred<() => void> | undefined;
          harness.state.onWsSend = (raw, reply) => {
            const parsed = JSON.parse(raw) as {
              _tag?: string;
              id?: string;
              tag?: string;
              payload?: Record<string, unknown>;
            };
            if (parsed._tag !== "Request" || parsed.id === undefined || parsed.tag === undefined) {
              return;
            }
            const payload = parsed.payload ?? {};
            rpcRequests.push({ tag: parsed.tag, payload });
            if (parsed.tag === "orchestration.getOlderSettledThreads") {
              const limit = typeof payload["limit"] === "number" ? payload["limit"] : 50;
              const before = payload["before"] as
                | { readonly settledAt?: string; readonly threadId?: string }
                | undefined;
              const activeRows = olderDataset.slice(0, datasetLength);
              const startIndex =
                before?.threadId === undefined
                  ? 0
                  : activeRows.findIndex((row) => row.id === before.threadId) + 1;
              const remaining =
                startIndex <= 0 && before?.threadId !== undefined
                  ? []
                  : activeRows.slice(startIndex);
              if (limit === 0) {
                if (countAuthRefuse) {
                  reply(
                    JSON.stringify({
                      _tag: "Exit",
                      requestId: parsed.id,
                      exit: {
                        _tag: "Failure",
                        cause: [{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } }],
                      },
                    }),
                  );
                  return;
                }
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Success",
                      value: {
                        snapshotSequence: 21,
                        threads: [],
                        counts:
                          remaining.length > 0
                            ? [{ projectId: "p1", count: remaining.length }]
                            : [],
                      },
                    },
                  }),
                );
                return;
              }
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: {
                    _tag: "Success",
                    value: {
                      snapshotSequence: 20,
                      threads: remaining.slice(0, limit),
                      counts: [],
                    },
                  },
                }),
              );
            } else if (parsed.tag === "orchestration.searchThreads") {
              assert.isUndefined(payload["titlesOnly"]);
              if (heldSearchDeferred !== undefined) {
                const targetDeferred = heldSearchDeferred;
                heldSearchDeferred = undefined;
                const reqId = parsed.id;
                Deferred.doneUnsafe(
                  targetDeferred,
                  Exit.succeed(() =>
                    reply(
                      JSON.stringify({
                        _tag: "Exit",
                        requestId: reqId,
                        exit: {
                          _tag: "Failure",
                          cause: [
                            { _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } },
                          ],
                        },
                      }),
                    ),
                  ),
                );
                return;
              }
              if (searchAuthRefuse) {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Failure",
                      cause: [{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } }],
                    },
                  }),
                );
                return;
              }
              const query = typeof payload["query"] === "string" ? payload["query"] : "";
              const hasOlderBefore = typeof payload["olderSettledBefore"] === "string";
              const includeActiveTitles = payload["includeActiveTitles"] === true;
              if (query === "Recent plan") {
                assert.isFalse(includeActiveTitles);
                // Real server response when no message contains the title phrase: empty matches.
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: { _tag: "Success", value: { matches: [] } },
                  }),
                );
                return;
              }
              if (query === "Active title only") {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Success",
                      value: {
                        matches: [],
                        ...(includeActiveTitles && !serverIgnoresActiveTitles
                          ? {
                              threads: [
                                {
                                  id: "thread-active-title-only",
                                  title: "Active title only roadmap",
                                  archivedAt: null,
                                  deletedAt: null,
                                  updatedAt: "2026-12-09T15:05:00Z",
                                  settledAt: null,
                                  latestVisibleMessage: null,
                                  lineage: { parentThreadId: null, relationshipToParent: null },
                                },
                              ],
                            }
                          : {}),
                      },
                    },
                  }),
                );
                return;
              }
              if (query === "Release") {
                // Active unsettled thread matched via message hit + older settled thread row.
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Success",
                      value: {
                        matches: [
                          {
                            threadId: "thread-active-release",
                            snippet: "SECRET MESSAGE SNIPPET",
                            messageCreatedAt: "2026-12-09T11:30:00Z",
                          },
                        ],
                        ...(hasOlderBefore
                          ? {
                              threads: [
                                {
                                  id: "thread-old-release",
                                  title: "Release archive v1",
                                  archivedAt: null,
                                  deletedAt: null,
                                  updatedAt: "2026-10-05T08:00:00Z",
                                  settledAt: "2026-10-05T08:00:00Z",
                                  lineage: { parentThreadId: null, relationshipToParent: null },
                                },
                              ],
                            }
                          : {}),
                      },
                    },
                  }),
                );
                return;
              }
              if (query === "Unresolved active") {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Success",
                      value: {
                        matches: [
                          {
                            threadId: "thread-active-unresolved",
                            messageCreatedAt: "2026-12-09T11:35:00Z",
                          },
                        ],
                      },
                    },
                  }),
                );
                return;
              }
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: {
                    _tag: "Success",
                    value: {
                      matches: [
                        { threadId: "thread-search-hit", messageCreatedAt: "2026-10-05T08:00:00Z" },
                      ],
                      ...(hasOlderBefore
                        ? {
                            threads: [
                              {
                                id: "thread-search-hit",
                                title: "Found older conversation",
                                archivedAt: null,
                                deletedAt: null,
                                updatedAt: "2026-10-05T08:00:00Z",
                                lineage: { parentThreadId: null, relationshipToParent: null },
                              },
                            ],
                          }
                        : {}),
                    },
                  },
                }),
              );
            } else if (parsed.tag === "orchestration.getThreadTitles") {
              if (heldTitlesDeferred !== undefined) {
                const targetDeferred = heldTitlesDeferred;
                heldTitlesDeferred = undefined;
                const reqId = parsed.id;
                Deferred.doneUnsafe(
                  targetDeferred,
                  Exit.succeed(() =>
                    reply(
                      JSON.stringify({
                        _tag: "Exit",
                        requestId: reqId,
                        exit: {
                          _tag: "Failure",
                          cause: [
                            { _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } },
                          ],
                        },
                      }),
                    ),
                  ),
                );
                return;
              }
              if (titlesAuthRefuse) {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Failure",
                      cause: [{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } }],
                    },
                  }),
                );
                return;
              }
              const ids = Array.isArray(payload["threadIds"])
                ? (payload["threadIds"] as ReadonlyArray<string>)
                : [];
              const result: Record<string, string> = {};
              for (const id of ids) {
                if (id === "thread-active-release") {
                  result[id] = "Active release checklist";
                }
              }
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: { _tag: "Success", value: result },
                }),
              );
            } else if (parsed.tag === "orchestration.getThreadFamily") {
              const threadId = typeof payload["threadId"] === "string" ? payload["threadId"] : "";
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: {
                    _tag: "Success",
                    value: {
                      snapshotSequence: 22,
                      threads:
                        threadId === "thread-active-release"
                          ? [
                              {
                                id: "thread-active-release",
                                title: "Active release checklist",
                                archivedAt: null,
                                deletedAt: null,
                                updatedAt: "2026-12-09T14:20:00Z",
                                lineage: { parentThreadId: null, relationshipToParent: null },
                              },
                            ]
                          : [],
                    },
                  },
                }),
              );
            }
          };

          // 7a. Normal HTTP snapshot (no olderSettledBefore): local title search works even when
          // server `searchThreads` returns `{ matches: [] }`.
          harness.state.listedThreads = [
            {
              threadId: "thread-recent",
              title: "Recent plan",
              updatedAt: "2026-12-09T11:00:00Z",
            },
          ];
          harness.state.listedOlderSettled = undefined;
          harness.state.listedSnapshotTruncated = false;
          yield* threadsManager.connect(TARGET);
          yield* threadsManager.searchThreads(TARGET.environmentId, "Recent plan");
          const normalSearchSnap = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(normalSearchSnap.state.phase, "connected");
          if (normalSearchSnap.state.phase === "connected") {
            assert.deepStrictEqual(normalSearchSnap.state.search?.results, [
              {
                threadId: "thread-recent",
                title: "Recent plan",
                updatedAt: "2026-12-09T11:00:00Z",
              },
            ]);
          }

          // 7b. Compact snapshot with 75 older settled threads (`counts: []` on `limit: 50` pages):
          // first page of 50 triggers `limit: 0` count read (remaining 25); second page of 25 ends cleanly.
          yield* threadsManager.disconnect(TARGET.environmentId);
          harness.state.listedOlderSettled = { before: "2026-11-30T00:00:00Z", count: 75 };
          const compactSnap = yield* threadsManager.connect(TARGET);
          assert.strictEqual(compactSnap.state.phase, "connected");
          if (compactSnap.state.phase === "connected") {
            assert.isTrue(compactSnap.state.hasOlderThreads);
            assert.strictEqual(compactSnap.state.olderThreadsCount, 75);
            assert.strictEqual(compactSnap.state.availableThreads.length, 1);
          }

          yield* threadsManager.loadOlderThreads(TARGET.environmentId);
          const afterPage1 = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(afterPage1.state.phase, "connected");
          if (afterPage1.state.phase === "connected") {
            assert.isTrue(afterPage1.state.hasOlderThreads);
            assert.strictEqual(afterPage1.state.olderThreadsCount, 25);
            assert.strictEqual(afterPage1.state.availableThreads.length, 51);
          }

          yield* threadsManager.loadOlderThreads(TARGET.environmentId);
          const afterPage2 = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(afterPage2.state.phase, "connected");
          if (afterPage2.state.phase === "connected") {
            assert.isUndefined(afterPage2.state.hasOlderThreads);
            assert.isUndefined(afterPage2.state.olderThreadsCount);
            assert.strictEqual(afterPage2.state.availableThreads.length, 76);
          }

          // Exact 50-thread boundary: `limit: 50` returns 50 rows with `counts: []`, and `limit: 0`
          // returns `counts: []` -> button disappears without an extra empty click.
          yield* threadsManager.disconnect(TARGET.environmentId);
          datasetLength = 50;
          harness.state.listedOlderSettled = { before: "2026-11-30T00:00:00Z", count: 50 };
          yield* threadsManager.connect(TARGET);
          yield* threadsManager.loadOlderThreads(TARGET.environmentId);
          const afterExact50 = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(afterExact50.state.phase, "connected");
          if (afterExact50.state.phase === "connected") {
            assert.isUndefined(afterExact50.state.hasOlderThreads);
            assert.isUndefined(afterExact50.state.olderThreadsCount);
            assert.strictEqual(afterExact50.state.availableThreads.length, 51);
          }
          datasetLength = 75;

          yield* threadsManager.searchThreads(TARGET.environmentId, "Found older");
          const afterSearch = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(afterSearch.state.phase, "connected");
          if (afterSearch.state.phase === "connected") {
            assert.strictEqual(afterSearch.state.search?.query, "Found older");
            assert.deepStrictEqual(afterSearch.state.search?.results, [
              {
                threadId: "thread-search-hit",
                title: "Found older conversation",
                updatedAt: "2026-10-05T08:00:00Z",
              },
            ]);
          }
          // Subscribing to a search hit merges its title into availableThreads even after search clears.
          yield* threadsManager.subscribeThread(TARGET.environmentId, "thread-search-hit");
          yield* threadsManager.searchThreads(TARGET.environmentId, "");
          const afterClearSearch = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(afterClearSearch.state.phase, "connected");
          if (afterClearSearch.state.phase === "connected") {
            assert.isUndefined(afterClearSearch.state.search);
            assert.isTrue(
              afterClearSearch.state.availableThreads.some(
                (entry) =>
                  entry.threadId === "thread-search-hit" &&
                  entry.title === "Found older conversation",
              ),
            );
          }

          // 8. Truncated HTTP snapshot (`snapshotTruncated: true`) with > 50 settled threads
          // (`counts: []` on seed page -> `limit: 0` count read keeps button with 25 remaining) and
          // an active unsettled thread resolved via `orchestration.getThreadTitles` (zero snippets).
          yield* threadsManager.disconnect(TARGET.environmentId);
          harness.state.listedThreads = [];
          harness.state.listedOlderSettled = undefined;
          harness.state.listedSnapshotTruncated = true;
          const connectCutoffIso = DateTime.formatIso(DateTime.makeUnsafe(harness.state.nowMs));
          const truncatedSnap = yield* threadsManager.connect(TARGET);
          assert.strictEqual(truncatedSnap.state.phase, "connected");
          if (truncatedSnap.state.phase === "connected") {
            assert.isTrue(truncatedSnap.state.threadsSnapshotTruncated);
            assert.isTrue(truncatedSnap.state.hasOlderThreads);
            assert.strictEqual(truncatedSnap.state.olderThreadsCount, 25);
            assert.strictEqual(truncatedSnap.state.availableThreads.length, 50);
          }
          // 8a. Truncated snapshot sends `includeActiveTitles: true` and refreshes
          //     `olderSettledBefore` to the current clock (`truncatedCutoffIso`) instead of
          //     reusing the stale connect-time `slot.olderSettledBefore`, finding an active
          //     thread by title alone (zero message hits, zero snippets, no extra title RPCs).
          harness.state.nowMs += 60_000;
          const expectedFreshCutoffIso = DateTime.formatIso(
            DateTime.makeUnsafe(harness.state.nowMs),
          );
          const titlesBeforeActiveTitleSearch = rpcRequests.filter(
            (req) => req.tag === "orchestration.getThreadTitles",
          ).length;
          yield* threadsManager.searchThreads(TARGET.environmentId, "Active title only");
          const activeTitleSearchReq = rpcRequests.findLast(
            (req) => req.tag === "orchestration.searchThreads",
          );
          assert.isDefined(activeTitleSearchReq);
          assert.strictEqual(activeTitleSearchReq?.payload["includeActiveTitles"], true);
          assert.strictEqual(
            activeTitleSearchReq?.payload["olderSettledBefore"],
            expectedFreshCutoffIso,
          );
          assert.notStrictEqual(
            activeTitleSearchReq?.payload["olderSettledBefore"],
            connectCutoffIso,
          );
          const activeTitleSnap = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(activeTitleSnap.state.phase, "connected");
          if (activeTitleSnap.state.phase === "connected") {
            assert.deepStrictEqual(activeTitleSnap.state.search?.results, [
              {
                threadId: "thread-active-title-only",
                title: "Active title only roadmap",
                updatedAt: "2026-12-09T15:05:00Z",
              },
            ]);
          }
          assert.strictEqual(
            rpcRequests.filter((req) => req.tag === "orchestration.getThreadTitles").length,
            titlesBeforeActiveTitleSearch,
          );
          // 8b. Older server on a truncated snapshot ignores `includeActiveTitles`: title-only
          //     search returns empty cleanly (no error, banner stays intact), and the omitted
          //     active thread is still found via message text hit + getThreadTitles/Family.
          serverIgnoresActiveTitles = true;
          yield* threadsManager.searchThreads(TARGET.environmentId, "Active title only");
          const olderServerTitleSnap = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(olderServerTitleSnap.state.phase, "connected");
          if (olderServerTitleSnap.state.phase === "connected") {
            assert.isTrue(olderServerTitleSnap.state.threadsSnapshotTruncated);
            assert.isUndefined(olderServerTitleSnap.state.search?.failed);
            assert.deepStrictEqual(olderServerTitleSnap.state.search?.results, []);
          }
          yield* threadsManager.searchThreads(TARGET.environmentId, "Release");
          const truncatedChanges = yield* threadsManager.changes(TARGET.environmentId);
          const enrichedRelease = yield* truncatedChanges.pipe(
            Stream.filter(
              (state) =>
                state.phase === "connected" &&
                state.search?.results.some(
                  (entry) =>
                    entry.threadId === "thread-active-release" &&
                    entry.updatedAt === "2026-12-09T14:20:00Z",
                ) === true,
            ),
            Stream.runHead,
          );
          assert.isTrue(Option.isSome(enrichedRelease));
          const truncatedSearchSnap = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(truncatedSearchSnap.state.phase, "connected");
          if (truncatedSearchSnap.state.phase === "connected") {
            assert.isTrue(truncatedSearchSnap.state.threadsSnapshotTruncated);
            assert.deepStrictEqual(truncatedSearchSnap.state.search?.results, [
              {
                threadId: "thread-old-release",
                title: "Release archive v1",
                updatedAt: "2026-10-05T08:00:00Z",
                settledAt: "2026-10-05T08:00:00Z",
              },
              {
                threadId: "thread-active-release",
                title: "Active release checklist",
                updatedAt: "2026-12-09T14:20:00Z",
              },
            ]);
            assert.notInclude(JSON.stringify(truncatedSearchSnap.state), "SECRET MESSAGE SNIPPET");
          }
          serverIgnoresActiveTitles = false;
          yield* threadsManager.subscribeThread(TARGET.environmentId, "thread-active-release");
          yield* threadsManager.searchThreads(TARGET.environmentId, "");
          const afterSubscribeActive = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(afterSubscribeActive.state.phase, "connected");
          if (afterSubscribeActive.state.phase === "connected") {
            assert.isTrue(
              afterSubscribeActive.state.availableThreads.some(
                (entry) =>
                  entry.threadId === "thread-active-release" &&
                  entry.title === "Active release checklist",
              ),
            );
          }

          // Auth refusal on `orchestration.getThreadTitles` fails closed (0252 wipe + WS close 1000).
          const titlesWs = harness.sockets.at(-1);
          assert.isDefined(titlesWs);
          titlesAuthRefuse = true;
          yield* threadsManager.searchThreads(TARGET.environmentId, "Unresolved active");
          const refusedOnTitles = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(refusedOnTitles.state.phase, "refused");
          if (titlesWs !== undefined) {
            const wsCloseInfo = yield* titlesWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          titlesAuthRefuse = false;

          // Auth refusal on `orchestration.searchThreads` fails closed (0252 wipe + WS close 1000).
          yield* threadsManager.connect(TARGET);
          const truncatedWs = harness.sockets.at(-1);
          assert.isDefined(truncatedWs);
          searchAuthRefuse = true;
          yield* threadsManager.searchThreads(TARGET.environmentId, "revoked check");
          const refusedOnWsRpc = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(refusedOnWsRpc.state.phase, "refused");
          if (truncatedWs !== undefined) {
            const wsCloseInfo = yield* truncatedWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          searchAuthRefuse = false;

          // Auth refusal on the `limit: 0` count read fails closed (0252 wipe + WS close 1000).
          countAuthRefuse = true;
          const refusedOnCountSnap = yield* threadsManager.connect(TARGET).pipe(Effect.result);
          assert.strictEqual(refusedOnCountSnap._tag, "Failure");
          const countRefusedState = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(countRefusedState.state.phase, "refused");
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);
          countAuthRefuse = false;

          // Delayed 403 from an earlier `orchestration.searchThreads` after clearing search still
          // revokes the active credential (0252 wipe + WS close 1000).
          yield* threadsManager.connect(TARGET);
          const delayedSearchWs = harness.sockets.at(-1);
          assert.isDefined(delayedSearchWs);
          const searchGate = yield* Deferred.make<() => void>();
          heldSearchDeferred = searchGate;
          const delayedSearchFiber = yield* Effect.forkChild(
            threadsManager.searchThreads(TARGET.environmentId, "Delayed search"),
          );
          const deliverSearchRefusal = yield* Deferred.await(searchGate);
          yield* threadsManager.searchThreads(TARGET.environmentId, "");
          deliverSearchRefusal();
          yield* Fiber.await(delayedSearchFiber);
          const delayedSearchRefused = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(delayedSearchRefused.state.phase, "refused");
          if (delayedSearchWs !== undefined) {
            const wsCloseInfo = yield* delayedSearchWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // Delayed 403 from an earlier `orchestration.getThreadTitles` after clearing search still
          // revokes the active credential (0252 wipe + WS close 1000).
          yield* threadsManager.connect(TARGET);
          const delayedTitlesWs = harness.sockets.at(-1);
          assert.isDefined(delayedTitlesWs);
          const titlesGate = yield* Deferred.make<() => void>();
          heldTitlesDeferred = titlesGate;
          const delayedTitlesFiber = yield* Effect.forkChild(
            threadsManager.searchThreads(TARGET.environmentId, "Unresolved active"),
          );
          const deliverTitlesRefusal = yield* Deferred.await(titlesGate);
          yield* threadsManager.searchThreads(TARGET.environmentId, "");
          deliverTitlesRefusal();
          yield* Fiber.await(delayedTitlesFiber);
          const delayedTitlesRefused = yield* threadsManager.snapshot(TARGET.environmentId);
          assert.strictEqual(delayedTitlesRefused.state.phase, "refused");
          if (delayedTitlesWs !== undefined) {
            const wsCloseInfo = yield* delayedTitlesWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          assert.isTrue(
            rpcRequests.some(
              (req) =>
                req.tag === "orchestration.getOlderSettledThreads" && req.payload["limit"] === 0,
            ),
          );
          assert.isTrue(rpcRequests.some((req) => req.tag === "orchestration.searchThreads"));
          assert.isTrue(rpcRequests.some((req) => req.tag === "orchestration.getThreadTitles"));
          assert.isTrue(rpcRequests.some((req) => req.tag === "orchestration.getThreadFamily"));
          harness.state.onWsSend = undefined;
          harness.state.listedSnapshotTruncated = false;
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "resolves real last-activity timestamps for unknown search hits via bounded getThreadFamily without falling back to messageCreatedAt",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();
          const manager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            resolveSessionId: harness.resolveSessionId,
            nowMs: Effect.sync(() => harness.state.nowMs),
          });

          harness.state.listedThreads = [];
          harness.state.listedSnapshotTruncated = false;
          const familyCalls: Array<string> = [];
          let familyMode: "normal" | "non-auth-error" | "auth-refuse" = "normal";
          let heldFamilyDeferred: Deferred.Deferred<() => void> | undefined;
          let heldFamilySuccessDeferred: Deferred.Deferred<() => void> | undefined;
          let stallFamilySendAfterTitles:
            | {
                readonly gate: Deferred.Deferred<void>;
                readonly entered: Deferred.Deferred<void>;
                readonly interrupted: Deferred.Deferred<void>;
              }
            | undefined;

          harness.state.onWsSend = (raw, reply) => {
            const parsed = JSON.parse(raw) as {
              _tag?: string;
              id?: string;
              tag?: string;
              payload?: Record<string, unknown>;
            };
            if (parsed._tag !== "Request" || parsed.id === undefined || parsed.tag === undefined) {
              return;
            }
            const payload = parsed.payload ?? {};
            if (parsed.tag === "orchestration.searchThreads") {
              const query = typeof payload["query"] === "string" ? payload["query"] : "";
              if (query === "Forked family") {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Success",
                      value: {
                        matches: [
                          {
                            threadId: "thread-root-a",
                            messageCreatedAt: "2026-11-01T08:00:00Z",
                          },
                          {
                            threadId: "thread-fork-a",
                            messageCreatedAt: "2026-11-02T08:00:00Z",
                          },
                        ],
                      },
                    },
                  }),
                );
                return;
              }
              if (query === "Fallback only") {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Success",
                      value: {
                        matches: [
                          {
                            threadId: "thread-no-family",
                            messageCreatedAt: "2026-10-15T09:00:00Z",
                          },
                        ],
                      },
                    },
                  }),
                );
                return;
              }
              if (query === "Many hits") {
                const matches = Array.from({ length: MAX_THREAD_FAMILY_LOOKUPS + 2 }, (_, idx) => ({
                  threadId: `thread-many-${idx}`,
                  messageCreatedAt: "2026-10-01T09:00:00Z",
                }));
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: { _tag: "Success", value: { matches } },
                  }),
                );
                return;
              }
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: {
                    _tag: "Success",
                    value: {
                      matches: [
                        {
                          threadId: "thread-refuse-family",
                          messageCreatedAt: "2026-11-01T09:00:00Z",
                        },
                      ],
                    },
                  },
                }),
              );
              return;
            }
            if (parsed.tag === "orchestration.getThreadTitles") {
              const ids = Array.isArray(payload["threadIds"])
                ? (payload["threadIds"] as ReadonlyArray<string>)
                : [];
              const titles: Record<string, string> = {};
              for (const id of ids) {
                if (id === "thread-root-a") titles[id] = "Root discussion";
                else if (id === "thread-fork-a") titles[id] = "Root discussion";
                else if (id === "thread-no-family") titles[id] = "Older server thread";
                else if (id === "thread-refuse-family") titles[id] = "Protected thread";
                else if (
                  id === `thread-many-${MAX_THREAD_FAMILY_LOOKUPS}` ||
                  id === `thread-many-${MAX_THREAD_FAMILY_LOOKUPS + 1}`
                ) {
                  titles[id] = "Duplicate title";
                } else if (id.startsWith("thread-many-")) {
                  titles[id] = `Unique ${id}`;
                }
              }
              if (stallFamilySendAfterTitles !== undefined) {
                harness.state.gateNextSend = stallFamilySendAfterTitles.gate;
                harness.state.enteredNextSend = stallFamilySendAfterTitles.entered;
                harness.state.interruptedNextSend = stallFamilySendAfterTitles.interrupted;
                stallFamilySendAfterTitles = undefined;
              }
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: { _tag: "Success", value: titles },
                }),
              );
              return;
            }
            if (parsed.tag === "orchestration.getThreadFamily") {
              const threadId = typeof payload["threadId"] === "string" ? payload["threadId"] : "";
              familyCalls.push(threadId);
              if (heldFamilyDeferred !== undefined) {
                const targetDeferred = heldFamilyDeferred;
                heldFamilyDeferred = undefined;
                const reqId = parsed.id;
                Deferred.doneUnsafe(
                  targetDeferred,
                  Exit.succeed(() =>
                    reply(
                      JSON.stringify({
                        _tag: "Exit",
                        requestId: reqId,
                        exit: {
                          _tag: "Failure",
                          cause: [
                            { _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } },
                          ],
                        },
                      }),
                    ),
                  ),
                );
                return;
              }
              if (familyMode === "auth-refuse") {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Failure",
                      cause: [{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } }],
                    },
                  }),
                );
                return;
              }
              if (familyMode === "non-auth-error") {
                reply(
                  JSON.stringify({
                    _tag: "Exit",
                    requestId: parsed.id,
                    exit: {
                      _tag: "Failure",
                      cause: [
                        { _tag: "Fail", error: { _tag: "OrchestrationV2GetShellSnapshotError" } },
                      ],
                    },
                  }),
                );
                return;
              }
              if (threadId === "thread-root-a" || threadId === "thread-fork-a") {
                const sendForkReply = () =>
                  reply(
                    JSON.stringify({
                      _tag: "Exit",
                      requestId: parsed.id,
                      exit: {
                        _tag: "Success",
                        value: {
                          snapshotSequence: 30,
                          threads: [
                            {
                              id: "thread-root-a",
                              title: "Root discussion",
                              archivedAt: null,
                              deletedAt: null,
                              updatedAt: "2026-12-08T16:10:00Z",
                              lineage: { parentThreadId: null, relationshipToParent: null },
                            },
                            {
                              id: "thread-fork-a",
                              title: "Root discussion",
                              archivedAt: null,
                              deletedAt: null,
                              updatedAt: "2026-12-09T17:45:00Z",
                              lineage: {
                                parentThreadId: "thread-root-a",
                                relationshipToParent: "fork",
                              },
                            },
                          ],
                        },
                      },
                    }),
                  );
                if (heldFamilySuccessDeferred !== undefined) {
                  const targetDeferred = heldFamilySuccessDeferred;
                  heldFamilySuccessDeferred = undefined;
                  Deferred.doneUnsafe(targetDeferred, Exit.succeed(sendForkReply));
                  return;
                }
                sendForkReply();
                return;
              }
              reply(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: parsed.id,
                  exit: {
                    _tag: "Success",
                    value: {
                      snapshotSequence: 31,
                      threads: [
                        {
                          id: threadId,
                          title:
                            threadId === `thread-many-${MAX_THREAD_FAMILY_LOOKUPS}` ||
                            threadId === `thread-many-${MAX_THREAD_FAMILY_LOOKUPS + 1}`
                              ? "Duplicate title"
                              : `Unique ${threadId}`,
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T18:00:00Z",
                          lineage: { parentThreadId: null, relationshipToParent: null },
                        },
                      ],
                    },
                  },
                }),
              );
            }
          };

          yield* manager.connect(TARGET);
          const stateChanges = yield* manager.changes(TARGET.environmentId);
          const awaitState = (predicate: (state: NativeChatState) => boolean) =>
            stateChanges.pipe(Stream.filter(predicate), Stream.runHead);

          // 1. Held/delayed `getThreadFamily` does NOT delay `searchThreads`: title-only results
          // publish immediately (no `messageCreatedAt`), and real `updatedAt` arrives asynchronously
          // with sibling-fork reuse (1 RPC for 2 threads).
          const forkGate = yield* Deferred.make<() => void>();
          heldFamilySuccessDeferred = forkGate;
          yield* manager.searchThreads(TARGET.environmentId, "Forked family");
          const immediateSnap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(immediateSnap.state.phase, "connected");
          if (immediateSnap.state.phase === "connected") {
            assert.deepStrictEqual(immediateSnap.state.search?.results, [
              { threadId: "thread-root-a", title: "Root discussion" },
              { threadId: "thread-fork-a", title: "Root discussion" },
            ]);
          }
          const deliverForkFamily = yield* Deferred.await(forkGate);
          deliverForkFamily();
          yield* awaitState(
            (state) =>
              state.phase === "connected" &&
              state.search?.results.some(
                (entry) =>
                  entry.threadId === "thread-fork-a" && entry.updatedAt === "2026-12-09T17:45:00Z",
              ) === true,
          );
          const forkedSnap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(forkedSnap.state.phase, "connected");
          if (forkedSnap.state.phase === "connected") {
            assert.deepStrictEqual(forkedSnap.state.search?.results, [
              {
                threadId: "thread-root-a",
                title: "Root discussion",
                updatedAt: "2026-12-08T16:10:00Z",
              },
              {
                threadId: "thread-fork-a",
                title: "Root discussion",
                updatedAt: "2026-12-09T17:45:00Z",
              },
            ]);
          }
          assert.deepStrictEqual(familyCalls, ["thread-root-a"]);

          // 2. Non-auth `getThreadFamily` error keeps `getThreadTitles` results with NO `updatedAt`
          // (never substituting `messageCreatedAt`).
          familyMode = "non-auth-error";
          yield* manager.searchThreads(TARGET.environmentId, "Fallback only");
          const fallbackSnap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(fallbackSnap.state.phase, "connected");
          if (fallbackSnap.state.phase === "connected") {
            assert.deepStrictEqual(fallbackSnap.state.search?.results, [
              {
                threadId: "thread-no-family",
                title: "Older server thread",
              },
            ]);
            assert.isUndefined(fallbackSnap.state.search?.results[0]?.updatedAt);
          }

          // 3. Bounded `MAX_THREAD_FAMILY_LOOKUPS` prioritizes colliding titles first and leaves
          // remaining beyond-cap hits without `updatedAt` (never `messageCreatedAt`).
          familyMode = "normal";
          familyCalls.length = 0;
          yield* manager.searchThreads(TARGET.environmentId, "Many hits");
          yield* awaitState(
            (state) =>
              state.phase === "connected" &&
              (state.search?.results.filter((entry) => entry.updatedAt !== undefined).length ??
                0) === MAX_THREAD_FAMILY_LOOKUPS,
          );
          const manySnap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(manySnap.state.phase, "connected");
          assert.strictEqual(familyCalls.length, MAX_THREAD_FAMILY_LOOKUPS);
          assert.deepStrictEqual(familyCalls.slice(0, 2), [
            `thread-many-${MAX_THREAD_FAMILY_LOOKUPS}`,
            `thread-many-${MAX_THREAD_FAMILY_LOOKUPS + 1}`,
          ]);
          if (manySnap.state.phase === "connected") {
            const byId = new Map(
              (manySnap.state.search?.results ?? []).map((entry) => [entry.threadId, entry]),
            );
            assert.strictEqual(
              byId.get(`thread-many-${MAX_THREAD_FAMILY_LOOKUPS}`)?.updatedAt,
              "2026-12-09T18:00:00Z",
            );
            assert.strictEqual(
              byId.get(`thread-many-${MAX_THREAD_FAMILY_LOOKUPS + 1}`)?.updatedAt,
              "2026-12-09T18:00:00Z",
            );
            // Entries beyond the lookup cap omit `updatedAt` rather than showing `messageCreatedAt`.
            assert.isUndefined(byId.get(`thread-many-${MAX_THREAD_FAMILY_LOOKUPS - 1}`)?.updatedAt);
          }

          // 4. Immediate 403 on background `getThreadFamily` fails closed (0252 wipe + WS close 1000).
          const immediateWs = harness.sockets.at(-1);
          assert.isDefined(immediateWs);
          familyMode = "auth-refuse";
          yield* manager.searchThreads(TARGET.environmentId, "Refuse family");
          yield* awaitState((state) => state.phase === "refused");
          if (immediateWs !== undefined) {
            const wsCloseInfo = yield* immediateWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 5. Delayed 403 on `getThreadFamily` after clearing search stops further lookups and
          // still revokes the active session.
          familyMode = "normal";
          yield* manager.connect(TARGET);
          const delayedWs = harness.sockets.at(-1);
          assert.isDefined(delayedWs);
          familyCalls.length = 0;
          const familyGate = yield* Deferred.make<() => void>();
          heldFamilyDeferred = familyGate;
          yield* manager.searchThreads(TARGET.environmentId, "Many hits");
          const deliverRefusal = yield* Deferred.await(familyGate);
          yield* manager.searchThreads(TARGET.environmentId, "");
          assert.strictEqual(familyCalls.length, 1);
          deliverRefusal();
          yield* awaitState((state) => state.phase === "refused");
          if (delayedWs !== undefined) {
            const wsCloseInfo = yield* delayedWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 6. Unresponsive `getThreadFamily` does NOT delay search results, stops on the first
          // timeout within `WS_RPC_FAMILY_BUDGET_MS`, and still revokes on a late 403 afterward.
          yield* manager.connect(TARGET);
          const timeoutWs = harness.sockets.at(-1);
          assert.isDefined(timeoutWs);
          familyCalls.length = 0;
          const timeoutGate = yield* Deferred.make<() => void>();
          heldFamilyDeferred = timeoutGate;
          yield* manager.searchThreads(TARGET.environmentId, "Many hits");
          // Results are already published immediately before `getThreadFamily` responds or times out.
          const promptSnap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(promptSnap.state.phase, "connected");
          if (promptSnap.state.phase === "connected") {
            assert.strictEqual(
              promptSnap.state.search?.results.length,
              MAX_THREAD_FAMILY_LOOKUPS + 2,
            );
            assert.isTrue(
              (promptSnap.state.search?.results ?? []).every(
                (entry) => entry.title !== "" && entry.updatedAt === undefined,
              ),
            );
          }
          const deliverLateRefusal = yield* Deferred.await(timeoutGate);
          yield* TestClock.adjust(Duration.millis(WS_RPC_FAMILY_BUDGET_MS));
          assert.strictEqual(familyCalls.length, 1);
          // Late 403 for the timed-out `getThreadFamily` request still revokes the live credential.
          deliverLateRefusal();
          yield* awaitState((state) => state.phase === "refused");
          if (timeoutWs !== undefined) {
            const wsCloseInfo = yield* timeoutWs.ws.awaitClose;
            assert.strictEqual(wsCloseInfo.code, 1000);
          }
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 7. A stalled `ws.send` during `getThreadFamily` is bounded by `WS_RPC_FAMILY_BUDGET_MS`
          // and interrupted cleanly instead of leaving the background fiber alive indefinitely.
          yield* manager.connect(TARGET);
          familyCalls.length = 0;
          const neverSendGate = yield* Deferred.make<void>();
          const enteredStalledSend = yield* Deferred.make<void>();
          const interruptedStalledSend = yield* Deferred.make<void>();
          stallFamilySendAfterTitles = {
            gate: neverSendGate,
            entered: enteredStalledSend,
            interrupted: interruptedStalledSend,
          };
          yield* manager.searchThreads(TARGET.environmentId, "Many hits");
          yield* Deferred.await(enteredStalledSend);
          yield* TestClock.adjust(Duration.millis(WS_RPC_FAMILY_BUDGET_MS));
          yield* Deferred.await(interruptedStalledSend);
          assert.strictEqual(familyCalls.length, 0);
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it.effect(
    "binds the same DPoP key on pairing and exchange and fails closed on unsupported-gateway",
    () =>
      withTempDir((storageDir) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const keystore = makeMemoryKeystore();

          // 1. Older gateway without `gateway: { version: 1 }` fails closed (no outage retry).
          harness.state.pairUnsupportedGateway = true;
          const unsupportedManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            nowMs: Effect.sync(() => harness.state.nowMs),
            resolveSessionId: harness.resolveSessionId,
          });
          const err = yield* Effect.flip(unsupportedManager.connect(TARGET));
          assert.strictEqual(err.reason, "refused");
          assert.strictEqual(err.detail, "unsupported-gateway");
          const refusedSnap = yield* unsupportedManager.snapshot(TARGET.environmentId);
          assert.deepStrictEqual(refusedSnap.state, {
            phase: "refused",
            reason: "unsupported-gateway",
          });
          assert.strictEqual(harness.state.exchangeCount, 0);
          assert.strictEqual(NodeFS.readdirSync(storageDir).length, 0);

          // 2. Supported gateway v1 binds the same key on pair + exchange and persists cleanly.
          harness.state.pairUnsupportedGateway = false;
          yield* unsupportedManager.connect(TARGET);
          assert.strictEqual(harness.pairedKeyThumbprints.length, 2);
          assert.strictEqual(harness.keysSeen.length, 1);
          assert.strictEqual(harness.pairedKeyThumbprints[1], harness.keysSeen[0]?.thumbprint);

          // 3. Restart restores sealed v2 record with the same key without re-pairing.
          const restoredManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir,
            allowWithoutKeystore: false,
            nowMs: Effect.sync(() => harness.state.nowMs),
            resolveSessionId: harness.resolveSessionId,
          });
          yield* restoredManager.connect(TARGET);
          assert.strictEqual(harness.state.pairCount, 2);
          const restoredGrant = yield* restoredManager.getActiveGrant(TARGET.environmentId);
          assert.isTrue(Option.isSome(restoredGrant));
          if (Option.isSome(restoredGrant)) {
            assert.strictEqual(
              restoredGrant.value.dpopKeyPair.thumbprint,
              harness.pairedKeyThumbprints[1],
            );
          }

          // 4. Only 401 gateway_proof_clock classifies as clock-skew (recovers on explicit retry).
          harness.state.pairStatus = 401;
          harness.state.pairErrorCode = "gateway_proof_clock";
          const clockDir = NodePath.join(storageDir, "gateway_proof_clock");
          NodeFS.mkdirSync(clockDir, { recursive: true });
          const clockManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir: clockDir,
            allowWithoutKeystore: false,
            nowMs: Effect.sync(() => harness.state.nowMs),
            resolveSessionId: harness.resolveSessionId,
          });
          const clockErr = yield* Effect.flip(clockManager.connect(TARGET));
          assert.strictEqual(clockErr.reason, "refused");
          assert.strictEqual(clockErr.status, 401);
          assert.strictEqual(clockErr.detail, "clock-skew");
          const clockSnap = yield* clockManager.snapshot(TARGET.environmentId);
          assert.deepStrictEqual(clockSnap.state, {
            phase: "refused",
            status: 401,
            reason: "clock-skew",
          });
          // User fixes system clock and clicks Retry ("Zkusit znovu").
          harness.state.pairStatus = 200;
          harness.state.pairErrorCode = undefined;
          const recovered = yield* clockManager.connect(TARGET);
          assert.strictEqual(recovered.state.phase, "connected");

          // 5. 401 gateway_proof_invalid is NOT clock-skew: on restore it wipes stale creds and
          //    re-pairs once; if it repeats on pair, it reports generic unauthorized refusal.
          const pairCountBeforeInvalid = harness.state.pairCount;
          let invalidTicketOnce = true;
          const origIssueTicket = harness.transport.issueWebSocketTicket;
          const restoreInvalidTransport: NativeChatTransportShape = {
            ...harness.transport,
            issueWebSocketTicket: (target, accessToken, dpopKeyPair) => {
              if (invalidTicketOnce) {
                invalidTicketOnce = false;
                return Effect.fail(
                  new NativeChatTransportError({
                    reason: "http-status",
                    status: 401,
                    url: target.chatOrigin,
                    errorCode: "gateway_proof_invalid",
                  }),
                );
              }
              return origIssueTicket(target, accessToken, dpopKeyPair);
            },
          };
          const rePairManager = yield* make({
            auth: harness.auth,
            transport: restoreInvalidTransport,
            keystore,
            storageDir: clockDir,
            allowWithoutKeystore: false,
            nowMs: Effect.sync(() => harness.state.nowMs),
            resolveSessionId: harness.resolveSessionId,
          });
          const rePaired = yield* rePairManager.connect(TARGET);
          assert.strictEqual(rePaired.state.phase, "connected");
          assert.strictEqual(harness.state.pairCount, pairCountBeforeInvalid + 1);

          // Repeated 401 gateway_proof_invalid on pairing -> generic unauthorized (never clock-skew).
          harness.state.pairStatus = 401;
          harness.state.pairErrorCode = "gateway_proof_invalid";
          const invalidDir = NodePath.join(storageDir, "gateway_proof_invalid");
          NodeFS.mkdirSync(invalidDir, { recursive: true });
          const invalidManager = yield* make({
            auth: harness.auth,
            transport: harness.transport,
            keystore,
            storageDir: invalidDir,
            allowWithoutKeystore: false,
            nowMs: Effect.sync(() => harness.state.nowMs),
            resolveSessionId: harness.resolveSessionId,
          });
          const invalidErr = yield* Effect.flip(invalidManager.connect(TARGET));
          assert.strictEqual(invalidErr.reason, "refused");
          assert.strictEqual(invalidErr.status, 401);
          assert.strictEqual(invalidErr.detail, "unauthorized");
          const invalidSnap = yield* invalidManager.snapshot(TARGET.environmentId);
          assert.deepStrictEqual(invalidSnap.state, {
            phase: "refused",
            status: 401,
            reason: "unauthorized",
          });
          harness.state.pairStatus = 200;
          harness.state.pairErrorCode = undefined;
        }),
      ).pipe(Effect.scoped, Effect.provide(FileSystemLayer)),
  );

  it("keeps NativeChatSession gated behind an off-by-default flag in main.ts and out of AuthClient.ts", () => {
    const mainSource = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "main.ts"), "utf8");
    const authSource = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "AuthClient.ts"),
      "utf8",
    );
    assert.include(
      mainSource,
      "Config.Boolean(NativeChatView.NATIVE_CHAT_FLAG_ENV).pipe(\n    Config.withDefault(false),",
    );
    assert.include(mainSource, "if (nativeChatEnabled) {");
    assert.notInclude(authSource, "NativeChatSession");
  });
});
