import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { parseUpdateInfo } from "electron-updater/out/providers/Provider.js";
import { MACOS_BETA_IDENTITY } from "./AppIdentity.ts";
import { makeBetaUpdateSession } from "./BetaUpdateSession.ts";

const source = {
  provider: "generic",
  channel: "nightly",
  url: "https://updates.example.test/mac/",
} as const;
const host = { source, arch: "arm64", running: "1.0.0-nightly.20261215.1" } as const;
const config = { ...source, updaterCacheDirName: MACOS_BETA_IDENTITY.updaterCacheDirName };
const version = "1.0.0-nightly.20261215.3";
const ready = "1.0.0-nightly.20261215.2";
const armName = `Lazurio-App-Beta-${version}-arm64-mac.zip`,
  intelName = `Lazurio-App-Beta-${version}-x64-mac.zip`;
const manifest = { method: "GET", id: 1, url: source.url + "nightly-mac.yml?noCache=123" };
const zip = { method: "GET", id: 2, url: source.url + armName };

const response = (build: string) => {
  const files = ["x64", "arm64"].map((arch) => ({
    url: `Lazurio-App-Beta-${build}-${arch}-mac.zip`,
    size: 12,
    sha512: btoa(arch.charAt(0).repeat(64)),
  }));
  const updateInfo = parseUpdateInfo(
    JSON.stringify({ version: build, files, releaseDate: "2026-12-15T12:00:00.000Z" }),
    "nightly-mac.yml",
    new URL(manifest.url),
  );
  return { isUpdateAvailable: true, downloadPromise: null, updateInfo, versionInfo: updateInfo };
};

const fixture = (
  options: {
    prior?: boolean;
    redirect?: number;
    cache?: boolean;
    otherZip?: boolean;
    wrongConfig?: boolean;
  } = {},
) => {
  const calls: string[] = [];
  const answer = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const downloading = Promise.withResolvers<void>();
  const request = (details: typeof manifest): void => {
    if (session.beforeRequest(details).cancel) return;
    calls.push(details.id === 1 ? "manifest" : "zip");
    session.headersReceived({
      ...details,
      statusCode: options.redirect === details.id ? 302 : 200,
    });
  };
  let prior = options.prior;
  const result = response(version);
  let pending: Promise<typeof result>;
  const updater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowDowngrade: false,
    disableDifferentialDownload: true,
    channel: "nightly",
    checkForUpdates: () => {
      request(manifest);
      if (prior) return Promise.resolve(response(ready));
      pending = answer.promise.then(() => result);
      started.resolve();
      return pending;
    },
    downloadUpdate: async () => {
      calls.push("download");
      if (prior) {
        prior = false;
        return ["/fixture/" + armName.replace(version, ready)];
      }
      if (!options.cache) request(options.otherZip ? { ...zip, url: source.url + intelName } : zip);
      downloading.resolve();
      await finish.promise;
      return ["/fixture/" + armName];
    },
  };
  const session = makeBetaUpdateSession(
    updater,
    MACOS_BETA_IDENTITY,
    host,
    options.wrongConfig ? {} : config,
  );
  return {
    session,
    calls,
    updater,
    result,
    answer,
    started,
    finish,
    downloading,
    pending: () => pending,
  };
};

describe("exclusive macOS Beta update session", () => {
  it.effect("retires the original object without reviving it on a route change", () =>
    Effect.gen(function* () {
      const f = fixture({ prior: true });
      const first = Option.getOrThrow(yield* f.session.check());
      const request = f.session.usePrepared(first, Effect.die("retired"));
      const queued = f.session.check();
      f.session.connectionChanged();
      assert.isTrue(f.session.isPrepared(first));
      f.session.retire();
      f.session.connectionChanged();
      assert.isUndefined(f.session.current());
      assert.strictEqual((yield* Effect.flip(request)).reason, "refused");
      assert.strictEqual((yield* Effect.flip(queued)).reason, "refused");
      assert.deepStrictEqual(f.calls, ["manifest", "download"]);
    }),
  );

  it.effect("keeps the guards until an interrupted library download settles", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.answer.resolve();
      const check = yield* Effect.forkChild(f.session.check());
      yield* Effect.promise(() => f.downloading.promise);
      yield* Fiber.interrupt(check);
      const detached = Promise.withResolvers<void>();
      let releases = 0;
      f.session.retire(() => {
        releases++;
        detached.resolve();
      });
      assert.strictEqual(releases, 0);
      assert.isTrue(f.session.beforeRequest(zip).cancel);
      f.finish.resolve();
      yield* Effect.promise(() => detached.promise);
      assert.strictEqual(releases, 1);
      assert.isUndefined(f.session.current());
      assert.strictEqual((yield* Effect.flip(f.session.check())).reason, "refused");
    }),
  );

  it.effect(
    "downloads in the background and distinguishes a cache hit from an observed ZIP response",
    () =>
      Effect.gen(function* () {
        for (const cache of [false, true]) {
          const f = fixture({ cache });
          f.answer.resolve();
          f.finish.resolve();
          assert.deepStrictEqual(
            yield* f.session.check(ready),
            Option.some({
              version,
              name: armName,
              size: 12,
              sha512: btoa("a".repeat(64)),
              requested: !cache,
            }),
          );
          assert.deepStrictEqual(
            f.calls,
            cache ? ["manifest", "download"] : ["manifest", "download", "zip"],
          );
          assert.isTrue(f.session.beforeRequest(zip).cancel);
        }
      }),
  );
  it.effect(
    "refuses a redirect even if the updater resolves, and refuses the other architecture",
    () =>
      Effect.gen(function* () {
        for (const options of [{ redirect: 1 }, { redirect: 2 }, { otherZip: true }]) {
          const f = fixture(options);
          f.answer.resolve();
          f.finish.resolve();
          yield* Effect.flip(f.session.check(ready));
          assert.strictEqual(f.calls.includes("download"), options.redirect !== 1);
        }
      }),
  );
  it.effect("never joins a check across A to B to A, then admits a fresh check", () =>
    Effect.gen(function* () {
      const f = fixture();
      const first = yield* Effect.forkChild(Effect.flip(f.session.check(ready)));
      yield* Effect.promise(() => f.started.promise);
      f.session.connectionChanged();
      f.session.connectionChanged();
      assert.strictEqual((yield* Effect.flip(f.session.check(ready))).reason, "busy");
      f.answer.resolve();
      yield* Fiber.join(first);
      assert.deepStrictEqual(f.calls, ["manifest"]);
      f.finish.resolve();
      assert.isTrue(Option.isSome(yield* f.session.check(ready)));
      assert.deepStrictEqual(f.calls, ["manifest", "manifest", "download", "zip"]);
    }),
  );
  it.effect("keeps an interrupted check occupied until its underlying promise settles", () =>
    Effect.gen(function* () {
      const f = fixture({ prior: true });
      const old = Option.getOrThrow(yield* f.session.check());
      const first = yield* Effect.forkChild(f.session.check(ready));
      yield* Effect.promise(() => f.started.promise);
      yield* Fiber.interrupt(first);
      assert.strictEqual((yield* Effect.flip(f.session.check(ready))).reason, "busy");
      assert.strictEqual(
        (yield* Effect.flip(f.session.usePrepared(old, Effect.void))).reason,
        "busy",
      );
      f.answer.resolve();
      yield* Effect.promise(f.pending);
      assert.isTrue(f.session.isPrepared(old));
      assert.deepStrictEqual(f.calls, ["manifest", "download", "manifest"]);
      yield* f.session.usePrepared(old, Effect.void);
      f.finish.resolve();
      assert.isTrue(Option.isSome(yield* f.session.check(ready)));
    }),
  );
  it.effect(
    "does not replace a ready result with a late download, an error or the same version",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        f.answer.resolve();
        assert.isTrue(Option.isNone(yield* f.session.check(version)));
        const first = yield* Effect.forkChild(Effect.flip(f.session.check(ready)));
        yield* Effect.promise(() => f.downloading.promise);
        f.session.connectionChanged();
        f.finish.resolve();
        yield* Fiber.join(first);
        const bad = fixture();
        const failed = yield* Effect.forkChild(Effect.flip(bad.session.check(ready)));
        yield* Effect.promise(() => bad.started.promise);
        bad.answer.reject(new Error("offline"));
        yield* Fiber.join(failed);
        assert.deepStrictEqual(bad.calls, ["manifest"]);
      }),
  );
  it.effect(
    "rejects duplicate requests and mismatched responses even during an otherwise valid check",
    () =>
      Effect.gen(function* () {
        for (const duplicate of [true, false]) {
          const f = fixture();
          const waiting = yield* Effect.forkChild(Effect.flip(f.session.check()));
          yield* Effect.promise(() => f.started.promise);
          const decision = duplicate
            ? f.session.beforeRequest(manifest)
            : f.session.headersReceived({ ...manifest, id: 42, statusCode: 200 });
          assert.isTrue(decision.cancel);
          f.answer.resolve();
          yield* Fiber.join(waiting);
          assert.deepStrictEqual(f.calls, ["manifest"]);
        }
      }),
  );
  it.effect("checks configuration and manual download control before asking for metadata", () =>
    Effect.gen(function* () {
      for (const mode of ["config", "automatic", "differential", "channel"]) {
        const f = fixture({ wrongConfig: mode === "config" });
        f.updater.autoDownload = mode === "automatic";
        f.updater.disableDifferentialDownload = mode !== "differential";
        if (mode === "channel") f.updater.channel = "latest";
        f.answer.resolve();
        f.finish.resolve();
        yield* Effect.flip(f.session.check(ready));
        assert.deepStrictEqual(f.calls, []);
      }
    }),
  );
  it.effect(
    "revokes the previous preparation before a late download or cache hit can replace it",
    () =>
      Effect.gen(function* () {
        for (const cache of [false, true]) {
          const f = fixture({ prior: true, cache });
          const old = Option.getOrThrow(yield* f.session.check());
          assert.strictEqual(old.version, ready);
          const useOld = f.session.usePrepared(old, Effect.die("stale preparation"));
          f.answer.resolve();
          const check = yield* Effect.forkChild(Effect.flip(f.session.check(ready)));
          yield* Effect.promise(() => f.downloading.promise);
          assert.isFalse(f.session.isPrepared(old));
          assert.strictEqual((yield* Effect.flip(useOld)).reason, "busy");
          f.session.connectionChanged();
          f.finish.resolve();
          assert.strictEqual((yield* Fiber.join(check)).reason, "refused");
          assert.strictEqual((yield* Effect.flip(useOld)).reason, "refused");
          const fresh = Option.getOrThrow(yield* f.session.check(ready));
          assert.strictEqual(fresh.version, version);
          yield* f.session.usePrepared(fresh, Effect.void);
        }
      }),
  );
  it.effect("keeps a preparation through a rejected manifest but excludes use while checking", () =>
    Effect.gen(function* () {
      for (const count of [0, 1]) {
        const f = fixture({ prior: true });
        const old = Option.getOrThrow(yield* f.session.check());
        const check = yield* Effect.forkChild(Effect.flip(f.session.check(ready)));
        yield* Effect.promise(() => f.started.promise);
        yield* Effect.flip(f.session.usePrepared(old, Effect.die("check still pending")));
        // No files throws in resolveFiles. A single file reaches policy validation.
        f.result.updateInfo.files.length = count;
        f.answer.resolve();
        assert.strictEqual((yield* Fiber.join(check)).reason, count === 0 ? "failed" : "refused");
        yield* f.session.usePrepared(old, Effect.void);
        yield* Effect.flip(f.session.usePrepared(old, Effect.die("already consumed")));
      }
    }),
  );
  it.effect("cannot reuse a preparation after download rejection or interruption", () =>
    Effect.gen(function* () {
      for (const interrupt of [false, true]) {
        const f = fixture({ prior: true });
        const old = Option.getOrThrow(yield* f.session.check());
        const download = Promise.withResolvers<string[]>();
        f.updater.downloadUpdate = () => {
          f.downloading.resolve();
          return download.promise;
        };
        f.answer.resolve();
        const check = yield* Effect.forkChild(Effect.flip(f.session.check(ready)));
        yield* Effect.promise(() => f.downloading.promise);
        if (interrupt) {
          yield* Fiber.interrupt(check);
          assert.strictEqual((yield* Effect.flip(f.session.check())).reason, "busy");
          download.resolve(["/fixture/" + armName]);
          yield* Effect.promise(() => download.promise);
        } else {
          download.reject(new Error("offline"));
          assert.strictEqual((yield* Fiber.join(check)).reason, "failed");
        }
        assert.strictEqual(
          (yield* Effect.flip(f.session.usePrepared(old, Effect.void))).reason,
          "refused",
        );
      }
    }),
  );
  it.effect(
    "binds use to one immutable accepted object even for identical versions and metadata",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        f.answer.resolve();
        f.finish.resolve();
        const first = Option.getOrThrow(yield* f.session.check());
        assert.isTrue(Object.isFrozen(first));
        const delayed = f.session.usePrepared(first, Effect.die("replaced"));
        const same = Option.getOrThrow(yield* f.session.check());
        assert.deepStrictEqual(first, same);
        yield* Effect.flip(delayed);
        yield* Effect.flip(f.session.usePrepared({ ...same }, Effect.die("copy")));
        const digest = btoa("b".repeat(64));
        f.result.updateInfo.files.splice(1, 1, { url: armName, size: 12, sha512: digest });
        assert.isTrue(Option.isNone(yield* f.session.check(version)));
        const next = Option.getOrThrow(yield* f.session.check());
        assert.strictEqual(next.sha512, digest);
        assert.strictEqual(same.sha512, btoa("a".repeat(64)));
        yield* Effect.flip(f.session.usePrepared(same, Effect.die("old digest")));
        yield* f.session.usePrepared(next, Effect.void);
      }),
  );
  it.effect(
    "only skips a repeated offer for the exact preparation still held by this session",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        f.answer.resolve();
        f.finish.resolve();
        const first = Option.getOrThrow(yield* f.session.check());
        const checkAgain = Effect.suspend(() =>
          f.session.check(f.session.isPrepared(first) ? first.version : undefined),
        );
        assert.isFalse(f.session.isPrepared({ ...first }));
        assert.isTrue(Option.isNone(yield* checkAgain));
        assert.isTrue(f.session.isPrepared(first));
        yield* f.session.usePrepared(first, Effect.void);
        assert.isFalse(f.session.isPrepared(first));
        const fresh = Option.getOrThrow(yield* checkAgain);
        assert.deepStrictEqual(fresh, first);
        assert.isFalse(f.session.isPrepared(first));
        assert.isTrue(f.session.isPrepared(fresh));
        yield* Effect.flip(f.session.usePrepared(first, Effect.die("stale selection")));
        yield* f.session.usePrepared(fresh, Effect.void);
      }),
  );
  it.effect(
    "excludes checks throughout use and never restores a failed or interrupted selection",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        f.answer.resolve();
        f.finish.resolve();
        const first = Option.getOrThrow(yield* f.session.check());
        const started = Promise.withResolvers<void>();
        const use = yield* Effect.forkChild(
          f.session.usePrepared(
            first,
            Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never)),
          ),
        );
        yield* Effect.promise(() => started.promise);
        assert.isFalse(f.session.isPrepared(first));
        assert.strictEqual((yield* Effect.flip(f.session.check())).reason, "busy");
        yield* Effect.flip(f.session.usePrepared(first, Effect.die("concurrent use")));
        yield* Fiber.interrupt(use);
        yield* Effect.flip(f.session.usePrepared(first, Effect.die("replay")));
        const next = Option.getOrThrow(yield* f.session.check());
        assert.strictEqual(
          yield* Effect.flip(f.session.usePrepared(next, Effect.fail("failed"))),
          "failed",
        );
        yield* Effect.flip(f.session.usePrepared(next, Effect.die("replay")));
      }),
  );
});
