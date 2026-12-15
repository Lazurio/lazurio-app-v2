import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ChatAccountSnapshot, VerifiedAccount } from "./AuthClient.ts";
import * as ChatAccountLifecycle from "./ChatAccountLifecycle.ts";
import * as ChatCatalogSession from "./ChatCatalogSession.ts";
import { chatPartitionFor, LEGACY_SHARED_CHAT_PARTITION } from "./NativeChatView.ts";

const ISSUER_A = "https://auth.example.lazurio.io/realms/workspace";
const ISSUER_B = "https://auth-b.example.lazurio.io/realms/workspace";

const ACCOUNT_A: VerifiedAccount = { issuer: ISSUER_A, subject: "acct-a" };
const ACCOUNT_B: VerifiedAccount = { issuer: ISSUER_A, subject: "acct-b" };
const ACCOUNT_A_OTHER_ISSUER: VerifiedAccount = { issuer: ISSUER_B, subject: "acct-a" };

const ENV_RECORD = {
  id: "00000000-0000-4000-8000-000000000001",
  kind: "work",
  apps: ["launchpad", "t3code"],
  baseHost: "work.example.lazurio.io",
  state: "active",
};

const verifiedSnapshot = (account: VerifiedAccount, sessionId: string): ChatAccountSnapshot => ({
  status: "verified",
  account: Option.some(account),
  sessionId: Option.some(sessionId),
});

describe("ChatAccountLifecycle teardown order and verified-owner gating (K1.1)", () => {
  it.effect(
    "tears down relay, ports, Chat view, and session scope BEFORE empty catalog can reach the old document (fails if old doc receives empty list before closing)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const events: Array<string> = [];
          const sessionIdRef = yield* SubscriptionRef.make<Option.Option<string>>(
            Option.some("sess-a"),
          );
          const accountRef = yield* SubscriptionRef.make<ChatAccountSnapshot>({
            status: "unverified",
            account: Option.none(),
            sessionId: Option.some("sess-a"),
          });
          const catalog = yield* ChatCatalogSession.make(SubscriptionRef.get(sessionIdRef));

          let openDocument: { readonly partition: string; readonly session: unknown } | undefined;
          let activeRelaySession: unknown = undefined;

          // Controlled delivery of catalog updates: simulates the live Chat document listening to
          // `lazurio:chat-environments`. If the old document is still open when the empty catalog
          // arrives, this fails the test immediately (LZD-0070-lokalni-data-chatu.md).
          catalog.onChange(() => {
            const count = catalog.listAvailable().length;
            events.push(`catalog.change:${count}`);
            if (openDocument !== undefined && count === 0) {
              throw new Error(
                "old Chat document received empty Environment list before being closed",
              );
            }
          });

          const lifecycle = yield* ChatAccountLifecycle.make({
            currentAccount: SubscriptionRef.get(accountRef),
            openSession: (partition) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const sess = { partition };
                  events.push(`session.open:${partition}`);
                  return Option.some(sess);
                }),
                () =>
                  Effect.sync(() => {
                    events.push(`session.close:${partition}`);
                  }),
              ),
            relay: {
              setActiveSession: (session) => {
                activeRelaySession = session;
                events.push(
                  session === undefined
                    ? "relay.setActiveSession:none"
                    : "relay.setActiveSession:active",
                );
              },
              closeAllPorts: (_code, reason) => {
                events.push(`relay.closeAllPorts:${reason}`);
              },
            },
            catalog,
            switcher: Option.some({
              reset: Effect.sync(() => {
                events.push("switcher.reset");
              }),
            }),
            windowControls: () =>
              Option.some({
                openChat: (partition) => {
                  events.push(`window.openChat:${partition}`);
                  openDocument = { partition, session: activeRelaySession };
                },
                clearChatAccount: () => {
                  events.push("window.clearChatAccount");
                  openDocument = undefined;
                },
              }),
            testEnvironments: [ENV_RECORD],
            initialSnapshot: {
              status: "unverified",
              account: Option.none(),
              sessionId: Option.some("sess-a"),
            },
            initialWanted: true,
          });

          // Verified A opens A's partition and populates the catalog.
          const snapA1 = verifiedSnapshot(ACCOUNT_A, "sess-a");
          yield* SubscriptionRef.set(accountRef, snapA1);
          yield* lifecycle.reconcile(snapA1);
          const partitionA = chatPartitionFor(ACCOUNT_A);
          assert.strictEqual(openDocument?.partition, partitionA);
          assert.strictEqual(catalog.listAvailable().length, 1);

          const docPartition = () => openDocument?.partition;
          // 1. Plain sign-out: must disarm relay -> close ports -> close old view -> close scope ->
          //    clear catalog -> reset switcher, and NEVER remount Chat while signed out.
          events.length = 0;
          yield* SubscriptionRef.set(sessionIdRef, Option.none());
          yield* SubscriptionRef.set(accountRef, {
            status: "signed-out",
            account: Option.none(),
            sessionId: Option.none(),
          });
          yield* lifecycle.signOut;
          assert.isUndefined(docPartition());
          assert.strictEqual(activeRelaySession, undefined);
          assert.deepStrictEqual(catalog.listAvailable(), []);
          assert.deepStrictEqual(events, [
            "relay.setActiveSession:none",
            "relay.closeAllPorts:signed out",
            "window.clearChatAccount",
            `session.close:${partitionA}`,
            "catalog.change:0",
            "switcher.reset",
          ]);

          // 2. Direct account switch (verified A -> verified B without separate signOut):
          //    same strict teardown order before B opens its own distinct partition.
          const snapA2 = verifiedSnapshot(ACCOUNT_A, "sess-a2");
          yield* SubscriptionRef.set(sessionIdRef, Option.some("sess-a2"));
          yield* SubscriptionRef.set(accountRef, snapA2);
          yield* lifecycle.reconcile(snapA2);
          assert.strictEqual(docPartition(), partitionA);
          assert.strictEqual(catalog.listAvailable().length, 1);

          events.length = 0;
          const snapB = verifiedSnapshot(ACCOUNT_B, "sess-b");
          yield* SubscriptionRef.set(sessionIdRef, Option.some("sess-b"));
          yield* SubscriptionRef.set(accountRef, snapB);
          yield* lifecycle.reconcile(snapB);
          const partitionB = chatPartitionFor(ACCOUNT_B);
          assert.notStrictEqual(partitionB, partitionA);
          assert.strictEqual(docPartition(), partitionB);

          const clearIdx = events.indexOf("window.clearChatAccount");
          const emptyCatalogIdx = events.indexOf("catalog.change:0");
          const openBIdx = events.indexOf(`window.openChat:${partitionB}`);
          assert.isAbove(clearIdx, events.indexOf("relay.closeAllPorts:account-changed"));
          assert.isAbove(emptyCatalogIdx, clearIdx);
          assert.isAbove(openBIdx, emptyCatalogIdx);
        }),
      ),
  );

  it.effect(
    "refuses to open ANY Chat partition when restoring a legacy session without `sub` or on unverified/offline cold start",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sessionIdRef = yield* SubscriptionRef.make<Option.Option<string>>(
            Option.some("legacy-session"),
          );
          const catalog = yield* ChatCatalogSession.make(SubscriptionRef.get(sessionIdRef));
          const openedChatViews: Array<string> = [];

          // Any attempt to open any Chat partition (legacy or per-account) fails the test.
          const failOnAnyPartition = (partition: string) =>
            Effect.die(new Error(`unexpected Chat partition open: ${partition}`));

          const legacySnapshot: ChatAccountSnapshot = {
            status: "needs-sign-in",
            account: Option.none(),
            sessionId: Option.some("legacy-session"),
          };
          const accountRef = yield* SubscriptionRef.make<ChatAccountSnapshot>(legacySnapshot);

          const lifecycle = yield* ChatAccountLifecycle.make({
            currentAccount: SubscriptionRef.get(accountRef),
            openSession: failOnAnyPartition,
            relay: {
              setActiveSession: () => {},
              closeAllPorts: () => {},
            },
            catalog,
            switcher: Option.none(),
            windowControls: () =>
              Option.some({
                openChat: (partition) => {
                  openedChatViews.push(partition);
                },
                clearChatAccount: () => {},
              }),
            initialSnapshot: legacySnapshot,
            initialWanted: true,
          });

          // Reconciling legacy session, requesting Chat, and windowReady must open zero partitions.
          yield* lifecycle.reconcile(legacySnapshot);
          assert.isFalse(yield* lifecycle.requestChat(true));
          yield* lifecycle.windowReady;
          assert.deepStrictEqual(openedChatViews, []);
          assert.isTrue(Option.isNone(yield* lifecycle.activePartition));

          // Same for unverified (offline) cold start and signed-out state.
          for (const snapshot of [
            {
              status: "unverified" as const,
              account: Option.none(),
              sessionId: Option.some("cold-session"),
            },
            {
              status: "signed-out" as const,
              account: Option.none(),
              sessionId: Option.none(),
            },
          ]) {
            yield* SubscriptionRef.set(accountRef, snapshot);
            yield* lifecycle.reconcile(snapshot);
            assert.isFalse(yield* lifecycle.requestChat(true));
            yield* lifecycle.windowReady;
            assert.deepStrictEqual(openedChatViews, []);
            assert.isTrue(Option.isNone(yield* lifecycle.activePartition));
          }
        }),
      ),
  );

  it.effect(
    "selects a different partition when only issuer changes for the same `sub` and never opens legacy persist:lazurio-chat",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const openedPartitions: Array<string> = [];
          const sessionIdRef = yield* SubscriptionRef.make<Option.Option<string>>(
            Option.some("sess-1"),
          );
          const accountRef = yield* SubscriptionRef.make<ChatAccountSnapshot>({
            status: "signed-out",
            account: Option.none(),
            sessionId: Option.none(),
          });
          const catalog = yield* ChatCatalogSession.make(SubscriptionRef.get(sessionIdRef));

          const lifecycle = yield* ChatAccountLifecycle.make({
            currentAccount: SubscriptionRef.get(accountRef),
            openSession: (partition) =>
              Effect.sync(() => {
                assert.notStrictEqual(partition, LEGACY_SHARED_CHAT_PARTITION);
                openedPartitions.push(partition);
                return Option.some({ partition });
              }),
            relay: {
              setActiveSession: () => {},
              closeAllPorts: () => {},
            },
            catalog,
            switcher: Option.none(),
            windowControls: () =>
              Option.some({
                openChat: () => {},
                clearChatAccount: () => {},
              }),
            initialSnapshot: {
              status: "signed-out",
              account: Option.none(),
              sessionId: Option.none(),
            },
            initialWanted: true,
          });

          const snap1 = verifiedSnapshot(ACCOUNT_A, "sess-1");
          yield* SubscriptionRef.set(accountRef, snap1);
          yield* lifecycle.reconcile(snap1);
          const snap2 = verifiedSnapshot(ACCOUNT_A_OTHER_ISSUER, "sess-2");
          yield* SubscriptionRef.set(sessionIdRef, Option.some("sess-2"));
          yield* SubscriptionRef.set(accountRef, snap2);
          yield* lifecycle.reconcile(snap2);

          assert.strictEqual(openedPartitions.length, 2);
          assert.notStrictEqual(openedPartitions[0], openedPartitions[1]);
          assert.notInclude(openedPartitions, LEGACY_SHARED_CHAT_PARTITION);
        }),
      ),
  );

  const out: ChatAccountSnapshot = {
    status: "signed-out",
    account: Option.none(),
    sessionId: Option.none(),
  };
  const signedInA = verifiedSnapshot(ACCOUNT_A, "sess-a");
  const unverifiedA: ChatAccountSnapshot = {
    status: "unverified",
    account: Option.none(),
    sessionId: signedInA.sessionId,
  };

  const makeLiveChat = Effect.gen(function* () {
    let live = signedInA;
    const events: Array<string> = [];
    const catalog = yield* ChatCatalogSession.make(Effect.sync(() => live.sessionId));
    catalog.onChange(() => events.push("catalog"));
    const lifecycle = yield* ChatAccountLifecycle.make({
      currentAccount: Effect.sync(() => live),
      initialSnapshot: live,
      initialWanted: true,
      testEnvironments: [ENV_RECORD],
      catalog,
      openSession: (partition) =>
        Effect.acquireRelease(Effect.succeedSome({ partition }), () =>
          Effect.sync(() => {
            events.push("close session");
          }),
        ),
      relay: {
        setActiveSession: (session) => {
          events.push(session === undefined ? "disarm" : "arm");
        },
        closeAllPorts: () => events.push("close ports"),
      },
      switcher: Option.some({
        reset: Effect.sync(() => {
          events.push("reset selection");
        }),
      }),
      windowControls: () =>
        Option.some({
          openChat: (partition) => events.push(`open ${partition}`),
          clearChatAccount: () => events.push("clear view"),
        }),
    });
    yield* lifecycle.reconcile(live);
    assert.deepStrictEqual(
      yield* lifecycle.activePartition,
      Option.some(chatPartitionFor(ACCOUNT_A)),
    );
    const setLive = (snapshot: ChatAccountSnapshot) => {
      live = snapshot;
    };
    return { lifecycle, events, catalog, setLive };
  });

  it.effect.each([signedInA, out, unverifiedA])(
    "keeps B connected when a late $status event arrives after A signs out",
    (late) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { lifecycle, events, catalog, setLive } = yield* makeLiveChat;
          yield* lifecycle.signOut;
          setLive(out);
          yield* lifecycle.reconcile(out);
          const signedInB = verifiedSnapshot(ACCOUNT_B, "sess-b");
          setLive(signedInB);
          yield* lifecycle.reconcile(signedInB);
          const partitionB = chatPartitionFor(ACCOUNT_B);
          assert.deepStrictEqual(yield* lifecycle.activePartition, Option.some(partitionB));
          const catalogB = catalog.current();
          const panelB = Option.getOrThrow(catalog.bindPanel(ENV_RECORD.id));
          events.length = 0;

          yield* lifecycle.reconcile(late);
          const beforeRequest = events.slice();
          const accessible = yield* lifecycle.requestChat(true);
          assert.deepStrictEqual(
            { beforeRequest, accessible },
            { beforeRequest: [], accessible: true },
          );
          assert.deepStrictEqual(events, [`open ${partitionB}`]);
          assert.strictEqual(catalog.current(), catalogB);
          assert.isTrue(panelB.valid());
          assert.deepStrictEqual(yield* lifecycle.activePartition, Option.some(partitionB));

          // A real sign-out of B must still disconnect B, even before Auth clears.
          events.length = 0;
          yield* lifecycle.signOut;
          assert.isFalse(panelB.valid());
          assert.deepStrictEqual(events, [
            "disarm",
            "close ports",
            "clear view",
            "close session",
            "catalog",
            "reset selection",
          ]);
          setLive(out);
          yield* lifecycle.reconcile(out);
          assert.isFalse(yield* lifecycle.requestChat(true));
          assert.isTrue(Option.isNone(yield* lifecycle.activePartition));
        }),
      ),
  );

  it.effect.each([unverifiedA, out])(
    "closes A on live $status even if the notification still says verified A",
    (lost) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { lifecycle, events, catalog, setLive } = yield* makeLiveChat;
          const panel = Option.getOrThrow(catalog.bindPanel(ENV_RECORD.id));
          assert.isTrue(panel.valid());
          events.length = 0;
          setLive(lost);
          yield* lifecycle.reconcile(signedInA);
          assert.include(events, "clear view");
          assert.include(events, "close ports");
          assert.isTrue(Option.isNone(yield* lifecycle.activePartition));
          assert.isFalse(yield* lifecycle.requestChat(true));
          assert.isFalse(panel.valid());
          assert.deepStrictEqual(catalog.listAvailable(), []);
          assert.isFalse(yield* catalog.read(Effect.succeed([ENV_RECORD])));
        }),
      ),
  );

  it.effect(
    "closes a delayed openSession(A) without ever calling setActiveSession(A) or openChat(A) when Auth moves to B, signed-out, a newer session of A, or explicit signOut waits on the lock",
    () =>
      Effect.gen(function* () {
        const partitionA = chatPartitionFor(ACCOUNT_A);
        const partitionB = chatPartitionFor(ACCOUNT_B);

        const runDelayedScenario = (
          mode: "switch-to-b" | "signed-out" | "new-session-a" | "explicit-sign-out",
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const events: Array<string> = [];
              const snapA1 = verifiedSnapshot(ACCOUNT_A, "sess-a1");
              const sessionIdRef = yield* SubscriptionRef.make<Option.Option<string>>(
                Option.some("sess-a1"),
              );
              const accountRef = yield* SubscriptionRef.make<ChatAccountSnapshot>(snapA1);
              const catalog = yield* ChatCatalogSession.make(SubscriptionRef.get(sessionIdRef));

              const firstOpenStarted = yield* Deferred.make<void>();
              const releaseFirstOpen = yield* Deferred.make<void>();
              let openCalls = 0;

              const lifecycle = yield* ChatAccountLifecycle.make({
                currentAccount: SubscriptionRef.get(accountRef),
                openSession: (partition) =>
                  Effect.gen(function* () {
                    const call = ++openCalls;
                    const tag = `${partition}#${call}`;
                    const handle = yield* Effect.acquireRelease(
                      Effect.sync(() => {
                        events.push(`session.acquire:${tag}`);
                        return { tag };
                      }),
                      () =>
                        Effect.sync(() => {
                          events.push(`session.close:${tag}`);
                        }),
                    );
                    if (call === 1) {
                      yield* Deferred.succeed(firstOpenStarted, undefined);
                      yield* Deferred.await(releaseFirstOpen);
                    }
                    return Option.some(handle);
                  }),
                relay: {
                  setActiveSession: (session) => {
                    const tag =
                      session === undefined
                        ? "none"
                        : ((session as { readonly tag?: string }).tag ?? "unknown");
                    events.push(`relay.setActiveSession:${tag}`);
                  },
                  closeAllPorts: (_code, reason) => {
                    events.push(`relay.closeAllPorts:${reason}`);
                  },
                },
                catalog,
                switcher: Option.none(),
                windowControls: () =>
                  Option.some({
                    openChat: (partition) => {
                      events.push(`window.openChat:${partition}`);
                    },
                    clearChatAccount: () => {
                      events.push("window.clearChatAccount");
                    },
                  }),
                testEnvironments: [ENV_RECORD],
                initialSnapshot: snapA1,
                initialWanted: true,
              });

              const firstReconcile = yield* Effect.forkChild(lifecycle.reconcile(snapA1));
              yield* Deferred.await(firstOpenStarted);

              let followUp: Fiber.Fiber<void>;
              if (mode === "switch-to-b") {
                const snapB = verifiedSnapshot(ACCOUNT_B, "sess-b");
                yield* SubscriptionRef.set(sessionIdRef, Option.some("sess-b"));
                yield* SubscriptionRef.set(accountRef, snapB);
                followUp = yield* Effect.forkChild(lifecycle.reconcile(snapB));
              } else if (mode === "signed-out") {
                const out: ChatAccountSnapshot = {
                  status: "signed-out",
                  account: Option.none(),
                  sessionId: Option.none(),
                };
                yield* SubscriptionRef.set(sessionIdRef, Option.none());
                yield* SubscriptionRef.set(accountRef, out);
                followUp = yield* Effect.forkChild(lifecycle.reconcile(out));
              } else if (mode === "new-session-a") {
                const snapA2 = verifiedSnapshot(ACCOUNT_A, "sess-a2");
                yield* SubscriptionRef.set(sessionIdRef, Option.some("sess-a2"));
                yield* SubscriptionRef.set(accountRef, snapA2);
                followUp = yield* Effect.forkChild(lifecycle.reconcile(snapA2));
              } else {
                // Explicit signOut queued while lock is held (even before accountRef flips).
                followUp = yield* Effect.forkChild(lifecycle.signOut);
                yield* Effect.yieldNow;
              }

              yield* Deferred.succeed(releaseFirstOpen, undefined);
              yield* Fiber.join(firstReconcile);
              yield* Fiber.join(followUp);

              // Stale #1 (sess-a1) must NEVER become active on the relay or open a Chat view.
              assert.notInclude(events, `relay.setActiveSession:${partitionA}#1`);
              assert.include(events, `session.close:${partitionA}#1`);

              if (mode === "switch-to-b") {
                assert.notInclude(events, `window.openChat:${partitionA}`);
                assert.include(events, `relay.setActiveSession:${partitionB}#2`);
                assert.include(events, `window.openChat:${partitionB}`);
                assert.deepStrictEqual(yield* lifecycle.activePartition, Option.some(partitionB));
              } else if (mode === "signed-out" || mode === "explicit-sign-out") {
                assert.notInclude(events, `window.openChat:${partitionA}`);
                assert.isTrue(Option.isNone(yield* lifecycle.activePartition));
              } else {
                // new-session-a: stale #1 closed cleanly, fresh #2 (sess-a2) opened cleanly once.
                assert.include(events, `relay.setActiveSession:${partitionA}#2`);
                assert.strictEqual(
                  events.filter((e) => e === `window.openChat:${partitionA}`).length,
                  1,
                );
                assert.deepStrictEqual(yield* lifecycle.activePartition, Option.some(partitionA));
              }
            }),
          );

        yield* runDelayedScenario("switch-to-b");
        yield* runDelayedScenario("signed-out");
        yield* runDelayedScenario("new-session-a");
        yield* runDelayedScenario("explicit-sign-out");
      }),
  );

  it.effect(
    "blocks queued requestChat before signOut and stale reconcile after signOut while Auth still reports the signing-out session, while allowing the same person back with a new sessionId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const events: Array<string> = [];
          const partitionA = chatPartitionFor(ACCOUNT_A);
          const snapA1 = verifiedSnapshot(ACCOUNT_A, "sess-a1");
          const sessionIdRef = yield* SubscriptionRef.make<Option.Option<string>>(
            Option.some("sess-a1"),
          );
          // Live Auth intentionally keeps returning sess-a1 across lifecycle.signOut, matching
          // main.ts calling lifecycle.signOut before switches.signOut / auth.signOut.
          const accountRef = yield* SubscriptionRef.make<ChatAccountSnapshot>(snapA1);
          const catalog = yield* ChatCatalogSession.make(SubscriptionRef.get(sessionIdRef));

          const firstOpenStarted = yield* Deferred.make<void>();
          const releaseFirstOpen = yield* Deferred.make<void>();
          let openCalls = 0;

          const lifecycle = yield* ChatAccountLifecycle.make({
            currentAccount: SubscriptionRef.get(accountRef),
            openSession: (partition) =>
              Effect.gen(function* () {
                const call = ++openCalls;
                const tag = `${partition}#${call}`;
                const handle = yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    events.push(`session.acquire:${tag}`);
                    return { tag };
                  }),
                  () =>
                    Effect.sync(() => {
                      events.push(`session.close:${tag}`);
                    }),
                );
                if (call === 1) {
                  yield* Deferred.succeed(firstOpenStarted, undefined);
                  yield* Deferred.await(releaseFirstOpen);
                }
                return Option.some(handle);
              }),
            relay: {
              setActiveSession: (session) => {
                const tag =
                  session === undefined
                    ? "none"
                    : ((session as { readonly tag?: string }).tag ?? "unknown");
                events.push(`relay.setActiveSession:${tag}`);
              },
              closeAllPorts: (_code, reason) => {
                events.push(`relay.closeAllPorts:${reason}`);
              },
            },
            catalog,
            switcher: Option.none(),
            windowControls: () =>
              Option.some({
                openChat: (partition) => {
                  events.push(`window.openChat:${partition}`);
                },
                clearChatAccount: () => {
                  events.push("window.clearChatAccount");
                },
              }),
            testEnvironments: [ENV_RECORD],
            initialSnapshot: snapA1,
            initialWanted: true,
          });

          // (a) First openSession(A) waits on Deferred; requestChat(true) queues BEFORE signOut,
          // then signOut queues while live Auth still returns sess-a1.
          const firstReconcile = yield* Effect.forkChild(lifecycle.reconcile(snapA1));
          yield* Deferred.await(firstOpenStarted);

          const queuedRequest = yield* Effect.forkChild(lifecycle.requestChat(true));
          yield* Effect.yieldNow;
          const signOutFiber = yield* Effect.forkChild(lifecycle.signOut);
          yield* Effect.yieldNow;

          yield* Deferred.succeed(releaseFirstOpen, undefined);
          yield* Fiber.join(firstReconcile);
          const queuedOpened = yield* Fiber.join(queuedRequest);
          yield* Fiber.join(signOutFiber);

          assert.isFalse(queuedOpened);
          assert.strictEqual(openCalls, 1);
          assert.include(events, `session.close:${partitionA}#1`);
          assert.notInclude(events, `relay.setActiveSession:${partitionA}#1`);
          assert.notInclude(events, `window.openChat:${partitionA}`);
          assert.isTrue(Option.isNone(yield* lifecycle.activePartition));

          // (b) After lifecycle.signOut finishes, before Auth clears sess-a1, a stale reconcile(A)
          // with the same signing-out sessionId (and subsequent requestChat/windowReady) stays blocked.
          yield* lifecycle.reconcile(snapA1);
          assert.isFalse(yield* lifecycle.requestChat(true));
          yield* lifecycle.windowReady;

          assert.strictEqual(openCalls, 1);
          assert.notInclude(events, `window.openChat:${partitionA}`);
          assert.isTrue(Option.isNone(yield* lifecycle.activePartition));

          // Same person A signing back in with a freshly issued sessionId is allowed cleanly.
          const snapA2 = verifiedSnapshot(ACCOUNT_A, "sess-a2");
          yield* SubscriptionRef.set(sessionIdRef, Option.some("sess-a2"));
          yield* SubscriptionRef.set(accountRef, snapA2);
          yield* lifecycle.reconcile(snapA2);

          assert.strictEqual(openCalls, 2);
          assert.include(events, `relay.setActiveSession:${partitionA}#2`);
          assert.strictEqual(events.filter((e) => e === `window.openChat:${partitionA}`).length, 1);
          assert.deepStrictEqual(yield* lifecycle.activePartition, Option.some(partitionA));
        }),
      ),
  );
});
