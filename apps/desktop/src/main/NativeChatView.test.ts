import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { REMOTE_PARTITION } from "./MainWindow.ts";
import { makeCatalog } from "./NativeChatCatalog.ts";
import {
  NativeChatSessionError,
  type NativeChatEnvironmentSnapshot,
  type NativeChatSessionShape,
} from "./NativeChatSession.ts";
import {
  authorizeChatSender,
  CHAT_CONNECT_CHANNEL,
  CHAT_DISCONNECT_CHANNEL,
  CHAT_PARTITION,
  CHAT_SEND_MESSAGE_CHANNEL,
  CHAT_STATE_CHANNEL,
  CHAT_SUBSCRIBE_THREAD_CHANNEL,
  chatViewOptions,
  hardenChatSession,
  MAX_CHAT_IPC_PAYLOAD_BYTES,
  NativeChatBridgeError,
  NativeChatIpcRefused,
  NativeChatPartitionError,
  sanitizeBridgeSnapshot,
  serveNativeChatBridge,
  type ChatIpcEvent,
  type ChatIpcFrame,
  type ChatIpcHost,
  type ChatSenderCheck,
  type ChatSessionProvider,
  type HardenChatSessionOptions,
  type NativeChatBridge,
  type NativeChatBridgeOptions,
  type NativeChatBridgeSnapshot,
  type NativeChatBridgeState,
  type NativeChatBridgeView,
} from "./NativeChatView.ts";

const isPartitionError = Schema.is(NativeChatPartitionError);
const isIpcRefused = Schema.is(NativeChatIpcRefused);
const isBridgeError = Schema.is(NativeChatBridgeError);

const makeMainFrame = (url: string): ChatIpcFrame => {
  const frame: { url: string; top: ChatIpcFrame | null; parent: ChatIpcFrame | null } = {
    url,
    top: null,
    parent: null,
  };
  frame.top = frame;
  return frame;
};

const makeDetachedFrame = (url: string): ChatIpcFrame => ({
  url,
  top: null,
  parent: null,
});

const makeSubFrame = (url: string, parent: ChatIpcFrame): ChatIpcFrame => ({
  url,
  top: parent.top ?? parent,
  parent,
});

interface RecordedSessionHardening {
  permissionRequestHandler: boolean;
  permissionCheckHandler: boolean;
  devicePermissionHandler: boolean;
  displayMediaRequestHandler: boolean;
  devicePermissionResult: boolean | undefined;
}

const makeFakeSession = (storagePath: string | null = null) => {
  const recorded: RecordedSessionHardening = {
    permissionRequestHandler: false,
    permissionCheckHandler: false,
    devicePermissionHandler: false,
    displayMediaRequestHandler: false,
    devicePermissionResult: undefined,
  };
  const session = {
    getStoragePath: () => storagePath,
    setPermissionRequestHandler: () => {
      recorded.permissionRequestHandler = true;
    },
    setPermissionCheckHandler: () => {
      recorded.permissionCheckHandler = true;
    },
    setDevicePermissionHandler: (handler: () => boolean) => {
      recorded.devicePermissionHandler = true;
      recorded.devicePermissionResult = handler();
    },
    setDisplayMediaRequestHandler: () => {
      recorded.displayMediaRequestHandler = true;
    },
  } as unknown as Electron.Session;
  return { session, recorded };
};

const makeFakeIpcHost = () => {
  const handlers = new Map<string, (event: ChatIpcEvent, argument: unknown) => Promise<unknown>>();
  const host: ChatIpcHost = {
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  const invoke = (channel: string, event: ChatIpcEvent, argument?: unknown) =>
    Effect.tryPromise({
      try: async () => {
        const handler = handlers.get(channel);
        if (handler === undefined) throw new Error(`missing channel ${channel}`);
        return JSON.stringify(await handler(event, argument)) ?? "";
      },
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    });
  return { host, handlers, invoke };
};

describe("NativeChatView partition and session isolation", () => {
  it("uses a dedicated CHAT_PARTITION explicitly distinct from REMOTE_PARTITION with full sandbox isolation", () => {
    assert.strictEqual(CHAT_PARTITION, "persist:lazurio-chat");
    assert.notStrictEqual(CHAT_PARTITION, REMOTE_PARTITION);

    const options = chatViewOptions("/app/dist-electron/preload.cjs");
    assert.strictEqual(options.webPreferences?.partition, CHAT_PARTITION);
    assert.strictEqual(options.webPreferences?.sandbox, true);
    assert.strictEqual(options.webPreferences?.contextIsolation, true);
    assert.strictEqual(options.webPreferences?.nodeIntegration, false);
    assert.strictEqual(options.webPreferences?.webSecurity, true);
    assert.strictEqual(options.webPreferences?.allowRunningInsecureContent, false);
    assert.strictEqual(options.webPreferences?.webviewTag, false);
    assert.strictEqual(options.webPreferences?.navigateOnDragDrop, false);
    assert.strictEqual(options.webPreferences?.spellcheck, false);
  });

  it.effect(
    "resolves persist:lazurio-chat authoritatively, fails closed with no Electron session, and refuses shared remote/default sessions or storage paths",
    () =>
      Effect.gen(function* () {
        // Calling with no options outside Electron fails closed with session-unavailable.
        const noOptionsErr = yield* Effect.flip(hardenChatSession());
        assert.isTrue(isPartitionError(noOptionsErr));
        assert.strictEqual(noOptionsErr.reason, "session-unavailable");

        const chat = makeFakeSession("/state/Partitions/lazurio-chat");
        const remote = makeFakeSession("/state/Partitions/lazurio-remote");
        const defaultSess = makeFakeSession("/state/Default");

        const validProvider: ChatSessionProvider = {
          fromPartition: (partition) =>
            partition === CHAT_PARTITION ? chat.session : remote.session,
          defaultSession: defaultSess.session,
        };
        const validOptions: HardenChatSessionOptions = {
          sessions: validProvider,
          partition: CHAT_PARTITION,
        };
        const hardened = yield* hardenChatSession(validOptions);
        assert.strictEqual(hardened, chat.session);
        assert.isTrue(chat.recorded.permissionRequestHandler);
        assert.isTrue(chat.recorded.permissionCheckHandler);
        assert.isTrue(chat.recorded.devicePermissionHandler);
        assert.isTrue(chat.recorded.displayMediaRequestHandler);
        assert.strictEqual(chat.recorded.devicePermissionResult, false);
        assert.isFalse(remote.recorded.permissionRequestHandler);
        assert.isFalse(defaultSess.recorded.permissionRequestHandler);

        // Provider returning remoteSession for CHAT_PARTITION is refused.
        const sharedRemoteErr = yield* Effect.flip(
          hardenChatSession({
            sessions: {
              fromPartition: () => remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(sharedRemoteErr.reason, "shared-with-remote");
        assert.isFalse(remote.recorded.permissionRequestHandler);

        // Provider returning defaultSession for CHAT_PARTITION is refused.
        const sharedDefaultErr = yield* Effect.flip(
          hardenChatSession({
            sessions: {
              fromPartition: (partition) =>
                partition === CHAT_PARTITION ? defaultSess.session : remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(sharedDefaultErr.reason, "shared-with-default");
        assert.isFalse(defaultSess.recorded.permissionRequestHandler);

        // Distinct session objects pointing to the same storage path as remote/default are refused.
        const aliasedRemote = makeFakeSession("/state/Partitions/lazurio-remote");
        const aliasedRemoteErr = yield* Effect.flip(
          hardenChatSession({
            sessions: {
              fromPartition: (partition) =>
                partition === CHAT_PARTITION ? aliasedRemote.session : remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(aliasedRemoteErr.reason, "shared-with-remote");
        assert.isFalse(aliasedRemote.recorded.permissionRequestHandler);

        const aliasedDefault = makeFakeSession("/state/Default");
        const aliasedDefaultErr = yield* Effect.flip(
          hardenChatSession({
            sessions: {
              fromPartition: (partition) =>
                partition === CHAT_PARTITION ? aliasedDefault.session : remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(aliasedDefaultErr.reason, "shared-with-default");
        assert.isFalse(aliasedDefault.recorded.permissionRequestHandler);

        // Using REMOTE_PARTITION or an arbitrary partition name is refused before hardening.
        const sharedNameErr = yield* Effect.flip(
          hardenChatSession({
            sessions: validProvider,
            partition: REMOTE_PARTITION,
          }),
        );
        assert.strictEqual(sharedNameErr.reason, "shared-with-remote");

        const invalidErr = yield* Effect.flip(
          hardenChatSession({
            sessions: validProvider,
            partition: "persist:other",
          }),
        );
        assert.strictEqual(invalidErr.reason, "invalid-partition");
      }),
  );
});

describe("NativeChatView strict IPC authorization and allowlisted zero-secret bridge", () => {
  it("authorizes only a live registered Chat webContents.id on a lazurio-app://shell/ main frame", () => {
    const registered = new Set<number>([42]);
    const localMain = makeMainFrame("lazurio-app://shell/index.html?view=chat");

    const okCheck: ChatSenderCheck = authorizeChatSender(registered, {
      sender: { id: 42, isDestroyed: () => false, mainFrame: localMain },
      senderFrame: localMain,
    });
    assert.deepStrictEqual(okCheck, { authorized: true });

    // Stale or mismatched senderFrame (sender.mainFrame !== senderFrame) is refused.
    const otherMain = makeMainFrame("lazurio-app://shell/index.html?view=chat");
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42, isDestroyed: () => false, mainFrame: otherMain },
        senderFrame: localMain,
      }),
      { authorized: false, reason: "not-main-frame" },
    );
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42, isDestroyed: () => false, mainFrame: null },
        senderFrame: localMain,
      }),
      { authorized: false, reason: "not-main-frame" },
    );

    // Destroyed sender is refused even if its id is still registered.
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42, isDestroyed: () => true },
        senderFrame: localMain,
      }),
      { authorized: false, reason: "destroyed-sender" },
    );

    // Unregistered webContents.id (e.g. another local view or remote tab) is refused.
    assert.deepStrictEqual(
      authorizeChatSender(registered, { sender: { id: 99 }, senderFrame: localMain }),
      { authorized: false, reason: "unregistered-sender" },
    );

    // Subframe inside the registered Chat view is refused even with lazurio-app://shell URL.
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42 },
        senderFrame: makeSubFrame("lazurio-app://shell/index.html", localMain),
      }),
      { authorized: false, reason: "not-main-frame" },
    );

    // Detached frame (top === null) or missing senderFrame is refused.
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42 },
        senderFrame: makeDetachedFrame("lazurio-app://shell/index.html"),
      }),
      { authorized: false, reason: "not-main-frame" },
    );
    assert.deepStrictEqual(
      authorizeChatSender(registered, { sender: { id: 42 }, senderFrame: null }),
      { authorized: false, reason: "not-main-frame" },
    );

    // Remote origins, credentialed shell URLs, file://, about:blank, and look-alike hosts are refused.
    for (const url of [
      "https://launchpad.env-01.example.lazurio.io/",
      "https://t3code.env-01.example.lazurio.io/",
      "file:///index.html",
      "about:blank",
      "lazurio-app://other/index.html",
      "lazurio-app://user:pass@shell/index.html",
      "lazurio-app://shell:8080/index.html",
    ]) {
      assert.deepStrictEqual(
        authorizeChatSender(registered, {
          sender: { id: 42 },
          senderFrame: makeMainFrame(url),
        }),
        { authorized: false, reason: "not-local-shell" },
        url,
      );
    }
  });

  it.effect(
    "enforces sender authorization, allowlisted outage/error projection with zero leaked IDs or details, and scope cleanup",
    () =>
      Effect.gen(function* () {
        const secrets = {
          refreshToken: "auth-refresh-secret-NEVER-LEAK",
          pairingToken: "pairing-access-secret-NEVER-LEAK",
          accessToken: "chat-dpop-access-NEVER-LEAK",
          wsTicket: "ws-ticket-secret-NEVER-LEAK",
          dpopPrivateD: "dpop-private-key-d-NEVER-LEAK",
          arbitraryOutageText: "opaque-upstream-blob-UNMATCHED-BY-REGEX-49182",
          rejectedEnvId: "env-unknown-SENSITIVE-ID-771",
          rawTransportDetail: "proxy-detail-secret-TOKEN-9941",
          rawDefectSecret: "defect-stack-secret-KEY-5510",
        };

        const target = {
          environmentId: "00000000-0000-4000-8000-0000000e0001",
          chatOrigin: "https://t3code.env-01.example.lazurio.io",
        };
        // The Environments as Lazurio Auth's records describe them, named as their Launchpads are.
        const record = (id: string, slug: string) => ({
          id,
          kind: "work",
          baseHost: `${slug}.example.lazurio.io`,
          apps: ["launchpad", "t3code"],
          state: "active",
        });
        const names: Record<string, { name: string; organization?: string }> = {
          "https://launchpad.env-01.example.lazurio.io": {
            name: "Pracovní stanice",
            organization: "Ukázková Organizace",
          },
          "https://launchpad.env-fail-outage.example.lazurio.io": { name: "Výpadek Prostředí" },
          "https://launchpad.env-fail-defect.example.lazurio.io": { name: "Chybové Prostředí" },
        };
        const catalog = makeCatalog(
          [
            record("00000000-0000-4000-8000-0000000e0001", "env-01"),
            record("00000000-0000-4000-8000-0000000e0002", "env-fail-outage"),
            record("00000000-0000-4000-8000-0000000e0003", "env-fail-defect"),
          ],
          (origin) => names[origin],
        );

        // Attach extra secret fields onto an object passed through sanitizeBridgeSnapshot to prove
        // the allowlist projection strips everything outside the public snapshot contract (including
        // raw chatOrigin, credentialGeneration, and internal sessionId).
        const pollutedSnapshot = {
          environmentId: target.environmentId,
          chatOrigin: target.chatOrigin,
          credentialGeneration: 2,
          state: {
            phase: "connected" as const,
            generation: 2,
            sessionId: "session-gen-2",
            activeThreads: ["thread-1"],
            availableThreads: [
              {
                threadId: "thread-1",
                title: "Plánování kvartálu",
                leakedThreadSecret: secrets.accessToken,
              },
            ],
          },
          ...secrets,
        } as unknown as NativeChatEnvironmentSnapshot;

        // Outage states project strictly to allowlisted code: "outage" (zero arbitrary reason text).
        const outageSnapshot: NativeChatEnvironmentSnapshot = {
          environmentId: target.environmentId,
          chatOrigin: target.chatOrigin,
          credentialGeneration: 2,
          state: {
            phase: "outage",
            generation: 2,
            attempt: 1,
            retryInMs: 15_000,
            reason: `${secrets.arbitraryOutageText} wsTicket=${secrets.wsTicket}`,
          },
        };
        const sanitizedOutage: NativeChatBridgeSnapshot = sanitizeBridgeSnapshot(outageSnapshot, {
          name: "Pracovní stanice",
          organization: "Ukázková Organizace",
        });
        const outageState: NativeChatBridgeState = sanitizedOutage.state;
        assert.strictEqual(outageState.phase, "outage");
        if (outageState.phase === "outage") {
          assert.strictEqual(outageState.code, "outage");
        }
        assert.notInclude(JSON.stringify(sanitizedOutage), secrets.arbitraryOutageText);
        assert.notInclude(JSON.stringify(sanitizedOutage), secrets.wsTicket);
        assert.notInclude(JSON.stringify(sanitizedOutage), target.chatOrigin);

        const subscribed: Array<string> = [];
        const sentMessages: Array<string> = [];
        const disconnected: Array<string> = [];
        const loadedOlderFor: Array<string> = [];
        const searchedQueries: Array<string> = [];
        let refreshThreadsCount = 0;
        let pendingWipeFailures = true;

        const fakeSession: Pick<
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
        > = {
          listSnapshots: Effect.succeed([pollutedSnapshot]),
          hasPendingWipeFailures: Effect.sync(() => pendingWipeFailures),
          connect: (req) => {
            if (req.environmentId === "00000000-0000-4000-8000-0000000e0002") {
              return Effect.fail(
                new NativeChatSessionError({
                  reason: "outage",
                  environmentId: req.environmentId,
                  detail: secrets.rawTransportDetail,
                }),
              );
            }
            if (req.environmentId === "00000000-0000-4000-8000-0000000e0003") {
              return Effect.die(new Error(secrets.rawDefectSecret));
            }
            return Effect.succeed(pollutedSnapshot);
          },
          refreshThreads: () =>
            Effect.sync(() => {
              refreshThreadsCount += 1;
            }),
          loadOlderThreads: (envId) =>
            Effect.sync(() => {
              loadedOlderFor.push(envId);
            }),
          searchThreads: (envId, query) =>
            Effect.sync(() => {
              searchedQueries.push(`${envId}:${query}`);
            }),
          subscribeThread: (envId, threadId) => {
            if (envId === secrets.rejectedEnvId) {
              return Effect.fail(
                new NativeChatSessionError({
                  reason: "unknown-environment",
                  environmentId: envId,
                  detail: secrets.rawTransportDetail,
                }),
              );
            }
            return Effect.sync(() => {
              subscribed.push(`${envId}:${threadId}`);
            });
          },
          sendThreadMessage: (envId, threadId, payload) => {
            if (envId === secrets.rejectedEnvId) {
              return Effect.fail(
                new NativeChatSessionError({
                  reason: "unknown-environment",
                  environmentId: envId,
                  detail: secrets.rawTransportDetail,
                }),
              );
            }
            return Effect.sync(() => {
              sentMessages.push(`${envId}:${threadId}:${payload}`);
            });
          },
          disconnect: (envId, disconnectOptions) => {
            if (envId === secrets.rejectedEnvId) {
              return Effect.fail(
                new NativeChatSessionError({
                  reason: "unknown-environment",
                  environmentId: envId,
                  detail: secrets.rawTransportDetail,
                }),
              );
            }
            return Effect.sync(() => {
              pendingWipeFailures = false;
              disconnected.push(
                `${envId}:${disconnectOptions?.removeIfWiped === true ? "remove" : "keep"}`,
              );
            });
          },
        };

        const { host, handlers, invoke } = makeFakeIpcHost();
        const bridgeOptions: NativeChatBridgeOptions = {
          session: fakeSession,
          catalog,
          ipc: host,
        };

        let capturedBridge: NativeChatBridge | undefined;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* serveNativeChatBridge(bridgeOptions);
            capturedBridge = bridge;
            bridge.registerChatView(77);
            bridge.registerChatView(-1);
            bridge.registerChatView(0);
            assert.isTrue(bridge.isRegisteredChatView(77));
            assert.isFalse(bridge.isRegisteredChatView(-1));
            assert.isFalse(bridge.isRegisteredChatView(0));
            assert.isTrue(
              isIpcRefused(new NativeChatIpcRefused({ reason: "unregistered-sender" })),
            );
            assert.isTrue(isBridgeError(new NativeChatBridgeError({ code: "outage" })));

            const authorizedMain = makeMainFrame("lazurio-app://shell/index.html?view=chat");
            const authorizedEvent: ChatIpcEvent = {
              sender: { id: 77, isDestroyed: () => false, mainFrame: authorizedMain },
              senderFrame: authorizedMain,
            };
            const remoteTabEvent: ChatIpcEvent = {
              sender: { id: 88 },
              senderFrame: makeMainFrame("https://launchpad.env-01.example.lazurio.io/"),
            };
            const subframeEvent: ChatIpcEvent = {
              sender: { id: 77 },
              senderFrame: makeSubFrame(
                "lazurio-app://shell/frame.html",
                makeMainFrame("lazurio-app://shell/index.html"),
              ),
            };

            // Unauthorized remote tab and subframe are refused on every single channel.
            for (const channel of [
              CHAT_STATE_CHANNEL,
              CHAT_CONNECT_CHANNEL,
              CHAT_SUBSCRIBE_THREAD_CHANNEL,
              CHAT_SEND_MESSAGE_CHANNEL,
              CHAT_DISCONNECT_CHANNEL,
            ]) {
              for (const badEvent of [remoteTabEvent, subframeEvent]) {
                const err = yield* Effect.flip(invoke(channel, badEvent));
                assert.include(err, "native chat IPC refused");
              }
            }

            // Session errors and defects map to closed allowlisted codes without echoing rejected
            // IDs, arbitrary transport details, or raw defect text.
            for (const [channel, arg] of [
              [
                CHAT_SUBSCRIBE_THREAD_CHANNEL,
                { environmentId: secrets.rejectedEnvId, threadId: "t1" },
              ],
              [
                CHAT_SEND_MESSAGE_CHANNEL,
                { environmentId: secrets.rejectedEnvId, threadId: "t1", payload: "hi" },
              ],
              [CHAT_DISCONNECT_CHANNEL, { environmentId: secrets.rejectedEnvId }],
            ] as const) {
              const err = yield* Effect.flip(invoke(channel, authorizedEvent, arg));
              assert.include(err, "native chat bridge error: unknown-environment");
              assert.notInclude(err, secrets.rejectedEnvId);
              assert.notInclude(err, secrets.rawTransportDetail);
            }

            const outageErr = yield* Effect.flip(
              invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, {
                environmentId: "00000000-0000-4000-8000-0000000e0002",
              }),
            );
            assert.include(outageErr, "native chat bridge error: outage");
            assert.notInclude(outageErr, "00000000-0000-4000-8000-0000000e0002");
            assert.notInclude(outageErr, secrets.rawTransportDetail);

            const defectErr = yield* Effect.flip(
              invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, {
                environmentId: "00000000-0000-4000-8000-0000000e0003",
              }),
            );
            assert.include(defectErr, "native chat bridge error: unexpected");
            assert.notInclude(defectErr, secrets.rawDefectSecret);

            // Unknown Environment IDs (not in main-process catalog) fail closed with
            // unknown-environment; empty IDs or malformed arguments fail with invalid-argument.
            const unknownEnvErr = yield* Effect.flip(
              invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, {
                environmentId: "env-not-in-catalog",
              }),
            );
            assert.include(unknownEnvErr, "native chat bridge error: unknown-environment");
            assert.notInclude(unknownEnvErr, "env-not-in-catalog");

            const emptyEnvErr = yield* Effect.flip(
              invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, {
                environmentId: "   ",
              }),
            );
            assert.include(emptyEnvErr, "invalid-argument");

            const emptyThreadErr = yield* Effect.flip(
              invoke(CHAT_SUBSCRIBE_THREAD_CHANNEL, authorizedEvent, {
                environmentId: target.environmentId,
                threadId: "   ",
              }),
            );
            assert.include(emptyThreadErr, "invalid-argument");

            const oversizedPayloadErr = yield* Effect.flip(
              invoke(CHAT_SEND_MESSAGE_CHANNEL, authorizedEvent, {
                environmentId: target.environmentId,
                threadId: "thread-1",
                payload: "x".repeat(MAX_CHAT_IPC_PAYLOAD_BYTES + 1),
              }),
            );
            assert.include(oversizedPayloadErr, "invalid-argument");

            // Authorized Chat view can invoke the narrow bridge and receives zero secrets, URLs,
            // internal session IDs, or credential generations.
            const connected = yield* invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, {
              environmentId: target.environmentId,
            });
            const listed = yield* invoke(CHAT_STATE_CHANNEL, authorizedEvent);
            assert.strictEqual(refreshThreadsCount, 0);
            const refreshedListed = yield* invoke(CHAT_STATE_CHANNEL, authorizedEvent, {
              refresh: true,
            });
            assert.strictEqual(refreshThreadsCount, 1);
            assert.strictEqual(refreshedListed, listed);
            yield* invoke(CHAT_STATE_CHANNEL, authorizedEvent, {
              loadOlderFor: target.environmentId,
            });
            yield* invoke(CHAT_STATE_CHANNEL, authorizedEvent, {
              search: { environmentId: target.environmentId, query: "plan" },
            });
            assert.deepStrictEqual(loadedOlderFor, [target.environmentId]);
            assert.deepStrictEqual(searchedQueries, [`${target.environmentId}:plan`]);
            for (const badStateArg of [
              { refresh: "yes" },
              { loadOlderFor: "   " },
              { search: { environmentId: "   ", query: "plan" } },
              { unknown: true },
              "bad",
            ]) {
              const badStateErr = yield* Effect.flip(
                invoke(CHAT_STATE_CHANNEL, authorizedEvent, badStateArg),
              );
              assert.include(badStateErr, "invalid-argument");
            }
            const parsedView = JSON.parse(listed) as NativeChatBridgeView;
            assert.strictEqual(parsedView.environments.length, 3);
            assert.strictEqual(parsedView.connections.length, 1);
            assert.strictEqual(parsedView.connections[0]?.name, "Pracovní stanice");
            assert.strictEqual(parsedView.connections[0]?.organization, "Ukázková Organizace");
            assert.strictEqual(parsedView.connections[0]?.state.phase, "connected");
            if (parsedView.connections[0]?.state.phase === "connected") {
              assert.deepStrictEqual(parsedView.connections[0].state.availableThreads, [
                { threadId: "thread-1", title: "Plánování kvartálu" },
              ]);
            }
            assert.isTrue(parsedView.pendingWipeWarning);

            yield* invoke(CHAT_SUBSCRIBE_THREAD_CHANNEL, authorizedEvent, {
              environmentId: target.environmentId,
              threadId: "thread-1",
            });
            yield* invoke(CHAT_SEND_MESSAGE_CHANNEL, authorizedEvent, {
              environmentId: target.environmentId,
              threadId: "thread-1",
              payload: "hello",
            });
            yield* invoke(CHAT_DISCONNECT_CHANNEL, authorizedEvent, {
              environmentId: target.environmentId,
            });

            assert.deepStrictEqual(subscribed, ["00000000-0000-4000-8000-0000000e0001:thread-1"]);
            assert.deepStrictEqual(sentMessages, [
              "00000000-0000-4000-8000-0000000e0001:thread-1:hello",
            ]);
            assert.deepStrictEqual(disconnected, ["00000000-0000-4000-8000-0000000e0001:remove"]);

            const wireText = JSON.stringify({
              connected,
              listed,
              sanitized: sanitizeBridgeSnapshot(pollutedSnapshot, {
                name: "Pracovní stanice",
                organization: "Ukázková Organizace",
              }),
            });
            for (const secret of Object.values(secrets)) {
              assert.notInclude(wireText, secret);
            }
            assert.notInclude(wireText, target.chatOrigin);
            assert.notInclude(wireText, "session-gen-2");
            assert.notInclude(wireText, "credentialGeneration");

            const loadFailedProjected = sanitizeBridgeSnapshot(
              {
                ...pollutedSnapshot,
                state: {
                  phase: "connected",
                  generation: 2,
                  activeThreads: [],
                  availableThreads: [],
                  threadsLoadFailed: true,
                },
              },
              { name: "Pracovní stanice" },
            );
            assert.deepStrictEqual(loadFailedProjected.state, {
              phase: "connected",
              activeThreads: [],
              availableThreads: [],
              threadsLoadFailed: true,
            });

            const pagingProjected = sanitizeBridgeSnapshot(
              {
                ...pollutedSnapshot,
                state: {
                  phase: "connected",
                  generation: 2,
                  activeThreads: [],
                  availableThreads: [
                    {
                      threadId: "t-valid-time",
                      title: "Budget",
                      updatedAt: "2026-12-09T10:30:00Z",
                      settledAt: "2026-12-09T10:30:00Z",
                    },
                    {
                      threadId: "t-invalid-time",
                      title: "Bad time",
                      updatedAt: "not-a-date",
                    },
                  ],
                  threadsSnapshotTruncated: true,
                  hasOlderThreads: true,
                  olderThreadsCount: 15,
                  olderThreadsLoadFailed: true,
                  search: {
                    query: "Budget",
                    results: [
                      {
                        threadId: "t-valid-time",
                        title: "Budget",
                        updatedAt: "2026-12-09T10:30:00Z",
                        leakedSearchSecret: "secret-snippet-must-not-leak",
                      } as unknown as { threadId: string; title: string; updatedAt: string },
                    ],
                  },
                },
              },
              { name: "Pracovní stanice" },
            );
            assert.deepStrictEqual(pagingProjected.state, {
              phase: "connected",
              activeThreads: [],
              availableThreads: [
                { threadId: "t-valid-time", title: "Budget", updatedAt: "2026-12-09T10:30:00Z" },
                { threadId: "t-invalid-time", title: "Bad time" },
              ],
              threadsSnapshotTruncated: true,
              hasOlderThreads: true,
              olderThreadsCount: 15,
              olderThreadsLoadFailed: true,
              search: {
                query: "Budget",
                results: [
                  { threadId: "t-valid-time", title: "Budget", updatedAt: "2026-12-09T10:30:00Z" },
                ],
              },
            });
            assert.notInclude(JSON.stringify(pagingProjected), "secret-snippet-must-not-leak");
            assert.notInclude(JSON.stringify(pagingProjected), "settledAt");

            // Unregistering immediately revokes IPC access for that view.
            bridge.unregisterChatView(77);
            assert.isFalse(bridge.isRegisteredChatView(77));
            const afterUnregister = yield* Effect.flip(invoke(CHAT_STATE_CHANNEL, authorizedEvent));
            assert.include(afterUnregister, "unregistered-sender");
          }),
        );

        // Closing the bridge scope removes all 5 IPC handlers and rejects further registration.
        assert.strictEqual(handlers.size, 0);
        capturedBridge?.registerChatView(99);
        assert.isFalse(capturedBridge?.isRegisteredChatView(99) ?? true);
      }),
  );
});

const collectTsFiles = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const entries = yield* fileSystem.readDirectory(directory);
    const results: Array<string> = [];
    for (const entry of entries) {
      const full = path.join(directory, entry);
      const info = yield* fileSystem.stat(full);
      if (info.type === "Directory") {
        const nested = yield* collectTsFiles(fileSystem, path, full);
        results.push(...nested);
      } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
        results.push(full);
      }
    }
    return results;
  });

describe("Option 1 no-local-backend and feature-flagged boundary contract", () => {
  it.effect(
    "keeps preload.ts untouched, restricts chat-preload.ts to the 5 allowlisted channels, gates main.ts behind an off-by-default flag, and forbids local-backend code",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const srcRoot = path.resolve(import.meta.dirname, "..");

        // Regular local windows' preload.ts never exposes any Native Chat API or channel.
        const preloadSource = yield* fileSystem.readFileString(
          path.join(srcRoot, "preload/preload.ts"),
        );
        for (const forbidden of [
          "NativeChatView",
          "lazurioChat",
          CHAT_PARTITION,
          CHAT_STATE_CHANNEL,
          CHAT_CONNECT_CHANNEL,
          CHAT_SUBSCRIBE_THREAD_CHANNEL,
          CHAT_SEND_MESSAGE_CHANNEL,
          CHAT_DISCONNECT_CHANNEL,
        ]) {
          assert.notInclude(preloadSource, forbidden);
        }

        // Isolated chat-preload.ts exposes ONLY window.lazurioChat on the 5 allowlisted channels.
        const chatPreloadSource = yield* fileSystem.readFileString(
          path.join(srcRoot, "preload/chat-preload.ts"),
        );
        assert.include(chatPreloadSource, 'exposeInMainWorld("lazurioChat"');
        assert.notInclude(chatPreloadSource, 'exposeInMainWorld("lazurio"');
        for (const channel of [
          "CHAT_STATE_CHANNEL",
          "CHAT_CONNECT_CHANNEL",
          "CHAT_SUBSCRIBE_THREAD_CHANNEL",
          "CHAT_SEND_MESSAGE_CHANNEL",
          "CHAT_DISCONNECT_CHANNEL",
        ]) {
          assert.include(chatPreloadSource, channel);
        }

        // main.ts defaults LAZURIO_APP_NATIVE_CHAT to false and gates partition/bridge/panel behind it.
        const mainSource = yield* fileSystem.readFileString(path.join(srcRoot, "main/main.ts"));
        const flagIndex = mainSource.indexOf("Config.Boolean(NativeChatView.NATIVE_CHAT_FLAG_ENV)");
        const gateIndex = mainSource.indexOf("if (nativeChatEnabled) {");
        const hardenIndex = mainSource.indexOf("NativeChatView.hardenChatSession()");
        const bridgeIndex = mainSource.indexOf("NativeChatView.serveNativeChatBridge(");
        const panelIndex = mainSource.indexOf("NativeChatPanel.make(");
        assert.isAbove(flagIndex, 0);
        assert.isAbove(gateIndex, flagIndex);
        assert.isAbove(hardenIndex, gateIndex);
        assert.isAbove(bridgeIndex, hardenIndex);
        assert.isAbove(panelIndex, bridgeIndex);

        const files = yield* collectTsFiles(fileSystem, path, srcRoot);
        assert.isAbove(files.length, 20);

        const forbiddenTokens = [
          "t3code/apps/desktop",
          "DesktopWslBackend",
          "DesktopBackendRecoveryProcess",
          "LoopbackTunnel",
          "BrowserImport",
          "DesktopAppActivation",
        ];

        for (const file of files) {
          const relative = path.relative(srcRoot, file).replaceAll("\\", "/");
          if (relative === "main/NativeChatView.test.ts") continue;
          const content = yield* fileSystem.readFileString(file);
          for (const token of forbiddenTokens) {
            assert.notInclude(
              content,
              token,
              `forbidden local-backend reference "${token}" found in ${relative}`,
            );
          }
          // Only AuthClient.ts (RFC 8252 one-shot OAuth callback) and test files may create listeners.
          const isTestFile = relative.endsWith(".test.ts") || relative.endsWith(".test.tsx");
          if (!isTestFile && relative !== "main/AuthClient.ts") {
            assert.notMatch(
              content,
              /\bcreateServer\s*\(|\.\s*listen\s*\(/u,
              `unexpected loopback/server listener in production file ${relative}`,
            );
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
