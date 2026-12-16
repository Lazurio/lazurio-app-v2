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
const files = ["x64", "arm64"].map((arch) => ({
  url: `Lazurio-App-Beta-${version}-${arch}-mac.zip`,
  size: 12,
  sha512: btoa(arch.charAt(0).repeat(64)),
}));
const armName = `Lazurio-App-Beta-${version}-arm64-mac.zip`,
  intelName = `Lazurio-App-Beta-${version}-x64-mac.zip`;
const manifest = { method: "GET", id: 1, url: source.url + "nightly-mac.yml?noCache=123" };
const zip = { method: "GET", id: 2, url: source.url + armName };

const fixture = (
  options: { redirect?: number; cache?: boolean; otherZip?: boolean; wrongConfig?: boolean } = {},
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
  const updateInfo = parseUpdateInfo(
    JSON.stringify({ version, files, releaseDate: "2026-12-15T12:00:00.000Z" }),
    "nightly-mac.yml",
    new URL(manifest.url),
  );
  const result = {
    isUpdateAvailable: true,
    downloadPromise: null,
    updateInfo,
    versionInfo: updateInfo,
  };
  let pending: Promise<typeof result>;
  const updater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowDowngrade: false,
    disableDifferentialDownload: true,
    channel: "nightly",
    checkForUpdates: () => {
      request(manifest);
      pending = answer.promise.then(() => result);
      started.resolve();
      return pending;
    },
    downloadUpdate: async () => {
      calls.push("download");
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
  return { session, calls, updater, answer, started, finish, downloading, pending: () => pending };
};

describe("exclusive macOS Beta update session", () => {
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
            Option.some({ version, requested: !cache }),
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
      const f = fixture();
      const first = yield* Effect.forkChild(f.session.check(ready));
      yield* Effect.promise(() => f.started.promise);
      yield* Fiber.interrupt(first);
      assert.strictEqual((yield* Effect.flip(f.session.check(ready))).reason, "busy");
      f.answer.resolve();
      yield* Effect.promise(f.pending);
      assert.deepStrictEqual(f.calls, ["manifest"]);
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
});
