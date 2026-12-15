import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { REMOTE_PARTITION } from "./UnifiedWindow.ts";
import {
  authorizeChatSender,
  CHAT_ACCOUNT_PARTITION_PREFIX,
  chatPartitionFor,
  chatViewOptions,
  hardenChatSession,
  isValidChatAccountPartition,
  LEGACY_SHARED_CHAT_PARTITION,
  NativeChatIpcRefused,
  NativeChatPartitionError,
  type ChatIpcFrame,
  type ChatSenderCheck,
  type ChatSessionProvider,
  type HardenChatSessionOptions,
} from "./NativeChatView.ts";

const isPartitionError = Schema.is(NativeChatPartitionError);
const isIpcRefused = Schema.is(NativeChatIpcRefused);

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

const ACCOUNT_A = { issuer: "https://auth-a.lazurio.io/realms/workspace", subject: "user-1" };
const ACCOUNT_B = { issuer: "https://auth-a.lazurio.io/realms/workspace", subject: "user-2" };
const ACCOUNT_A_OTHER_ISSUER = {
  issuer: "https://auth-b.lazurio.io/realms/workspace",
  subject: "user-1",
};

describe("NativeChatView partition and session isolation", () => {
  it("derives distinct per-account partitions from exact untrimmed (issuer, sub), rejects legacy/empty partitions, and keeps full sandbox isolation", () => {
    const partitionA = chatPartitionFor(ACCOUNT_A);
    const partitionB = chatPartitionFor(ACCOUNT_B);
    const partitionOtherIssuer = chatPartitionFor(ACCOUNT_A_OTHER_ISSUER);

    assert.isTrue(partitionA.startsWith(CHAT_ACCOUNT_PARTITION_PREFIX));
    assert.isTrue(isValidChatAccountPartition(partitionA));
    assert.notStrictEqual(partitionA, REMOTE_PARTITION);
    assert.notStrictEqual(partitionA, LEGACY_SHARED_CHAT_PARTITION);
    assert.notStrictEqual(partitionA, partitionB);
    // Changing ONLY issuer with the exact same `sub` must select a different partition.
    assert.notStrictEqual(partitionA, partitionOtherIssuer);

    // OIDC Core §14 / §12.2: exact string comparison without trimming ("abc" vs "abc ").
    const plainSub = chatPartitionFor({ issuer: ACCOUNT_A.issuer, subject: "abc" });
    const paddedSub = chatPartitionFor({ issuer: ACCOUNT_A.issuer, subject: "abc " });
    const paddedIssuer = chatPartitionFor({ issuer: `${ACCOUNT_A.issuer} `, subject: "abc" });
    assert.notStrictEqual(plainSub, paddedSub);
    assert.notStrictEqual(plainSub, paddedIssuer);

    // Empty or whitespace-only issuer/sub is rejected.
    for (const invalid of [
      { issuer: "", subject: "abc" },
      { issuer: "   ", subject: "abc" },
      { issuer: ACCOUNT_A.issuer, subject: "" },
      { issuer: ACCOUNT_A.issuer, subject: "   " },
    ]) {
      assert.throws(() => chatPartitionFor(invalid), /invalid-partition/u);
    }

    const options = chatViewOptions("/app/dist-electron/chat-preload.cjs", partitionA);
    assert.strictEqual(options.webPreferences?.partition, partitionA);
    assert.strictEqual(options.webPreferences?.sandbox, true);
    assert.strictEqual(options.webPreferences?.contextIsolation, true);
    assert.strictEqual(options.webPreferences?.nodeIntegration, false);
    assert.strictEqual(options.webPreferences?.webSecurity, true);
    assert.strictEqual(options.webPreferences?.allowRunningInsecureContent, false);
    assert.strictEqual(options.webPreferences?.webviewTag, false);
    assert.strictEqual(options.webPreferences?.navigateOnDragDrop, false);
    assert.strictEqual(options.webPreferences?.spellcheck, false);

    // Legacy shared `persist:lazurio-chat` and `REMOTE_PARTITION` are refused by chatViewOptions.
    assert.throws(
      () => chatViewOptions("/app/dist-electron/chat-preload.cjs", LEGACY_SHARED_CHAT_PARTITION),
      /legacy-shared-partition/u,
    );
    assert.throws(
      () => chatViewOptions("/app/dist-electron/chat-preload.cjs", REMOTE_PARTITION),
      /shared-with-remote/u,
    );
    assert.throws(
      () => chatViewOptions("/app/dist-electron/chat-preload.cjs", "persist:other"),
      /invalid-partition/u,
    );
  });

  it.effect(
    "resolves verified per-account partition authoritatively, fails closed without Electron, and refuses legacy, remote, default, or aliased storage paths",
    () =>
      Effect.gen(function* () {
        const partitionA = chatPartitionFor(ACCOUNT_A);
        const partitionName = partitionA.replace(/^persist:/u, "");

        // Calling without injected sessions outside Electron fails closed with session-unavailable.
        const noOptionsErr = yield* Effect.flip(hardenChatSession({ partition: partitionA }));
        assert.isTrue(isPartitionError(noOptionsErr));
        assert.strictEqual(noOptionsErr.reason, "session-unavailable");

        const chat = makeFakeSession(`/state/Partitions/${partitionName}`);
        const remote = makeFakeSession("/state/Partitions/lazurio-remote");
        const defaultSess = makeFakeSession("/state/Default");

        const requestedPartitions: Array<string> = [];
        const validProvider: ChatSessionProvider = {
          fromPartition: (partition) => {
            requestedPartitions.push(partition);
            return partition === partitionA ? chat.session : remote.session;
          },
          defaultSession: defaultSess.session,
        };
        const validOptions: HardenChatSessionOptions = {
          sessions: validProvider,
          partition: partitionA,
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

        // Legacy shared `persist:lazurio-chat` is refused BEFORE touching fromPartition.
        requestedPartitions.length = 0;
        const legacyErr = yield* Effect.flip(
          hardenChatSession({
            sessions: validProvider,
            partition: LEGACY_SHARED_CHAT_PARTITION,
          }),
        );
        assert.strictEqual(legacyErr.reason, "legacy-shared-partition");
        assert.deepStrictEqual(requestedPartitions, []);

        // Provider returning remoteSession for account partition is refused.
        const sharedRemoteErr = yield* Effect.flip(
          hardenChatSession({
            partition: partitionA,
            sessions: {
              fromPartition: () => remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(sharedRemoteErr.reason, "shared-with-remote");
        assert.isFalse(remote.recorded.permissionRequestHandler);

        // Provider returning defaultSession for account partition is refused.
        const sharedDefaultErr = yield* Effect.flip(
          hardenChatSession({
            partition: partitionA,
            sessions: {
              fromPartition: (partition) =>
                partition === partitionA ? defaultSess.session : remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(sharedDefaultErr.reason, "shared-with-default");
        assert.isFalse(defaultSess.recorded.permissionRequestHandler);

        // Distinct session objects pointing to remote, default, or legacy storage paths are refused.
        const aliasedLegacy = makeFakeSession("/state/Partitions/lazurio-chat");
        const aliasedLegacyErr = yield* Effect.flip(
          hardenChatSession({
            partition: partitionA,
            sessions: {
              fromPartition: (partition) =>
                partition === partitionA ? aliasedLegacy.session : remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(aliasedLegacyErr.reason, "legacy-shared-partition");
        assert.isFalse(aliasedLegacy.recorded.permissionRequestHandler);

        const aliasedRemote = makeFakeSession("/state/Partitions/lazurio-remote");
        const aliasedRemoteErr = yield* Effect.flip(
          hardenChatSession({
            partition: partitionA,
            sessions: {
              fromPartition: (partition) =>
                partition === partitionA ? aliasedRemote.session : remote.session,
              defaultSession: defaultSess.session,
            },
          }),
        );
        assert.strictEqual(aliasedRemoteErr.reason, "shared-with-remote");
        assert.isFalse(aliasedRemote.recorded.permissionRequestHandler);

        const aliasedDefault = makeFakeSession("/state/Default");
        const aliasedDefaultErr = yield* Effect.flip(
          hardenChatSession({
            partition: partitionA,
            sessions: {
              fromPartition: (partition) =>
                partition === partitionA ? aliasedDefault.session : remote.session,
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

describe("NativeChatView strict IPC sender authorization", () => {
  it("authorizes only a live registered Chat webContents.id on the active Chat session and lazurio-app://shell/ main frame", () => {
    assert.isTrue(isIpcRefused(new NativeChatIpcRefused({ reason: "unregistered-sender" })));
    assert.isTrue(isIpcRefused(new NativeChatIpcRefused({ reason: "wrong-session" })));
    const activeSession = { tag: "account-a-session" };
    const foreignSession = { tag: "account-b-or-remote-session" };
    const registered = new Map<number, unknown>([[42, activeSession]]);
    const localMain = makeMainFrame("lazurio-app://shell/index.html");

    const okCheck: ChatSenderCheck = authorizeChatSender(
      registered,
      {
        sender: { id: 42, session: activeSession, isDestroyed: () => false, mainFrame: localMain },
        senderFrame: localMain,
      },
      activeSession,
    );
    assert.deepStrictEqual(okCheck, { authorized: true });

    // Spoofed sender with registered webContents.id and valid lazurio-app://shell/ main frame
    // but a foreign Electron session must be refused.
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: {
            id: 42,
            session: foreignSession,
            isDestroyed: () => false,
            mainFrame: localMain,
          },
          senderFrame: localMain,
        },
        activeSession,
      ),
      { authorized: false, reason: "wrong-session" },
    );

    // Registered view from a previous session after activeSession switched or cleared is refused.
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: {
            id: 42,
            session: activeSession,
            isDestroyed: () => false,
            mainFrame: localMain,
          },
          senderFrame: localMain,
        },
        foreignSession,
      ),
      { authorized: false, reason: "wrong-session" },
    );
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: {
            id: 42,
            session: activeSession,
            isDestroyed: () => false,
            mainFrame: localMain,
          },
          senderFrame: localMain,
        },
        undefined,
      ),
      { authorized: false, reason: "wrong-session" },
    );

    // Stale or mismatched senderFrame (sender.mainFrame !== senderFrame) is refused.
    const otherMain = makeMainFrame("lazurio-app://shell/index.html");
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: {
            id: 42,
            session: activeSession,
            isDestroyed: () => false,
            mainFrame: otherMain,
          },
          senderFrame: localMain,
        },
        activeSession,
      ),
      { authorized: false, reason: "not-main-frame" },
    );
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: { id: 42, session: activeSession, isDestroyed: () => false, mainFrame: null },
          senderFrame: localMain,
        },
        activeSession,
      ),
      { authorized: false, reason: "not-main-frame" },
    );

    // Destroyed sender is refused even if its id is still registered.
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: { id: 42, session: activeSession, isDestroyed: () => true },
          senderFrame: localMain,
        },
        activeSession,
      ),
      { authorized: false, reason: "destroyed-sender" },
    );

    // Unregistered / stale webContents.id (e.g. closed Chat view or another local view) is refused.
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        { sender: { id: 99, session: activeSession }, senderFrame: localMain },
        activeSession,
      ),
      { authorized: false, reason: "unregistered-sender" },
    );

    // Subframe inside the registered Chat view is refused even with lazurio-app://shell URL.
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: { id: 42, session: activeSession },
          senderFrame: makeSubFrame("lazurio-app://shell/index.html", localMain),
        },
        activeSession,
      ),
      { authorized: false, reason: "not-main-frame" },
    );

    // Detached frame (top === null) or missing senderFrame is refused.
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        {
          sender: { id: 42, session: activeSession },
          senderFrame: makeDetachedFrame("lazurio-app://shell/index.html"),
        },
        activeSession,
      ),
      { authorized: false, reason: "not-main-frame" },
    );
    assert.deepStrictEqual(
      authorizeChatSender(
        registered,
        { sender: { id: 42, session: activeSession }, senderFrame: null },
        activeSession,
      ),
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
        authorizeChatSender(
          registered,
          {
            sender: { id: 42, session: activeSession },
            senderFrame: makeMainFrame(url),
          },
          activeSession,
        ),
        { authorized: false, reason: "not-local-shell" },
        url,
      );
    }
  });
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
    "keeps preload.ts untouched, restricts chat-preload.ts to v2 lazurioDesktopHost with exactly 3 channels, gates main.ts behind an off-by-default flag, and forbids local-backend code",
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
          "lazurioDesktopHost",
          LEGACY_SHARED_CHAT_PARTITION,
          CHAT_ACCOUNT_PARTITION_PREFIX,
          "lazurio:chat-",
        ]) {
          assert.notInclude(preloadSource, forbidden);
        }

        // Isolated chat-preload.ts exposes ONLY window.lazurioDesktopHost (v2) with exactly the 3
        // allowlisted IPC channels (`chat-environments`, `chat-socket-open`, `chat-open-external`).
        const chatPreloadSource = yield* fileSystem.readFileString(
          path.join(srcRoot, "preload/chat-preload.ts"),
        );
        assert.include(chatPreloadSource, 'exposeInMainWorld("lazurioDesktopHost"');
        assert.include(chatPreloadSource, '"lazurio.remote-desktop-bridge.v2"');
        assert.notInclude(chatPreloadSource, 'exposeInMainWorld("lazurio"');
        assert.notInclude(chatPreloadSource, 'exposeInMainWorld("lazurioChat"');
        const declaredChannels = [...chatPreloadSource.matchAll(/"(lazurio:[^"]+)"/gu)].map(
          (match) => match[1] ?? "",
        );
        assert.deepStrictEqual(declaredChannels.toSorted(), [
          "lazurio:chat-environments",
          "lazurio:chat-open-external",
          "lazurio:chat-socket-open",
        ]);

        // main.ts defaults LAZURIO_APP_NATIVE_CHAT to false and gates partition/relay/bundle behind it.
        const mainSource = yield* fileSystem.readFileString(path.join(srcRoot, "main/main.ts"));
        const flagIndex = mainSource.indexOf("Config.Boolean(NativeChatView.NATIVE_CHAT_FLAG_ENV)");
        const gateIndex = mainSource.indexOf("if (nativeChatEnabled) {");
        const relayIndex = mainSource.indexOf("NativeChatRelay.serveNativeChatRelay(");
        const hardenIndex = mainSource.indexOf("NativeChatView.hardenChatSession(");
        const bundleIndex = mainSource.indexOf("LocalScheme.serveChatBundle(");
        assert.isAbove(flagIndex, 0);
        assert.isAbove(gateIndex, flagIndex);
        assert.isAbove(relayIndex, gateIndex);
        assert.isAbove(hardenIndex, relayIndex);
        assert.isAbove(bundleIndex, hardenIndex);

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
