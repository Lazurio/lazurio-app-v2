import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";

import * as ChatCatalogSession from "./ChatCatalogSession.ts";
import * as EnvironmentSwitcher from "./EnvironmentSwitcher.ts";
import * as PanelSessions from "./PanelSessions.ts";

const OWN = "00000000-0000-4000-8000-0000000e0001";
const OTHER = "00000000-0000-4000-8000-0000000e0002";
const KEY = "0123456789abcdef";

// A session as the panel uses it: what the tests saw it asked to do.
interface FakeSession {
  readonly partition: string;
  readonly cleared: Array<string>;
  readonly downloads: Array<(event: { preventDefault: () => void }) => void>;
}

const harness = (
  key: Option.Option<string>,
  partitionsDirectory: string,
  routing: (session: Electron.Session) => Effect.Effect<void> = () => Effect.void,
) => {
  const made: Array<FakeSession> = [];
  const hardened: Array<string> = [];
  const routed: Array<string> = [];
  const asSession = (fake: FakeSession) => fake as unknown as Electron.Session;
  // Electron gives the same session for the same partition's name.
  const byName = new Map<string, Electron.Session>();
  const options: PanelSessions.PanelSessionsOptions = {
    fromPartition: (partition) => {
      const known = byName.get(partition);
      if (known !== undefined) return known;
      const fake: FakeSession = { partition, cleared: [], downloads: [] };
      const session = {
        ...fake,
        on: (event: string, listener: FakeSession["downloads"][number]) => {
          if (event === "will-download") fake.downloads.push(listener);
        },
        clearStorageData: async () => void fake.cleared.push("storage"),
        clearCache: async () => void fake.cleared.push("cache"),
        clearAuthCache: async () => void fake.cleared.push("auth"),
      };
      made.push(fake);
      const made_ = asSession(session as unknown as FakeSession);
      byName.set(partition, made_);
      return made_;
    },
    harden: (session) =>
      Effect.sync(() => void hardened.push((session as unknown as FakeSession).partition)),
    route: (session) =>
      routing(session).pipe(
        Effect.andThen(
          Effect.sync(() => void routed.push((session as unknown as FakeSession).partition)),
        ),
      ),
    signInKey: Effect.succeed(key),
    partitionsDirectory,
  };
  return { options, made, hardened, routed };
};

const partitionOf = (session: Electron.Session) => (session as unknown as FakeSession).partition;

const logsOf = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.map(Logger.formatJson, (line) => {
      lines.push(line);
    });
    yield* body.pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, "All"),
    );
    return (message: string) => lines.filter((line) => line.includes(message));
  });

const inTemp = <A, E>(
  run: (directory: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    return yield* run(directory);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("PanelSessions", () => {
  it.effect(
    "drops a pending page and selection when the next sign-in has the very same target",
    () =>
      inTemp((directory) =>
        Effect.gen(function* () {
          const target = {
            id: OWN,
            baseHost: "work.example.lazurio.io",
            apps: ["launchpad", "t3code"],
            kind: "work",
            state: "active",
          };
          let account = "A";
          const signIn = Effect.sync(() => Option.some(account));
          const catalog = yield* ChatCatalogSession.make(signIn);
          const switcher = yield* EnvironmentSwitcher.make(() =>
            catalog.listAvailable().map(({ environmentId, name }) => ({
              environmentId,
              name,
              kind: "work" as const,
              access: "own" as const,
            })),
          );
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const test = harness(Option.none(), directory, () =>
            account === "A"
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          );
          const sessions = yield* PanelSessions.make({
            ...test.options,
            signInKey: Effect.suspend(() => Effect.asSome(PanelSessions.signInKeyOf(account))),
          });
          const page = ChatCatalogSession.panelPage(
            catalog,
            Option.some(switcher),
            Option.some(sessions),
          );
          yield* catalog.read(Effect.succeed([target]));
          yield* switcher.toggle;
          assert.deepStrictEqual(yield* switcher.choose, Option.some(OWN));
          const selected = yield* switcher.state;
          assert.deepStrictEqual(selected.current, Option.some(OWN));
          assert.deepStrictEqual(selected.recent, [OWN]);
          const pending = yield* Effect.forkChild(page);
          yield* Deferred.await(started);

          account = "B";
          assert.isTrue(yield* catalog.sync);
          yield* ChatCatalogSession.forgetChatAccount(Option.none(), Option.some(switcher));
          yield* catalog.read(Effect.succeed([target]));
          // Check the state with OWN back in the catalog. An empty list masks stale choices.
          assert.isTrue(Option.isSome(catalog.resolveTarget(OWN)));
          assert.deepStrictEqual(yield* switcher.state, EnvironmentSwitcher.initial);
          const current = Option.getOrThrow(yield* page);
          assert.strictEqual(
            partitionOf(current.session),
            `persist:lazurio-panel-${yield* PanelSessions.signInKeyOf("B")}-${OWN}`,
          );
          yield* Deferred.succeed(release, undefined);
          assert.isTrue(Option.isNone(yield* Fiber.join(pending)));
          assert.strictEqual(Option.getOrThrow(yield* page).session, current.session);
        }),
      ),
  );

  it.effect("keeps a person's own Environment in one persistent partition of the sign-in", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const test = harness(Option.some(KEY), directory);
        const panel = yield* PanelSessions.make(test.options);
        const first = yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        const again = yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        assert.strictEqual(partitionOf(first), `persist:lazurio-panel-${KEY}-${OWN}`);
        assert.strictEqual(again, first);
        // Hardened and routed as the remote views, once.
        assert.deepStrictEqual(test.hardened, [partitionOf(first)]);
        assert.deepStrictEqual(test.routed, [partitionOf(first)]);
      }),
    ),
  );

  it.effect.each([
    { case: "someone else's (service)", access: "service" as const, key: Option.some(KEY) },
    { case: "of an access Auth does not say", access: "unknown" as const, key: Option.some(KEY) },
    { case: "of the person's own, while signed out", access: "own" as const, key: Option.none() },
  ])("gives an Environment $case a new in-memory partition at each opening", ({ access, key }) =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const test = harness(key, directory);
        const panel = yield* PanelSessions.make(test.options);
        const first = yield* panel.sessionFor({ environmentId: OTHER, access });
        const second = yield* panel.sessionFor({ environmentId: OTHER, access });
        assert.notStrictEqual(partitionOf(first), partitionOf(second));
        for (const session of [first, second]) {
          assert.isFalse(partitionOf(session).startsWith("persist:"), partitionOf(session));
          assert.include(partitionOf(session), OTHER);
        }
        assert.deepStrictEqual(test.hardened, [partitionOf(first), partitionOf(second)]);
        assert.deepStrictEqual(test.routed, [partitionOf(first), partitionOf(second)]);
      }),
    ),
  );

  it.effect("makes no session for an identity that is not Auth's", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const test = harness(Option.some(KEY), directory);
        const panel = yield* PanelSessions.make(test.options);
        const refused = yield* Effect.exit(
          panel.sessionFor({ environmentId: "team-01.example", access: "own" }),
        );
        assert.isTrue(Exit.isFailure(refused));
        assert.deepStrictEqual(test.made, []);
      }),
    ),
  );

  it.effect("declines a download in the panel's sessions", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const test = harness(Option.some(KEY), directory);
        const panel = yield* PanelSessions.make(test.options);
        yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        let prevented = false;
        for (const listener of test.made[0]?.downloads ?? []) {
          listener({ preventDefault: () => (prevented = true) });
        }
        assert.isTrue(prevented);
      }),
    ),
  );

  it.effect("clears every panel session at a sign-out, and removes every panel folder", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A partition of this sign-in from an earlier run, never opened in this one, and others'.
        for (const name of [
          `lazurio-panel-${KEY}-00000000-0000-4000-8000-0000000e0009`,
          "lazurio-remote",
          "lazurio-chat",
        ]) {
          yield* fileSystem.makeDirectory(path.join(directory, name, "Cookies"), {
            recursive: true,
          });
        }
        const test = harness(Option.some(KEY), directory);
        const panel = yield* PanelSessions.make(test.options);
        yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        yield* fileSystem.makeDirectory(path.join(directory, `lazurio-panel-${KEY}-${OWN}`));
        yield* panel.sessionFor({ environmentId: OTHER, access: "service" });
        yield* panel.clearAll;
        assert.lengthOf(test.made, 2);
        for (const session of test.made) {
          assert.sameMembers(session.cleared, ["storage", "cache", "auth"], session.partition);
        }
        assert.sameMembers(
          [...(yield* fileSystem.readDirectory(directory))],
          ["lazurio-remote", "lazurio-chat"],
        );
        // The same session again after the sign-out is prepared only once.
        yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        assert.lengthOf(test.hardened, 2);
        assert.lengthOf(test.made[0]?.downloads ?? [], 1);
      }),
    ),
  );

  // main.ts's wiring, which a unit test does not reach: panel sessions follow Native Chat (off by
  // default), and the app's sign-out clears them.
  it.effect("is gated behind Native Chat (off by default) in main.ts, and sign-out clears it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const source = yield* (yield* FileSystem.FileSystem).readFileString(
        path.join(import.meta.dirname, "main.ts"),
      );
      assert.match(
        source,
        /const nativeChatEnabled = yield\* Config\.Boolean\(NativeChatView\.NATIVE_CHAT_FLAG_ENV\)\.pipe\(\s*Config\.withDefault\(false\)/u,
      );
      assert.match(source, /const panelSessions =\s*nativeChatEnabled\s*\?/u);
      const signOut = source.slice(
        source.indexOf("const signOutApp = Effect.suspend("),
        source.indexOf("}).pipe(", source.indexOf("const signOutApp = Effect.suspend(")),
      );
      assert.include(signOut, "PanelSessions.signOutClearing(switches.signOut, panelSessions)");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      case: "with a sign-in",
      key: Option.some(KEY),
      stays: [`lazurio-panel-${KEY}-${OWN}`, "lazurio-panel-memory-x", "lazurio-remote"],
    },
    {
      case: "signed out",
      key: Option.none<string>(),
      stays: ["lazurio-panel-memory-x", "lazurio-remote"],
    },
  ])(
    "removes the panel partitions of every other sign-in before any loads, $case",
    ({ key, stays }) =>
      inTemp((directory) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          for (const name of [
            `lazurio-panel-${KEY}-${OWN}`,
            `lazurio-panel-fedcba9876543210-${OWN}`,
            "lazurio-panel-memory-x",
            "lazurio-remote",
          ]) {
            yield* fileSystem.makeDirectory(path.join(directory, name, "Cookies"), {
              recursive: true,
            });
          }
          yield* PanelSessions.make(harness(key, directory).options);
          assert.sameMembers([...(yield* fileSystem.readDirectory(directory))], stays);
        }),
      ),
  );

  it.effect("clears the panel also when the sign-out ended Auth but Device's stops failed", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const test = harness(Option.some(KEY), directory);
        const panel = yield* PanelSessions.make(test.options);
        yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        yield* fileSystem.makeDirectory(path.join(directory, `lazurio-panel-${KEY}-${OWN}`));
        const notConfirmed = yield* Effect.exit(
          PanelSessions.signOutClearing(Effect.fail("not-confirmed"), Option.some(panel)),
        );
        assert.deepStrictEqual(notConfirmed, Exit.fail("not-confirmed"));
        assert.sameMembers(test.made[0]?.cleared ?? [], ["storage", "cache", "auth"]);
        assert.deepStrictEqual([...(yield* fileSystem.readDirectory(directory))], []);
      }),
    ),
  );

  it.effect("removes the folders also when Electron does not clear a session, and logs it", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const test = harness(Option.some(KEY), directory);
        const panel = yield* PanelSessions.make(test.options);
        const session = yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        Object.assign(session, { clearStorageData: () => Promise.reject(new Error("refused")) });
        yield* fileSystem.makeDirectory(path.join(directory, `lazurio-panel-${KEY}-${OWN}`));
        const logged = yield* logsOf(panel.clearAll);
        assert.lengthOf(logged("A panel session could not be cleared"), 1);
        assert.deepStrictEqual([...(yield* fileSystem.readDirectory(directory))], []);
      }),
    ),
  );

  it.effect("gives a second, simultaneous opening the session only once it is prepared", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const routing = yield* Deferred.make<void>();
        const test = harness(Option.some(KEY), directory, () => Deferred.await(routing));
        const panel = yield* PanelSessions.make(test.options);
        const open = panel.sessionFor({ environmentId: OWN, access: "own" });
        const first = yield* Effect.forkChild(open);
        const second = yield* Effect.forkChild(open);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isUndefined(second.pollUnsafe());
        assert.lengthOf(test.made, 1);
        yield* Deferred.succeed(routing, undefined);
        const sessions = [yield* Fiber.join(first), yield* Fiber.join(second)];
        assert.strictEqual(sessions[0], sessions[1]);
        assert.lengthOf(test.hardened, 1);
        assert.lengthOf(test.routed, 1);
        assert.lengthOf(test.made[0]?.downloads ?? [], 1);
      }),
    ),
  );

  it.effect("prepares a session again after its preparation failed", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        let attempts = 0;
        const test = harness(Option.some(KEY), directory, () =>
          Effect.suspend(() => {
            attempts += 1;
            return attempts === 1 ? Effect.die("the helper did not answer") : Effect.void;
          }),
        );
        const panel = yield* PanelSessions.make(test.options);
        const failed = yield* Effect.exit(panel.sessionFor({ environmentId: OWN, access: "own" }));
        assert.isTrue(Exit.isFailure(failed));
        const session = yield* panel.sessionFor({ environmentId: OWN, access: "own" });
        assert.strictEqual(partitionOf(session), `persist:lazurio-panel-${KEY}-${OWN}`);
        assert.strictEqual(attempts, 2);
        assert.lengthOf(test.routed, 1);
        assert.lengthOf(test.made[0]?.downloads ?? [], 1);
      }),
    ),
  );

  it.effect("logs a panel folder it could not remove, and the start goes on", () =>
    Effect.gen(function* () {
      const fileSystem = FileSystem.makeNoop({
        readDirectory: () => Effect.succeed([`lazurio-panel-fedcba9876543210-${OWN}`]),
        remove: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "remove",
            }),
          ),
      });
      const logged = yield* logsOf(
        PanelSessions.make(harness(Option.some(KEY), "/partitions").options).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      );
      const lines = logged("A panel partition's folder could not be removed");
      assert.lengthOf(lines, 1);
      assert.include(lines[0], "PermissionDenied");
      assert.notInclude(lines[0], "fedcba9876543210");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { case: "is missing, silently", tag: "NotFound" as const, warnings: 0 },
    { case: "cannot be read, with a warning", tag: "PermissionDenied" as const, warnings: 1 },
  ])("starts when the partitions' folder $case", ({ tag, warnings }) =>
    Effect.gen(function* () {
      const fileSystem = FileSystem.makeNoop({
        readDirectory: () =>
          Effect.fail(
            PlatformError.systemError({ _tag: tag, module: "FileSystem", method: "readDirectory" }),
          ),
      });
      const logged = yield* logsOf(
        PanelSessions.make(harness(Option.some(KEY), "/partitions").options).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      );
      assert.lengthOf(logged("The panel's partitions could not be read"), warnings);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("gives a panel view no preload", () => {
    const options = PanelSessions.panelViewOptions({} as Electron.Session);
    assert.notProperty(options.webPreferences ?? {}, "preload");
    assert.isTrue(options.webPreferences?.sandbox);
    assert.isTrue(options.webPreferences?.contextIsolation);
    assert.isFalse(options.webPreferences?.nodeIntegration);
  });

  it.effect(
    "keys a partition by its sign-in, 16 hexadecimal digits, and no two sign-ins alike",
    () =>
      Effect.gen(function* () {
        const first = yield* PanelSessions.signInKeyOf("session-a");
        assert.match(first, /^[0-9a-f]{16}$/u);
        assert.strictEqual(yield* PanelSessions.signInKeyOf("session-a"), first);
        assert.notStrictEqual(yield* PanelSessions.signInKeyOf("session-b"), first);
        assert.notInclude(first, "session");
      }),
  );
});
