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
  CHAT_PARTITION,
  chatViewOptions,
  hardenChatSession,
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

describe("NativeChatView partition and session isolation", () => {
  it("uses a dedicated CHAT_PARTITION explicitly distinct from REMOTE_PARTITION with full sandbox isolation", () => {
    assert.strictEqual(CHAT_PARTITION, "persist:lazurio-chat");
    assert.notStrictEqual(CHAT_PARTITION, REMOTE_PARTITION);

    const options = chatViewOptions("/app/dist-electron/chat-preload.cjs");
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

describe("NativeChatView strict IPC sender authorization", () => {
  it("authorizes only a live registered Chat webContents.id on a lazurio-app://shell/ main frame", () => {
    assert.isTrue(isIpcRefused(new NativeChatIpcRefused({ reason: "unregistered-sender" })));
    const registered = new Set<number>([42]);
    const localMain = makeMainFrame("lazurio-app://shell/index.html");

    const okCheck: ChatSenderCheck = authorizeChatSender(registered, {
      sender: { id: 42, isDestroyed: () => false, mainFrame: localMain },
      senderFrame: localMain,
    });
    assert.deepStrictEqual(okCheck, { authorized: true });

    // Stale or mismatched senderFrame (sender.mainFrame !== senderFrame) is refused.
    const otherMain = makeMainFrame("lazurio-app://shell/index.html");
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
    "keeps preload.ts untouched, restricts chat-preload.ts to v2 lazurioDesktopHost with exactly 5 channels, gates main.ts behind an off-by-default flag, and forbids local-backend code",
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
          CHAT_PARTITION,
          "lazurio:chat-",
        ]) {
          assert.notInclude(preloadSource, forbidden);
        }

        // Isolated chat-preload.ts exposes ONLY window.lazurioDesktopHost (v2) with exactly the 5
        // allowlisted IPC channels (environments, socket, external link, active and open Environment).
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
          "lazurio:chat-active-environment",
          "lazurio:chat-environments",
          "lazurio:chat-open-environment",
          "lazurio:chat-open-external",
          "lazurio:chat-socket-open",
        ]);

        // main.ts defaults LAZURIO_APP_NATIVE_CHAT to false and gates partition/relay/bundle behind it.
        const mainSource = yield* fileSystem.readFileString(path.join(srcRoot, "main/main.ts"));
        const flagIndex = mainSource.indexOf("Config.Boolean(NativeChatView.NATIVE_CHAT_FLAG_ENV)");
        const gateIndex = mainSource.indexOf("if (nativeChatEnabled) {");
        const hardenIndex = mainSource.indexOf("NativeChatView.hardenChatSession()");
        const relayIndex = mainSource.indexOf("NativeChatRelay.serveNativeChatRelay(");
        const bundleIndex = mainSource.indexOf("LocalScheme.serveChatBundle(");
        assert.isAbove(flagIndex, 0);
        assert.isAbove(gateIndex, flagIndex);
        assert.isAbove(hardenIndex, gateIndex);
        assert.isAbove(relayIndex, hardenIndex);
        assert.isAbove(bundleIndex, relayIndex);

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
