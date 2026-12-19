import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
// The cache check electron-updater runs for every download, before it installs a cached file.
import { DownloadedUpdateHelper } from "electron-updater/out/DownloadedUpdateHelper.js";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test computes the file's SHA-512 itself.
import * as NodeCrypto from "node:crypto";

import { ElectronUpdater, ElectronUpdaterError, type UpdaterEvent } from "./ElectronUpdater.ts";
import {
  ASK_WITHIN,
  beforeReady,
  decide,
  encodeInstalling,
  encodeReady,
  INSTALL_WITHIN_MS,
  INSTALLING_FILE,
  READY_FILE,
  whenReady,
} from "./StartInstall.ts";

const ready = Option.some({ version: "0.1.14" });
const installing = Option.some({ from: "0.1.13", to: "0.1.14", at: 1_000_000, hidden: false });
const base = {
  running: "0.1.13",
  now: 1_002_000,
  installing: Option.none(),
  ready,
  notInstalled: Option.none(),
} as const;

describe("StartInstall.decide", () => {
  it("asks electron-updater for a newer downloaded version", () => {
    assert.deepStrictEqual(decide(base), { kind: "ask", version: "0.1.14" });
  });

  it("starts as usual without a newer downloaded version", () => {
    assert.strictEqual(decide({ ...base, ready: Option.none() }).kind, "start");
    // The version that runs, or an older one left from before: never back.
    assert.strictEqual(decide({ ...base, running: "0.1.14" }).kind, "start");
    assert.strictEqual(decide({ ...base, running: "0.1.15" }).kind, "start");
    // An install of it failed before: the person's Restart tries again, no start does.
    assert.strictEqual(decide({ ...base, notInstalled: Option.some("0.1.14") }).kind, "start");
  });

  it("knows an install a start began: under way, applied or not applied", () => {
    assert.deepStrictEqual(decide({ ...base, installing }), { kind: "wait" });
    assert.deepStrictEqual(decide({ ...base, installing, now: 1_000_000 + INSTALL_WITHIN_MS }), {
      kind: "wait",
    });
    assert.deepStrictEqual(decide({ ...base, installing, running: "0.1.14" }), {
      kind: "applied",
      hidden: false,
    });
    assert.deepStrictEqual(
      decide({
        ...base,
        installing: Option.some({ ...Option.getOrThrow(installing), hidden: true }),
        running: "0.1.14",
      }),
      { kind: "applied", hidden: true },
    );
    // Long after, or a clock that went back: the install did not finish.
    assert.deepStrictEqual(
      decide({ ...base, installing, now: 1_000_000 + INSTALL_WITHIN_MS + 1 }),
      { kind: "not-applied", version: "0.1.14" },
    );
    assert.deepStrictEqual(decide({ ...base, installing, now: 999_999 }), {
      kind: "not-applied",
      version: "0.1.14",
    });
  });
});

// A fake electron-updater: a check emits what the feed says, a download what electron-updater
// then has; every call is recorded in order.
const fakeUpdater = (feed: {
  readonly check: ReadonlyArray<readonly [UpdaterEvent, unknown]>;
  readonly download: ReadonlyArray<readonly [UpdaterEvent, unknown]>;
  readonly installFails?: boolean;
}) => {
  const calls: Array<string> = [];
  // Done once electron-updater is asked to download: past that the start only waits.
  const downloadAsked = Deferred.makeUnsafe<void>();
  const listeners = new Map<UpdaterEvent, (value: unknown) => void>();
  const record = (call: string) =>
    Effect.sync(() => {
      calls.push(call);
    });
  const emitAll = (events: ReadonlyArray<readonly [UpdaterEvent, unknown]>) =>
    Effect.sync(() => {
      for (const [event, value] of events) listeners.get(event)?.(value);
    });
  const service = ElectronUpdater.of({
    setChannel: (channel) => record(`channel ${channel}`),
    setAllowPrerelease: (value) => record(`allowPrerelease ${value}`),
    setAllowDowngrade: (value) => record(`allowDowngrade ${value}`),
    setFullChangelog: (value) => record(`fullChangelog ${value}`),
    setAutoDownload: (value) => record(`autoDownload ${value}`),
    setAutoInstallOnAppQuit: (value) => record(`autoInstallOnAppQuit ${value}`),
    checkForUpdates: record("check").pipe(Effect.andThen(emitAll(feed.check))),
    downloadUpdate: record("download").pipe(
      Effect.andThen(Deferred.succeed(downloadAsked, undefined)),
      Effect.andThen(emitAll(feed.download)),
    ),
    install: ({ isSilent, isForceRunAfter }) =>
      record(`install silent=${isSilent} runAfter=${isForceRunAfter}`).pipe(
        Effect.andThen(
          feed.installFails === true
            ? Effect.fail(new ElectronUpdaterError({ operation: "install", cause: "no installer" }))
            : Effect.void,
        ),
      ),
    quitForUpdate: ({ relaunch }) => record(`quitForUpdate relaunch=${relaunch}`),
    on: (event, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          listeners.set(event, listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(event);
          }),
      ),
  });
  return { calls, service, downloadAsked };
};

const available = ["update-available", { version: "0.1.14" }] as const;
const downloaded = [
  "update-downloaded",
  { version: "0.1.14", downloadedFile: "C:/setup.exe" },
] as const;

const inTemp = <A, E>(
  body: (paths: {
    readonly readyPath: string;
    readonly installingPath: string;
    readonly notInstalledPath: string;
    readonly settingsPath: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const paths = {
      readyPath: path.join(directory, READY_FILE),
      installingPath: path.join(directory, INSTALLING_FILE),
      notInstalledPath: path.join(directory, "update-not-installed.json"),
      settingsPath: path.join(directory, "updates.json"),
    };
    yield* fileSystem.writeFileString(paths.readyPath, encodeReady({ version: "0.1.14" }));
    return yield* body(paths);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const install = (
  paths: {
    readonly readyPath: string;
    readonly installingPath: string;
    readonly settingsPath: string;
  },
  updater: ReturnType<typeof fakeUpdater>,
) =>
  whenReady({ ...paths, version: "0.1.14", running: "0.1.13", hidden: true }).pipe(
    Effect.provideService(ElectronUpdater, updater.service),
  );

describe("StartInstall.whenReady", () => {
  it.effect("installs only what electron-updater holds, through its own install", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFileString(
          paths.settingsPath,
          JSON.stringify({ channel: "latest" }),
        );
        const updater = fakeUpdater({ check: [available], download: [downloaded] });
        assert.deepStrictEqual(yield* install(paths, updater), { kind: "install" });
        // Configured as the app configures it, then checked against the feed, downloaded (or taken
        // from the cache electron-updater checked) and installed by electron-updater itself.
        assert.deepStrictEqual(updater.calls, [
          "autoDownload false",
          "autoInstallOnAppQuit false",
          "channel latest",
          "allowPrerelease false",
          "allowDowngrade false",
          "fullChangelog false",
          "check",
          "download",
          "install silent=true runAfter=true",
        ]);
        // One attempt: the hint is gone, and the install is noted for the new version's start.
        assert.isFalse(yield* fileSystem.exists(paths.readyPath));
        const noted = JSON.parse(yield* fileSystem.readFileString(paths.installingPath));
        assert.deepStrictEqual(
          { ...noted, at: 0 },
          JSON.parse(encodeInstalling({ from: "0.1.13", to: "0.1.14", at: 0, hidden: true })),
        );
      }),
    ),
  );

  it.effect("opens as usual while electron-updater downloads again, and runs nothing", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        // A cached file that is not the feed's: electron-updater deletes it and downloads again
        // (the cache test below), so no update-downloaded comes within the start's wait.
        const updater = fakeUpdater({ check: [available], download: [] });
        const fiber = yield* install(paths, updater).pipe(Effect.forkChild);
        yield* Deferred.await(updater.downloadAsked);
        yield* TestClock.adjust(ASK_WITHIN);
        assert.deepStrictEqual(yield* Fiber.join(fiber), { kind: "start", reason: "no-answer" });
        assert.notInclude(updater.calls.join("\n"), "install");
        // No attempt was made: the next start asks again.
        assert.isTrue(yield* fileSystem.exists(paths.readyPath));
        assert.isFalse(yield* fileSystem.exists(paths.installingPath));
      }),
    ),
  );

  it.effect("leaves another version, or none, to the app and drops the hint", () =>
    Effect.gen(function* () {
      for (const check of [
        [["update-available", { version: "0.1.15" }]],
        [["update-not-available", { version: "0.1.13" }]],
      ] as const) {
        yield* inTemp((paths) =>
          Effect.gen(function* () {
            const updater = fakeUpdater({ check, download: [downloaded] });
            assert.deepStrictEqual(yield* install(paths, updater), {
              kind: "start",
              reason: "other",
            });
            assert.notInclude(updater.calls.join("\n"), "download");
            assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(paths.readyPath));
          }),
        );
      }
    }),
  );

  it.effect("never installs a version of the channel the person left", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        // A stable version noted, then a switch to nightly; the same holds the other way round.
        yield* fileSystem.writeFileString(
          paths.settingsPath,
          JSON.stringify({ channel: "nightly" }),
        );
        const updater = fakeUpdater({ check: [available], download: [downloaded] });
        assert.deepStrictEqual(yield* install(paths, updater), { kind: "start", reason: "other" });
        assert.deepStrictEqual(updater.calls, []);
        assert.isFalse(yield* fileSystem.exists(paths.readyPath));
      }),
    ),
  );

  it.effect("starts no installer whose install it could not note", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A folder that is not there stands for a disk that takes no write.
        const installingPath = path.join(
          path.dirname(paths.installingPath),
          "gone",
          INSTALLING_FILE,
        );
        const updater = fakeUpdater({ check: [available], download: [downloaded] });
        assert.deepStrictEqual(yield* install({ ...paths, installingPath }, updater), {
          kind: "start",
          reason: "no-marker",
        });
        assert.notInclude(updater.calls.join("\n"), "install");
        // The attempt counts: no later start asks for this version again.
        assert.isFalse(yield* fileSystem.exists(paths.readyPath));
      }),
    ),
  );

  it.effect("opens as usual offline, and when the installer does not start", () =>
    Effect.gen(function* () {
      yield* inTemp((paths) =>
        Effect.gen(function* () {
          const updater = fakeUpdater({ check: [["error", new Error("offline")]], download: [] });
          assert.deepStrictEqual(yield* install(paths, updater), {
            kind: "start",
            reason: "no-answer",
          });
        }),
      );
      yield* inTemp((paths) =>
        Effect.gen(function* () {
          const updater = fakeUpdater({
            check: [available],
            download: [downloaded],
            installFails: true,
          });
          assert.deepStrictEqual(yield* install(paths, updater), {
            kind: "start",
            reason: "not-started",
          });
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(paths.installingPath));
        }),
      );
    }),
  );
});

describe("StartInstall.beforeReady", () => {
  it.effect("ends a second start during an install, and tidies after one", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const options = { ...paths, running: "0.1.13" };
        assert.deepStrictEqual(yield* beforeReady(options), { kind: "ask", version: "0.1.14" });
        // An update that could not install before is never tried at a start again.
        yield* fileSystem.writeFileString(
          paths.notInstalledPath,
          JSON.stringify({ version: "0.1.14", reason: "failed" }),
        );
        assert.strictEqual((yield* beforeReady(options)).kind, "start");
        assert.isFalse(yield* fileSystem.exists(paths.readyPath));
        // An install a start began just now: a second start ends.
        yield* fileSystem.writeFileString(
          paths.installingPath,
          encodeInstalling({ from: "0.1.13", to: "0.1.14", at: 0, hidden: true }),
        );
        assert.deepStrictEqual(yield* beforeReady(options), { kind: "wait" });
        // The new version after it: applied, opened hidden as that start was, the note gone.
        assert.deepStrictEqual(yield* beforeReady({ ...options, running: "0.1.14" }), {
          kind: "applied",
          hidden: true,
        });
        assert.isFalse(yield* fileSystem.exists(paths.installingPath));
      }),
    ),
  );
});

describe("electron-updater's cache, as a start meets it", () => {
  it.effect("drops a forged file of the same name, and takes the feed's own", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped();
      const helper = new DownloadedUpdateHelper(cacheDir);
      const fileName = "Lazurio-Setup-0.1.14.exe";
      const file = path.join(helper.cacheDirForPendingUpdate, fileName);
      const sha512 = (text: string) =>
        NodeCrypto.createHash("sha512").update(text).digest("base64");
      // The feed's latest.yml names this SHA-512; electron-updater's own note in the cache too.
      const feedSha512 = sha512("the released installer");
      const fileInfo = {
        url: new URL(`https://example.invalid/${fileName}`),
        info: { url: fileName, sha512: feedSha512 },
      };
      const updateInfo = {
        version: "0.1.14",
        files: [fileInfo.info],
        path: fileName,
        sha512: feedSha512,
        releaseDate: "",
      };
      const logger = { info: () => {}, warn: () => {}, error: () => {} };
      const cache = (content: string) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(helper.cacheDirForPendingUpdate, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(helper.cacheDirForPendingUpdate, "update-info.json"),
            JSON.stringify({ fileName, sha512: feedSha512, isAdminRightsRequired: false }),
          );
          yield* fileSystem.writeFileString(file, content);
        });
      const validate = Effect.promise(() =>
        new DownloadedUpdateHelper(cacheDir).validateDownloadedPath(
          file,
          updateInfo,
          fileInfo,
          logger,
        ),
      );

      yield* cache("a forged installer");
      assert.isNull(yield* validate);
      // Deleted, so nothing can run it; electron-updater downloads the feed's file again.
      assert.isFalse(yield* fileSystem.exists(file));

      yield* cache("the released installer");
      assert.strictEqual(yield* validate, file);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
