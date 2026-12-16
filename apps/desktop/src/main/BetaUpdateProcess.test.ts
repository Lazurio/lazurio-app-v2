// Electron event ordering and listener counts are part of the test.
import * as NodeEvents from "node:events";

import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

const source = {
  provider: "generic",
  channel: "nightly",
  url: "https://updates.example.test/mac/",
} as const;
const running = "1.0.0-nightly.20261215.1";
type Hook = (
  request: { id: number; method: string; url: string; statusCode: number },
  done: (response: { cancel: boolean }) => void,
) => void;

class Mac extends NodeEvents.EventEmitter {
  checks = 0;
  stops = 0;
  restores = 0;
  handoffs = 0;
  quits = 0;
  channel?: string;
  allowDowngrade = true;
  allowPrerelease = false;
  fullChangelog = false;
  autoDownload = true;
  autoInstallOnAppQuit = true;
  disableDifferentialDownload = false;
  before: Hook | null = null;
  headers: Hook | null = null;
  readonly netSession = {
    webRequest: {
      onBeforeRequest: (fn: Hook | null) => {
        this.before = fn;
      },
      onHeadersReceived: (fn: Hook | null) => {
        this.headers = fn;
      },
    },
  };

  get version() {
    return running.slice(0, -1) + (this.checks + 1);
  }
  get name() {
    return `Lazurio-App-Beta-${this.version}-arm64-mac.zip`;
  }
  request(id: number, path: string) {
    const details = { id, method: "GET", url: source.url + path, statusCode: 200 };
    const accept = ({ cancel }: { cancel: boolean }) => assert.isFalse(cancel);
    this.before?.(details, accept);
    this.headers?.(details, accept);
  }
  checkForUpdates() {
    this.checks++;
    this.request(1, "nightly-mac.yml");
    const files = ["arm64", "x64"].map((arch) => ({
      url: this.name.replace("arm64", arch),
      size: 12,
      sha512: btoa(arch.charAt(0).repeat(64)),
    }));
    return Promise.resolve({
      isUpdateAvailable: true,
      updateInfo: { version: this.version, files, releaseDate: "2026-12-15T12:00:00.000Z" },
    });
  }
  downloadUpdate() {
    this.request(2, this.name);
    this.emit("update-downloaded", { version: this.version });
    return Promise.resolve(["/fixture/" + this.name]);
  }
  quitAndInstall() {
    this.quits++;
  }
}

const fixture = Effect.gen(function* () {
  const mac = new Mac();
  vi.resetModules();
  vi.doMock("electron-updater", () => ({
    autoUpdater: mac,
    MacUpdater: Mac,
    BaseUpdater: Error,
  }));
  const { MACOS_BETA_IDENTITY } = yield* Effect.promise(() => import("./AppIdentity.ts"));
  const { make } = yield* Effect.promise(() => import("./BetaUpdateProcess.ts"));
  const scope = yield* Scope.fork(yield* Effect.scope);
  const started = Promise.withResolvers<void>();
  const native = Object.assign(new NodeEvents.EventEmitter(), {
    checkForUpdates: () => {
      mac.handoffs++;
      started.resolve();
    },
  });
  const wait = yield* Scope.fork(yield* Effect.scope);
  const limit = yield* Effect.abortSignal.pipe(Scope.provide(wait));
  const options = {
    appVersion: running,
    packaged: true,
    unsupported: Option.none(),
    channelLocked: true,
    settingsPath: "unused",
    stopHelpers: Effect.sync(() => {
      mac.stops++;
    }),
    restartHelpers: Effect.sync(() => {
      mac.restores++;
    }),
  };
  let changed: (() => void) | undefined;
  const input = {
    identity: MACOS_BETA_IDENTITY,
    host: { source, running, arch: "arm64" as const },
    config: { ...source, updaterCacheDirName: MACOS_BETA_IDENTITY.updaterCacheDirName },
    native,
    replyLimit: () => limit,
    connection: {
      onChange: (listener: () => void) => {
        changed = listener;
      },
      offChange: (listener: () => void) => {
        if (changed === listener) changed = undefined;
      },
    },
  };
  const openHistory = (fs: FileSystem.FileSystem, quietNotApplied?: string) =>
    make(
      {
        ...options,
        notInstalledPath: "memory",
        ...(quietNotApplied === undefined ? {} : { quietNotApplied }),
      },
      input,
    ).pipe(Scope.provide(scope), Effect.provideService(FileSystem.FileSystem, fs));
  const openWith = (read?: Effect.Effect<string>, remove = Effect.void) =>
    read
      ? openHistory(FileSystem.makeNoop({ readFileString: () => read, remove: () => remove }))
      : make(options, input).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
        );
  return {
    mac,
    native,
    scope,
    open: openWith(),
    openWith,
    openHistory,
    expire: Scope.close(wait, Exit.void),
    started,
    input,
    watching: () => changed !== undefined,
    change: () => changed?.(),
  };
});

describe("Mac Beta process", () => {
  const currentOwner = Effect.map(Effect.serviceOption(Scope.Scope), Option.getOrThrow);
  // Park the first owner finalizer. The scope is already Closed, but cleanup
  // has not yet interrupted the history operation or aborted the reply wait.
  const pauseClose = Effect.fn(function* (scope: Scope.Closeable, owner: Scope.Scope) {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    yield* Scope.addFinalizer(
      owner,
      Effect.promise(() => {
        entered.resolve();
        return resume.promise;
      }),
    );
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
    yield* Effect.promise(() => entered.promise);
    assert.strictEqual(owner.state._tag, "Closed");
    return Effect.sync(() => resume.resolve()).pipe(Effect.andThen(Fiber.join(closing)));
  });

  it.effect.each(["read", "remove"] as const)(
    "rejects configuration after owner closure during history %s",
    (step) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const entered = Promise.withResolvers<Scope.Scope>();
        const resume = Promise.withResolvers<void>();
        const pending = Effect.promise(() => resume.promise);
        const read = Effect.gen(function* () {
          entered.resolve(yield* currentOwner);
          if (step === "remove")
            return JSON.stringify({ version: running, reason: "failed", noticed: false });
          yield* pending;
          return "{}";
        });
        const opening = yield* Effect.forkChild(f.openWith(read, pending));
        const finish = yield* pauseClose(f.scope, yield* Effect.promise(() => entered.promise));
        resume.resolve();
        const result = yield* Fiber.await(opening);
        yield* finish;
        assert.isTrue(Exit.isFailure(result));
        assert.isTrue(f.mac.autoDownload);
        assert.isTrue(f.mac.autoInstallOnAppQuit);
        assert.isUndefined(f.mac.channel);
        assert.isFalse(f.watching());
      }),
  );

  const newer = running.slice(0, -1) + "2";
  const record = (version: string, noticed = false) =>
    JSON.stringify({ version, reason: "failed", noticed });

  it.effect.each(["remove", "write"] as const)(
    "does not request a history %s when a read returns after Closed",
    (step) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const entered = Promise.withResolvers<Scope.Scope>();
        const resume = Promise.withResolvers<string>();
        const requests: string[] = [];
        const fs = FileSystem.makeNoop({
          readFileString: () =>
            Effect.gen(function* () {
              entered.resolve(yield* currentOwner);
              return yield* Effect.promise(() => resume.promise);
            }),
          remove: () => {
            requests.push("remove");
            return Effect.void;
          },
          writeFileString: () => {
            requests.push("write");
            return Effect.void;
          },
        });
        const opening = yield* Effect.forkChild(
          f.openHistory(fs, step === "write" ? newer : undefined),
        );
        const finish = yield* pauseClose(f.scope, yield* Effect.promise(() => entered.promise));
        resume.resolve(step === "remove" ? record(running) : "{}");
        const result = yield* Fiber.await(opening);
        yield* finish;
        assert.isTrue(Exit.isFailure(result));
        assert.deepStrictEqual(requests, []);
      }),
  );

  it.effect("stops a late failure report without undoing an issued history write", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const entered = Promise.withResolvers<Scope.Scope>();
      const resume = Promise.withResolvers<void>();
      const writes: string[] = [];
      const fs = FileSystem.makeNoop({
        readFileString: () => Effect.succeed("{}"),
        writeFileString: (_, data) =>
          Effect.gen(function* () {
            writes.push(data);
            entered.resolve(yield* currentOwner);
            yield* Effect.promise(() => resume.promise);
          }),
      });
      const opening = yield* Effect.forkChild(f.openHistory(fs, newer));
      const finish = yield* pauseClose(f.scope, yield* Effect.promise(() => entered.promise));
      resume.resolve();
      const result = yield* Fiber.await(opening);
      yield* finish;
      assert.deepStrictEqual(writes, [record(newer)]);
      assert.isTrue(Exit.hasInterrupts(result));
    }),
  );

  it.effect.each(["open", "closing", "closed"] as const)(
    "delivers a history write error only while the owner is open (%s)",
    (phase) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const seen = Promise.withResolvers<Scope.Scope>();
        const writing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const lines: string[] = [];
        const logger = Logger.map(Logger.formatJson, (line) => {
          lines.push(line);
        });
        const service = yield* f.openHistory(
          FileSystem.makeNoop({
            readFileString: () =>
              Effect.map(currentOwner, (owner) => {
                seen.resolve(owner);
                return "{}";
              }),
            writeFileString: () =>
              Effect.gen(function* () {
                writing.resolve();
                yield* Effect.promise(() => resume.promise);
                return yield* PlatformError.systemError({
                  _tag: "BadResource",
                  module: "FileSystem",
                  method: "writeFile",
                });
              }),
          }),
        );
        yield* service.check;
        const install = yield* Effect.forkChild(
          service.install.pipe(
            Effect.provide(Logger.layer([logger])),
            Effect.provideService(References.MinimumLogLevel, "All"),
          ),
        );
        yield* Effect.promise(() => f.started.promise);
        const quit = yield* Effect.forkChild(service.installOnQuit, { startImmediately: true });
        f.native.emit("update-not-available");
        yield* Effect.promise(() => writing.promise);
        assert.strictEqual(service.current().state.phase, "restarting");
        const owner = yield* Effect.promise(() => seen.promise);
        const finish = phase === "open" ? Effect.void : yield* pauseClose(f.scope, owner);
        if (phase === "closed") yield* finish;
        resume.resolve();
        const results = [yield* Fiber.await(install), yield* Fiber.await(quit)];
        if (phase === "closing") yield* finish;
        const active = phase === "open";
        for (const result of results) {
          if (active) assert.deepStrictEqual(result, Exit.succeed(false));
          else assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
        }
        assert.strictEqual(service.current().state.phase, active ? "failed" : "restarting");
        assert.strictEqual(f.mac.restores, active ? 1 : 0);
        for (const message of ["could not be noted", "update not installed"]) {
          assert.strictEqual(lines.filter((line) => line.includes(message)).length, active ? 1 : 0);
        }
      }),
  );

  it.effect.each(["open", "closing", "closed"] as const)(
    "checks a captured failure notice at execution while the owner is %s",
    (phase) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const seen = Promise.withResolvers<Scope.Scope>();
        const writes: string[] = [];
        const service = yield* f.openHistory(
          FileSystem.makeNoop({
            readFileString: () =>
              Effect.map(currentOwner, (owner) => {
                seen.resolve(owner);
                return record(newer);
              }),
            writeFileString: (_, data) => {
              writes.push(data);
              return Effect.void;
            },
          }),
        );
        const mark = service.markNoticed;
        const notice = service.unnoticed;
        assert.isTrue(Option.isSome(notice()));
        const owner = yield* Effect.promise(() => seen.promise);
        const finish = phase === "open" ? Effect.void : yield* pauseClose(f.scope, owner);
        if (phase === "closed") yield* finish;
        const pending = notice();
        yield* mark;
        yield* service.markNoticed;
        if (phase === "closing") yield* finish;
        assert.strictEqual(Option.isSome(pending), phase === "open");
        assert.isTrue(Option.isNone(notice()));
        assert.deepStrictEqual(writes, phase === "open" ? [record(newer, true)] : []);
        if (phase !== "open") {
          yield* service.check;
          assert.isTrue(Option.isNone(yield* Stream.runHead(service.changes)));
          assert.isFalse(yield* service.install);
          assert.isFalse(yield* service.installOnQuit);
          assert.strictEqual(f.mac.checks, 0);
          assert.strictEqual(f.mac.stops, 0);
        }
      }),
  );

  it.effect.each(["captured", "sent"] as const)(
    "does not act on a %s request after the owner closes",
    (step) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const seen = Promise.withResolvers<Scope.Scope>();
        const service = yield* f.openWith(
          Effect.map(currentOwner, (owner) => {
            seen.resolve(owner);
            return "{}";
          }),
        );
        yield* service.check;
        const captured = service.install;
        const sent = step === "sent" ? yield* Effect.forkChild(captured) : undefined;
        if (sent) yield* Effect.promise(() => f.started.promise);
        const finish = yield* pauseClose(f.scope, yield* Effect.promise(() => seen.promise));
        const request = sent ?? (yield* Effect.forkChild(captured, { startImmediately: true }));
        f.native.emit("update-downloaded");
        yield* finish;
        assert.isFalse(yield* Fiber.join(request));
        assert.strictEqual(f.mac.stops, sent ? 1 : 0);
        assert.strictEqual(f.mac.handoffs, sent ? 1 : 0);
        assert.strictEqual(f.mac.quits, 0);
        assert.strictEqual(f.mac.restores, 0);
        assert.strictEqual(f.native.listenerCount("update-downloaded"), 0);
      }),
  );

  it.effect.each(["pending", "resolved"] as const)(
    "ends startup with the owner while the history read is %s",
    (timing) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const reading = Promise.withResolvers<AbortSignal>();
        const history = Promise.withResolvers<string>();
        const read = Effect.promise((signal) => {
          reading.resolve(signal);
          return history.promise;
        });
        const opening = yield* Effect.forkChild(f.openWith(read));
        const signal = yield* Effect.promise(() => reading.promise);
        assert.isTrue(f.watching());
        // Also cover a resolved promise whose continuation has not run yet.
        if (timing === "resolved") history.resolve("{}");
        yield* Scope.close(f.scope, Exit.void);
        assert.isFalse(f.watching());
        assert.isNull(f.mac.before);
        assert.isNull(f.mac.headers);
        assert.isFalse(f.mac.disableDifferentialDownload);
        assert.isTrue(signal.aborted);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(opening)));
        if (timing === "pending") history.resolve("{}");
        yield* Effect.promise(() => history.promise);
        yield* TestClock.adjust("15 seconds");
        assert.isTrue(f.mac.autoDownload);
        assert.isTrue(f.mac.autoInstallOnAppQuit);
        assert.isUndefined(f.mac.channel);
        assert.strictEqual(f.mac.listenerCount("error"), 0);
        assert.strictEqual(f.mac.checks, 0);
        yield* Effect.flip(f.open);
      }),
  );

  it.effect("keeps the initialized service alive after the creating fiber exits", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const creator = yield* Effect.forkChild(f.openWith(Effect.succeed("{}")));
      const updates = yield* Fiber.join(creator);
      assert.isTrue(f.watching());
      assert.strictEqual(f.mac.channel, "nightly");
      yield* TestClock.adjust("15 seconds");
      assert.strictEqual(f.mac.checks, 1);
      assert.strictEqual(updates.current().state.phase, "ready");
      yield* Scope.close(f.scope, Exit.void);
      assert.isFalse(f.watching());
      assert.isFalse(yield* updates.install);
    }),
  );

  it.effect("spends the process attempt before another check can stop helpers again", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const updates = yield* f.open;
      yield* updates.check;
      assert.strictEqual(updates.current().state.phase, "ready");
      assert.isFalse(yield* updates.installQuietly(Effect.succeed(true)));
      const attempt = yield* Effect.forkChild(updates.install);
      yield* Effect.promise(() => f.started.promise);
      yield* f.expire;
      assert.isFalse(yield* Fiber.join(attempt));
      f.native.emit("update-downloaded");
      f.change();
      yield* updates.check;
      yield* TestClock.adjust("15 seconds");
      assert.isFalse(yield* updates.install);
      assert.isFalse(yield* updates.installOnQuit);
      assert.strictEqual(f.mac.stops, 1);
      assert.strictEqual(f.mac.checks, 1);
      assert.strictEqual(f.mac.handoffs, 1);
      assert.strictEqual(f.mac.quits, 0);
      assert.notStrictEqual(updates.current().state.phase, "ready");
      yield* Effect.flip(f.open);
    }),
  );

  it.effect("keeps the reply wait live until the process scope ends", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const updates = yield* f.open;
      yield* updates.check;
      const attempt = yield* Effect.forkChild(updates.installOnQuit);
      yield* Effect.promise(() => f.started.promise);
      assert.strictEqual(f.native.listenerCount("update-downloaded"), 2);
      yield* Scope.close(f.scope, Exit.void);
      assert.isFalse(yield* Fiber.join(attempt));
      f.native.emit("update-downloaded");
      assert.strictEqual(f.mac.quits, 0);
      assert.strictEqual(f.native.listenerCount("update-downloaded"), 0);
      assert.strictEqual(f.mac.listenerCount("error"), 0);
      assert.isFalse(f.watching());
      assert.isNull(f.mac.headers);
      assert.isNull(f.mac.before);
      assert.isFalse(f.mac.disableDifferentialDownload);
    }),
  );

  it.effect("rolls back a partially registered session even if the caller stays alive", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const register = f.mac.netSession.webRequest.onHeadersReceived;
      f.mac.netSession.webRequest.onHeadersReceived = (fn) => {
        register(fn);
        if (fn) throw new Error("headers");
      };
      yield* Effect.flip(f.open);
      assert.isFalse(f.watching());
      assert.isNull(f.mac.headers);
      assert.isNull(f.mac.before);
      assert.isFalse(f.mac.disableDifferentialDownload);
      assert.isTrue(f.mac.autoDownload);
      yield* Effect.flip(f.open);
    }),
  );

  it.effect("removes a watch that throws after registering", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const watch = f.input.connection.onChange;
      f.input.connection.onChange = (listener) => {
        watch(listener);
        throw new Error("watch");
      };
      yield* Effect.flip(f.open);
      assert.isFalse(f.watching());
      assert.isNull(f.mac.before);
      assert.isNull(f.mac.headers);
      assert.strictEqual(f.mac.listenerCount("error"), 0);
    }),
  );

  it.effect("keeps cleanup independent and refuses a captured quit after release", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const updates = yield* f.open;
      yield* updates.check;
      const quit = updates.installOnQuit;
      const remove = f.mac.netSession.webRequest.onHeadersReceived;
      let first = true;
      f.mac.netSession.webRequest.onHeadersReceived = (fn) => {
        if (first) {
          first = false;
          throw new Error("headers");
        }
        remove(fn);
      };
      const unwatch = f.input.connection.offChange;
      f.input.connection.offChange = (listener) => {
        unwatch(listener);
        throw new Error("unwatch");
      };
      yield* Scope.close(f.scope, Exit.void);
      assert.isFalse(yield* quit);
      assert.isFalse(f.watching());
      assert.isNull(f.mac.before);
      assert.isNull(f.mac.headers);
      assert.strictEqual(f.mac.listenerCount("error"), 0);
      assert.strictEqual(f.mac.stops, 0);
      assert.strictEqual(f.mac.handoffs, 0);
      assert.isFalse(f.mac.disableDifferentialDownload);
    }),
  );

  it.effect("cannot prepare a second stop when creating the reply limit fails", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.input.replyLimit = () => {
        throw new Error("limit");
      };
      const updates = yield* f.open;
      yield* updates.check;
      assert.isFalse(yield* updates.installOnQuit);
      yield* updates.check;
      assert.isFalse(yield* updates.install);
      assert.strictEqual(f.mac.stops, 1);
      assert.strictEqual(f.mac.handoffs, 0);
      assert.strictEqual(f.mac.checks, 1);
      assert.strictEqual(f.native.listenerCount("error"), 0);
    }),
  );
});
