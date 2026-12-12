import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { STATE_KEY_SIZE, stateKey, type Keystore, type NodeKeyError } from "./NodeKeys.ts";

// A keystore that seals by a marked prefix, so a test sees what reaches the disk.
const PREFIX = new TextEncoder().encode("sealed:");
const fakeKeystore = (overrides: Partial<Keystore> = {}): Keystore => ({
  available: () => true,
  backend: () => undefined,
  seal: (text) => new Uint8Array([...PREFIX, ...new TextEncoder().encode(text)]),
  open: (sealed) => {
    if (!PREFIX.every((byte, index) => sealed[index] === byte)) throw new Error("not sealed here");
    return new TextDecoder().decode(sealed.slice(PREFIX.length));
  },
  ...overrides,
});

const inTempDirectory = <A, E>(
  run: (directory: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    return yield* run(directory);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("stateKey", () => {
  it.effect("makes a key once, keeps it only sealed, and gives the same key back", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const path = (yield* Path.Path).join(directory, "example.key");
        const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
        const first = yield* stateKey(options);
        assert.strictEqual(first.length, STATE_KEY_SIZE);
        const onDisk = yield* (yield* FileSystem.FileSystem).readFile(path);
        assert.isTrue(PREFIX.every((byte, index) => onDisk[index] === byte));
        const again = yield* stateKey(options);
        assert.deepStrictEqual([...again], [...first]);
      }),
    ),
  );

  it.effect("makes a different key for each tailnet", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const one = yield* stateKey({
          keystore: fakeKeystore(),
          path: path.join(directory, "one.key"),
          allowWithoutKeystore: false,
        });
        const two = yield* stateKey({
          keystore: fakeKeystore(),
          path: path.join(directory, "two.key"),
          allowWithoutKeystore: false,
        });
        assert.notDeepEqual([...one], [...two]);
      }),
    ),
  );

  it.effect("starts no node without the system's keystore", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const path = (yield* Path.Path).join(directory, "example.key");
        const exit = yield* Effect.exit(
          stateKey({
            keystore: fakeKeystore({ available: () => false }),
            path,
            allowWithoutKeystore: true,
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(path));
      }),
    ),
  );

  it.effect("takes Linux's basic_text for no keystore, except in a development build", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const basicText = fakeKeystore({ backend: () => "basic_text" });
        const released = yield* Effect.exit(
          stateKey({
            keystore: basicText,
            path: path.join(directory, "released.key"),
            allowWithoutKeystore: false,
          }),
        );
        assert.isTrue(Exit.isFailure(released));
        const development = yield* stateKey({
          keystore: basicText,
          path: path.join(directory, "dev.key"),
          allowWithoutKeystore: true,
        });
        assert.strictEqual(development.length, STATE_KEY_SIZE);
        const gnome = yield* stateKey({
          keystore: fakeKeystore({ backend: () => "gnome_libsecret" }),
          path: path.join(directory, "gnome.key"),
          allowWithoutKeystore: false,
        });
        assert.strictEqual(gnome.length, STATE_KEY_SIZE);
      }),
    ),
  );

  it.effect("refuses a sealed key the keystore cannot open or of the wrong size", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const foreign = path.join(directory, "foreign.key");
        yield* fileSystem.writeFile(
          foreign,
          new TextEncoder().encode("not sealed by this keystore"),
        );
        const unopened = yield* Effect.exit(
          stateKey({ keystore: fakeKeystore(), path: foreign, allowWithoutKeystore: false }),
        );
        assert.isTrue(Exit.isFailure(unopened));

        const short = path.join(directory, "short.key");
        yield* fileSystem.writeFile(short, fakeKeystore().seal(btoa("sixteen bytes!!!")));
        const shortExit = yield* Effect.exit(
          stateKey({ keystore: fakeKeystore(), path: short, allowWithoutKeystore: false }),
        );
        assert.isTrue(Exit.isFailure(shortExit));
      }),
    ),
  );

  it.effect("names why a key failed: no keystore, or a key that does not open", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const none = yield* Effect.flip(
          stateKey({
            keystore: fakeKeystore({ available: () => false }),
            path: path.join(directory, "none.key"),
            allowWithoutKeystore: true,
          }),
        );
        assert.strictEqual(none.reason, "no-keystore");
        const basicText = yield* Effect.flip(
          stateKey({
            keystore: fakeKeystore({ backend: () => "basic_text" }),
            path: path.join(directory, "basic.key"),
            allowWithoutKeystore: false,
          }),
        );
        assert.strictEqual(basicText.reason, "no-keystore");
        const foreign = path.join(directory, "foreign.key");
        yield* fileSystem.writeFile(
          foreign,
          new TextEncoder().encode("not sealed by this keystore"),
        );
        const unopened = yield* Effect.flip(
          stateKey({ keystore: fakeKeystore(), path: foreign, allowWithoutKeystore: false }),
        );
        assert.strictEqual(unopened.reason, "key-unreadable");
        // A key file that cannot be read is no key that does not open: a person can repair it.
        const directoryKey = path.join(directory, "directory.key");
        yield* fileSystem.makeDirectory(directoryKey);
        const inaccessible = yield* Effect.flip(
          stateKey({ keystore: fakeKeystore(), path: directoryKey, allowWithoutKeystore: false }),
        );
        assert.strictEqual(inaccessible.reason, "key-inaccessible");
        const unsealed = yield* Effect.flip(
          stateKey({
            keystore: fakeKeystore({
              seal: () => {
                throw new Error("the keystore refuses");
              },
            }),
            path: path.join(directory, "unsealed.key"),
            allowWithoutKeystore: false,
          }),
        );
        assert.strictEqual(unsealed.reason, "key-not-saved");
      }),
    ),
  );

  // The file system with one of its operations changed, as a start cut off on the way sees it.
  const changedFileSystem = (
    change: (fileSystem: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>,
  ) =>
    Effect.provideServiceEffect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fileSystem) => ({ ...fileSystem, ...change(fileSystem) })),
    );

  // A write cut off after its first bytes, as a crash in the middle of writing leaves it.
  const cutWhileWriting = changedFileSystem((fileSystem) => ({
    writeFile: (path, data, options) =>
      fileSystem
        .writeFile(path, data.slice(0, 4), options)
        .pipe(Effect.andThen(Effect.die("cut off"))),
    open: (path, options) =>
      Effect.map(fileSystem.open(path, options), (file) => ({
        ...file,
        writeAll: (buffer: Uint8Array) =>
          file.writeAll(buffer.slice(0, 4)).pipe(Effect.andThen(Effect.die("cut off"))),
      })),
  }));
  const cutBeforeLink = changedFileSystem(() => ({ link: () => Effect.die("cut off") }));

  it.effect.each([
    { when: "while writing its bytes", cut: cutWhileWriting },
    { when: "before linking it into place", cut: cutBeforeLink },
  ])(
    "leaves no part of a key when its write is cut off $when, and a next start makes one",
    ({ cut }) =>
      inTempDirectory((directory) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = (yield* Path.Path).join(directory, "example.key");
          const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
          const cutOff = yield* Effect.exit(stateKey(options).pipe(cut));
          assert.isTrue(Exit.isFailure(cutOff));
          assert.isFalse(yield* fileSystem.exists(path));
          const key = yield* stateKey(options);
          assert.strictEqual(key.length, STATE_KEY_SIZE);
          assert.deepStrictEqual([...(yield* stateKey(options))], [...key]);
          assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["example.key"]);
        }),
      ),
  );

  it.effect("removes what a start cut off before linking left beside the key", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        // The key of tailnet "a", beside tailnet "a.key", whose own key is "a.key.key".
        const path = (yield* Path.Path).join(directory, "a.key");
        yield* fileSystem.writeFile(`${path}.0123456789abcdef.writing`, PREFIX);
        yield* fileSystem.writeFile(`${path}.key.0123456789abcdef.writing`, PREFIX);
        yield* fileSystem.writeFile(
          (yield* Path.Path).join(directory, "other.key.writing"),
          PREFIX,
        );
        const key = yield* stateKey({
          keystore: fakeKeystore(),
          path,
          allowWithoutKeystore: false,
        });
        assert.strictEqual(key.length, STATE_KEY_SIZE);
        // Only this key's leftovers go; other tailnets' stay for their own start.
        assert.deepStrictEqual([...(yield* fileSystem.readDirectory(directory))].sort(), [
          "a.key",
          "a.key.key.0123456789abcdef.writing",
          "other.key.writing",
        ]);
      }),
    ),
  );

  it.effect("replaces an empty key file, which holds no key, and says so in the log", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logger = Logger.map(Logger.formatJson, (line) => {
        logs.push(line);
      });
      yield* inTempDirectory((directory) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = (yield* Path.Path).join(directory, "example.key");
          yield* fileSystem.writeFile(path, new Uint8Array());
          const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
          const key = yield* stateKey(options);
          assert.strictEqual(key.length, STATE_KEY_SIZE);
          assert.deepStrictEqual([...(yield* stateKey(options))], [...key]);
        }),
      ).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
      assert.lengthOf(
        logs.filter((line) => line.includes("its file is empty, so a new key replaces it")),
        1,
      );
    }),
  );

  it.effect("keeps a key file the keystore does not open as it is, and makes no new key", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = (yield* Path.Path).join(directory, "example.key");
        const foreign = new TextEncoder().encode("cut off in the mid");
        yield* fileSystem.writeFile(path, foreign);
        const refused = yield* Effect.flip(
          stateKey({ keystore: fakeKeystore(), path, allowWithoutKeystore: false }),
        );
        assert.strictEqual(refused.reason, "key-unreadable");
        assert.deepStrictEqual([...(yield* fileSystem.readFile(path))], [...foreign]);
      }),
    ),
  );

  it.effect("writes the key in place where the folder takes no hard link, such as a share", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logger = Logger.map(Logger.formatJson, (line) => {
        logs.push(line);
      });
      yield* inTempDirectory((directory) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = (yield* Path.Path).join(directory, "example.key");
          const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
          const noLinks = changedFileSystem(() => ({
            link: () =>
              Effect.fail(
                new PlatformError.PlatformError(
                  new PlatformError.SystemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "link",
                  }),
                ),
              ),
          }));
          const key = yield* stateKey(options).pipe(noLinks);
          assert.deepStrictEqual([...(yield* stateKey(options))], [...key]);
          assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["example.key"]);
          // Still never over a key that is there.
          const before = yield* fileSystem.readFile(path);
          const raced = yield* Effect.flip(
            stateKey(options).pipe(
              noLinks,
              changedFileSystem(() => ({ exists: () => Effect.succeed(false) })),
            ),
          );
          assert.strictEqual(raced.reason, "key-not-saved");
          assert.deepStrictEqual([...(yield* fileSystem.readFile(path))], [...before]);
        }),
      ).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
      const noted = logs.filter((line) => line.includes("takes no hard link"));
      assert.lengthOf(noted, 2);
      for (const line of noted) assert.notInclude(line, "sealed:");
    }),
  );

  // The key's folder, whose sync fails with the system's code, or dies if anything opens it.
  const folderSync = (folder: string, outcome: { readonly code: string } | "never opened") =>
    changedFileSystem((fileSystem) => ({
      open: (path, options) =>
        path !== folder
          ? fileSystem.open(path, options)
          : outcome === "never opened"
            ? Effect.die("the folder is opened")
            : Effect.map(fileSystem.open(path, options), (file) => ({
                ...file,
                sync: Effect.fail(
                  new PlatformError.PlatformError(
                    new PlatformError.SystemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "sync",
                      cause: { code: outcome.code },
                    }),
                  ),
                ),
              })),
    }));

  it.effect(
    "fails and leaves no key when its folder does not sync, so no start uses it unsynced",
    () =>
      inTempDirectory((directory) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = (yield* Path.Path).join(directory, "example.key");
          const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
          const failed = yield* Effect.flip(
            stateKey(options).pipe(folderSync(directory, { code: "EIO" })),
          );
          assert.strictEqual(failed.reason, "key-not-saved");
          assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), []);
          assert.strictEqual((yield* stateKey(options)).length, STATE_KEY_SIZE);
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { case: "its removal failed after a failed sync", stopAfterLink: false },
    { case: "the start stopped after the link, before the sync", stopAfterLink: true },
  ])("uses a key left unsynced only once its folder syncs, when $case", ({ stopAfterLink }) =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = (yield* Path.Path).join(directory, "example.key");
        const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
        const firstStart = stopAfterLink
          ? folderSync(directory, "never opened")
          : (start: Effect.Effect<Uint8Array, NodeKeyError, FileSystem.FileSystem | Path.Path>) =>
              start.pipe(
                folderSync(directory, { code: "EIO" }),
                changedFileSystem(() => ({ remove: () => Effect.die("cannot remove") })),
              );
        assert.isTrue(Exit.isFailure(yield* Effect.exit(firstStart(stateKey(options)))));
        assert.isTrue(yield* fileSystem.exists(path));
        const unsynced = yield* Effect.flip(
          stateKey(options).pipe(folderSync(directory, { code: "EIO" })),
        );
        assert.strictEqual(unsynced.reason, "key-inaccessible");
        const left = yield* stateKey(options);
        assert.strictEqual(left.length, STATE_KEY_SIZE);
        assert.deepStrictEqual([...(yield* stateKey(options))], [...left]);
      }),
    ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each(["EINVAL", "ENOTSUP", "EOPNOTSUPP"])(
    "makes and uses the key where the folder cannot be synced at all (%s), at every start",
    (code) =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const logger = Logger.map(Logger.formatJson, (line) => {
          logs.push(line);
        });
        yield* inTempDirectory((directory) =>
          Effect.gen(function* () {
            const path = (yield* Path.Path).join(directory, "example.key");
            const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
            // A network home or NFS: no folder sync at the write, nor at any later start.
            const noFolderSync = folderSync(directory, { code });
            const key = yield* stateKey(options).pipe(noFolderSync);
            assert.deepStrictEqual([...(yield* stateKey(options).pipe(noFolderSync))], [...key]);
          }),
        ).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All"),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        assert.lengthOf(
          logs.filter((line) => line.includes("cannot be synced on this file system")),
          2,
        );
      }),
  );

  it.effect("opens no folder to sync on Windows, whose NTFS keeps the entry", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const path = (yield* Path.Path).join(directory, "example.key");
        const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
        const key = yield* stateKey(options).pipe(folderSync(directory, "never opened"));
        assert.strictEqual(key.length, STATE_KEY_SIZE);
      }),
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("never writes a new key over a key file that is there", () =>
    inTempDirectory((directory) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = (yield* Path.Path).join(directory, "example.key");
        const options = { keystore: fakeKeystore(), path, allowWithoutKeystore: false };
        const kept = yield* stateKey(options);
        const before = yield* fileSystem.readFile(path);
        // As if the file came only after the check, from another start.
        const raced = yield* Effect.flip(
          stateKey(options).pipe(
            changedFileSystem(() => ({ exists: () => Effect.succeed(false) })),
          ),
        );
        assert.strictEqual(raced.reason, "key-not-saved");
        assert.deepStrictEqual([...(yield* fileSystem.readFile(path))], [...before]);
        assert.deepStrictEqual([...(yield* stateKey(options))], [...kept]);
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["example.key"]);
      }),
    ),
  );
});
