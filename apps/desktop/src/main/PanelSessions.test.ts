import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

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

const harness = (key: Option.Option<string>, partitionsDirectory: string) => {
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
      Effect.sync(() => void routed.push((session as unknown as FakeSession).partition)),
    signInKey: Effect.succeed(key),
    partitionsDirectory,
  };
  return { options, made, hardened, routed };
};

const partitionOf = (session: Electron.Session) => (session as unknown as FakeSession).partition;

const inTemp = <A, E>(
  run: (directory: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    return yield* run(directory);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("PanelSessions", () => {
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

  // main.ts's wiring, which a unit test does not reach: the flag is off by default, and the app's
  // sign-out clears the panel's sessions.
  it.effect("is off by default in main.ts, and the app's sign-out clears it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const source = yield* (yield* FileSystem.FileSystem).readFileString(
        path.join(import.meta.dirname, "main.ts"),
      );
      assert.match(
        source,
        /Config\.Boolean\(PanelSessions\.RIGHT_PANEL_FLAG_ENV\)\.pipe\(\s*Config\.withDefault\(false\)/u,
      );
      const signOut = source.slice(
        source.indexOf("const signOutApp = Effect.suspend("),
        source.indexOf("}).pipe(", source.indexOf("const signOutApp = Effect.suspend(")),
      );
      assert.include(signOut, "panel.clearAll");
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
