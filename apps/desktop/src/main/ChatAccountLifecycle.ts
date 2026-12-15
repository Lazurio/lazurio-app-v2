import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type { ChatAccountSnapshot, VerifiedAccount } from "./AuthClient.ts";
import type { ChatCatalogSession } from "./ChatCatalogSession.ts";
import type { EnvironmentSwitcher } from "./EnvironmentSwitcher.ts";
import type { NativeChatRelay } from "./NativeChatRelay.ts";
import { chatPartitionFor } from "./NativeChatView.ts";
import type { UnifiedWindowControls } from "./UnifiedWindow.ts";

// Coordinates the active verified account's Chat session, partition, and strict teardown order:
// never opens Chat (nor closed legacy `persist:lazurio-chat`) while signed out/unverified/legacy;
// tears down relay active session -> WS ports -> Chat view + panel/frame -> session scope ->
// catalog/switcher, so an old Chat document never observes an empty catalog before closing.

export interface ChatAccountLifecycleOptions {
  // Authoritative live Auth snapshot read before and immediately after async session preparation
  // so a delayed open can never expose a superseded or signed-out account even for a moment.
  readonly currentAccount: Effect.Effect<ChatAccountSnapshot>;
  // Hardens the verified per-account partition and registers the Chat bundle protocol strictly on
  // that session within the provided scope; returns none on failure. Never called when unverified
  // or signed out.
  readonly openSession: (
    partition: string,
  ) => Effect.Effect<Option.Option<unknown>, never, Scope.Scope>;
  readonly relay: Pick<NativeChatRelay, "setActiveSession" | "closeAllPorts">;
  readonly catalog: Pick<ChatCatalogSession, "sync" | "signOut" | "read">;
  readonly switcher: Option.Option<Pick<EnvironmentSwitcher, "reset">>;
  readonly windowControls: () => Option.Option<
    Pick<UnifiedWindowControls, "openChat" | "clearChatAccount">
  >;
  // End-to-end tests only: synthetic Environment records loaded only after an account is verified.
  readonly testEnvironments?: ReadonlyArray<unknown>;
  // Initial Auth snapshot before the first stream event arrives.
  readonly initialSnapshot: ChatAccountSnapshot;
  // Whether the user/CLI asked to open Chat as soon as a verified account is available.
  readonly initialWanted: boolean;
}

export interface ChatAccountLifecycle {
  readonly reconcile: (snapshot: ChatAccountSnapshot) => Effect.Effect<void>;
  readonly signOut: Effect.Effect<void>;
  readonly requestChat: (focus: boolean) => Effect.Effect<boolean>;
  readonly windowReady: Effect.Effect<void>;
  readonly activePartition: Effect.Effect<Option.Option<string>>;
}

interface ActiveChatSession {
  readonly partition: string;
  readonly sessionId: string;
  readonly session: unknown;
  readonly scope: Scope.Closeable;
}

const SIGNED_OUT_SNAPSHOT: ChatAccountSnapshot = {
  status: "signed-out",
  account: Option.none(),
  sessionId: Option.none(),
};

export const make = Effect.fn("ChatAccountLifecycle.make")(function* (
  options: ChatAccountLifecycleOptions,
) {
  const lifecycleScope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const testEnvironments = options.testEnvironments ?? [];
  let currentSnapshot = options.initialSnapshot;
  let wanted = options.initialWanted;
  let active: ActiveChatSession | undefined;
  let openingSessionId: string | undefined;
  let loadedEnvironmentsForSession: string | undefined;
  // Updated synchronously before acquiring `lock` on explicit `signOut`, so both in-flight opens
  // and operations queued ahead of `signOut` refuse the signing-out session even before Auth clears.
  let signOutEpoch = 0;
  let pendingSignOuts = 0;
  const revokedSessionIds = new Set<string>();

  const markRevoked = (sessionId: Option.Option<string> | string | undefined) => {
    if (sessionId === undefined) return;
    if (typeof sessionId === "string") {
      revokedSessionIds.add(sessionId);
      return;
    }
    if (Option.isSome(sessionId)) {
      revokedSessionIds.add(sessionId.value);
    }
  };

  const isRevoked = (sessionId: Option.Option<string>): boolean =>
    Option.isSome(sessionId) && revokedSessionIds.has(sessionId.value);

  const isStillAuthoritative = (
    account: VerifiedAccount,
    sessionId: string,
    startedSignOutEpoch: number,
  ) =>
    Effect.map(
      options.currentAccount,
      (live) =>
        pendingSignOuts === 0 &&
        signOutEpoch === startedSignOutEpoch &&
        !revokedSessionIds.has(sessionId) &&
        live.status === "verified" &&
        Option.isSome(live.account) &&
        live.account.value.issuer === account.issuer &&
        live.account.value.subject === account.subject &&
        Option.isSome(live.sessionId) &&
        live.sessionId.value === sessionId &&
        !revokedSessionIds.has(live.sessionId.value),
    );

  const teardownLocked = Effect.fn("ChatAccountLifecycle.teardown")(function* (
    reason: string,
    mode: "sign-out" | "sync",
  ) {
    // 1. Disarm relay IPC/proxy and close all relayed WebSocket ports first.
    options.relay.setActiveSession(undefined);
    options.relay.closeAllPorts(4401, reason);

    // 2. Close the old Chat WebContentsView (and panel / 0248 frame) before touching the catalog.
    const controls = options.windowControls();
    if (Option.isSome(controls)) {
      controls.value.clearChatAccount();
    }

    // 3. Close the old account's Chat session scope (unhandles LocalScheme.serveChatBundle).
    const previous = active;
    active = undefined;
    loadedEnvironmentsForSession = undefined;
    if (previous !== undefined) {
      yield* Scope.close(previous.scope, Exit.void);
    }

    // 4. Only after the old document is gone, clear/sync the catalog and reset the switcher.
    if (mode === "sign-out") {
      options.catalog.signOut();
    } else {
      yield* options.catalog.sync;
    }
    if (Option.isSome(options.switcher)) {
      yield* options.switcher.value.reset;
    }
  });

  const syncCatalogForVerifiedLocked = Effect.fn("ChatAccountLifecycle.syncCatalog")(function* (
    sessionId: string,
  ) {
    yield* options.catalog.sync;
    if (testEnvironments.length > 0 && loadedEnvironmentsForSession !== sessionId) {
      const applied = yield* options.catalog.read(Effect.succeed(testEnvironments));
      if (applied) loadedEnvironmentsForSession = sessionId;
    }
  });

  const ensureActiveLocked = Effect.fn("ChatAccountLifecycle.ensureActive")(function* (
    account: VerifiedAccount,
    sessionId: string,
    intent: "reconcile" | "show" | "focus",
  ) {
    const startedSignOutEpoch = signOutEpoch;
    if (!(yield* isStillAuthoritative(account, sessionId, startedSignOutEpoch))) {
      return false;
    }

    const partitionOption = yield* Effect.try({
      try: () => chatPartitionFor(account),
      catch: () => "invalid-partition" as const,
    }).pipe(Effect.option);
    if (Option.isNone(partitionOption)) {
      yield* Effect.logWarning("native chat: refused invalid verified account for partition");
      return false;
    }
    const partition = partitionOption.value;

    if (active !== undefined) {
      if (active.partition !== partition || active.sessionId !== sessionId) {
        yield* teardownLocked("account-changed", "sync");
      } else if (intent === "reconcile") {
        // A delayed notification must leave the current document and its connections alone.
        return true;
      }
    }

    if (!wanted) {
      if (yield* isStillAuthoritative(account, sessionId, startedSignOutEpoch)) {
        yield* syncCatalogForVerifiedLocked(sessionId);
      }
      return false;
    }

    if (active === undefined) {
      const sessionScope = yield* Scope.fork(lifecycleScope, "sequential");
      openingSessionId = sessionId;
      const opened = yield* Scope.provide(sessionScope)(options.openSession(partition)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (openingSessionId === sessionId) openingSessionId = undefined;
          }),
        ),
      );
      if (Option.isNone(opened)) {
        yield* Scope.close(sessionScope, Exit.void);
        yield* Effect.logWarning("native chat: could not prepare verified account session");
        return false;
      }
      // Re-verify the authoritative Auth snapshot (including exact sessionId and pending signOut)
      // immediately after async session preparation, BEFORE exposing session, catalog, or view.
      if (!(yield* isStillAuthoritative(account, sessionId, startedSignOutEpoch))) {
        yield* Scope.close(sessionScope, Exit.void);
        return false;
      }
      options.relay.setActiveSession(opened.value);
      active = {
        partition,
        sessionId,
        session: opened.value,
        scope: sessionScope,
      };
    }

    yield* syncCatalogForVerifiedLocked(sessionId);
    if (!(yield* isStillAuthoritative(account, sessionId, startedSignOutEpoch))) {
      yield* teardownLocked("account-superseded", "sign-out");
      return false;
    }

    const controls = options.windowControls();
    if (Option.isSome(controls)) {
      controls.value.openChat(active.partition, intent === "focus");
    }
    return true;
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      const previous = active;
      active = undefined;
      options.relay.setActiveSession(undefined);
      options.relay.closeAllPorts(1001, "lifecycle stopped");
      return previous === undefined ? Effect.void : Scope.close(previous.scope, Exit.void);
    }),
  );

  return {
    reconcile: (_notification) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          // The stream only signals a change. By the time we own the lock, Auth may have
          // switched accounts or revoked access. Use its live state for teardown as well as open.
          const snapshot = yield* options.currentAccount;
          if (pendingSignOuts > 0 || isRevoked(snapshot.sessionId)) {
            currentSnapshot = SIGNED_OUT_SNAPSHOT;
            if (active !== undefined) {
              yield* teardownLocked("signed out", "sign-out");
            }
            return;
          }
          currentSnapshot = snapshot;
          if (
            snapshot.status !== "verified" ||
            Option.isNone(snapshot.account) ||
            Option.isNone(snapshot.sessionId)
          ) {
            const reason =
              snapshot.status === "signed-out" ? "signed out" : `chat ${snapshot.status}`;
            // A restored session can retain its id without proving its owner. Invalidate
            // pending panel requests and reads even when catalog.sync would see the same id.
            yield* teardownLocked(reason, "sign-out");
            return;
          }
          yield* ensureActiveLocked(snapshot.account.value, snapshot.sessionId.value, "reconcile");
        }),
      ),
    signOut: Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        signOutEpoch += 1;
        pendingSignOuts += 1;
        markRevoked(active?.sessionId);
        markRevoked(openingSessionId);
        markRevoked(currentSnapshot.sessionId);
        return yield* restore(
          lock.withPermits(1)(
            Effect.gen(function* () {
              const live = yield* options.currentAccount;
              markRevoked(live.sessionId);
              markRevoked(active?.sessionId);
              markRevoked(openingSessionId);
              markRevoked(currentSnapshot.sessionId);
              currentSnapshot = SIGNED_OUT_SNAPSHOT;
              yield* teardownLocked("signed out", "sign-out");
            }),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pendingSignOuts = Math.max(0, pendingSignOuts - 1);
            }),
          ),
        );
      }),
    ),
    requestChat: (focus) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          wanted = true;
          if (
            pendingSignOuts > 0 ||
            currentSnapshot.status !== "verified" ||
            Option.isNone(currentSnapshot.account) ||
            Option.isNone(currentSnapshot.sessionId) ||
            revokedSessionIds.has(currentSnapshot.sessionId.value)
          ) {
            return false;
          }
          return yield* ensureActiveLocked(
            currentSnapshot.account.value,
            currentSnapshot.sessionId.value,
            focus ? "focus" : "show",
          );
        }),
      ),
    windowReady: lock.withPermits(1)(
      Effect.gen(function* () {
        if (
          !wanted ||
          pendingSignOuts > 0 ||
          currentSnapshot.status !== "verified" ||
          Option.isNone(currentSnapshot.account) ||
          Option.isNone(currentSnapshot.sessionId) ||
          revokedSessionIds.has(currentSnapshot.sessionId.value)
        ) {
          return;
        }
        yield* ensureActiveLocked(
          currentSnapshot.account.value,
          currentSnapshot.sessionId.value,
          "show",
        );
      }),
    ),
    activePartition: Effect.sync(() =>
      Option.map(Option.fromUndefinedOr(active), (a) => a.partition),
    ),
  } satisfies ChatAccountLifecycle;
});
