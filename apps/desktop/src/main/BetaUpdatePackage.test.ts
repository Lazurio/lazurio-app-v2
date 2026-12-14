// @effect-diagnostics-next-line nodeBuiltinImport:off - Independent SHA-512 fixture for the updater.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { DownloadedUpdateHelper } from "electron-updater/out/DownloadedUpdateHelper.js";

import { checkBetaPackage } from "./BetaUpdatePackage.ts";

const bytes = new Uint8Array(256 * 1024 + 17).fill(37);
const changed = bytes.slice();
changed[changed.length - 1] = 38;
const file = {
  url: "Lazurio-App-Beta-1.0.10-arm64-mac.zip",
  size: bytes.length,
  sha512: NodeCrypto.createHash("sha512").update(bytes).digest("base64"),
};

const pauseConfirmation = (input: Parameters<typeof checkBetaPackage>[0]) =>
  Effect.gen(function* () {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const fiber = yield* checkBetaPackage({
      ...input,
      confirm: async (request) => {
        asked.resolve();
        await answer.promise;
        return request;
      },
    }).pipe(Effect.forkChild);
    yield* Effect.promise(() => asked.promise);
    return { answer, result: Fiber.join(fiber) };
  });

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const cacheDir = path.join(root, "private");
  const helper = new DownloadedUpdateHelper(cacheDir);
  const pending = helper.cacheDirForPendingUpdate;
  const downloadedFile = path.join(pending, file.url);
  yield* fs.makeDirectory(cacheDir, { mode: 0o700 });
  yield* fs.makeDirectory(pending);
  yield* fs.writeFile(downloadedFile, bytes);
  const access = yield* Scope.fork(yield* Effect.scope);
  const approved = { installation: Symbol(), offer: Symbol(), file };
  const input = {
    cacheDir,
    downloadedFile,
    installation: approved.installation,
    offer: approved.offer,
    host: {
      source: { provider: "generic", url: "https://updates.example.test/", channel: "trial" },
      running: "1.0.9",
      arch: "arm64",
    },
    response: { url: "https://updates.example.test/trial-mac.yml", redirected: false },
    info: { version: "1.0.10", files: [file], releaseDate: "2026-12-14T12:00:00.000Z" },
    invalidated: yield* Effect.abortSignal.pipe(Scope.provide(access)),
    confirm: (request: typeof approved) => Promise.resolve(request),
  };
  return { fs, path, root, pending, helper, downloadedFile, access, approved, input };
});

describe("private Mac Beta package check", () => {
  it.effect("rehashes a same-process updater cache hit even after a same-size substitution", () =>
    Effect.gen(function* () {
      const { fs, helper, downloadedFile, input } = yield* fixture;
      const info = {
        ...input.info,
        path: file.url,
        sha512: file.sha512,
      };
      const resolved = { url: new URL(file.url, "https://updates.example.test/"), info: file };
      const logger = { info: () => {}, warn: () => {}, error: () => {} };
      yield* Effect.promise(() =>
        helper.setDownloadedFile(downloadedFile, null, info, resolved, file.url, false),
      );
      let confirmations = 0;
      const check = checkBetaPackage({
        ...input,
        confirm: (request) => {
          confirmations++;
          return Promise.resolve(request);
        },
      });
      assert.isTrue(yield* check);
      assert.isTrue(yield* check);
      assert.strictEqual(confirmations, 2);
      yield* fs.writeFile(downloadedFile, changed);
      const reused = yield* Effect.promise(() =>
        helper.validateDownloadedPath(downloadedFile, info, resolved, logger),
      );
      assert.strictEqual(reused, downloadedFile);
      assert.isFalse(yield* check);
      assert.strictEqual(confirmations, 2);
      assert.deepStrictEqual(new Uint8Array(yield* fs.readFile(downloadedFile)), changed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses a partial, longer, missing or non-regular file and leaves other data alone",
    () =>
      Effect.gen(function* () {
        const { fs, path, pending, downloadedFile, input } = yield* fixture;
        const other = path.join(pending, "other.zip");
        yield* fs.writeFile(other, bytes);
        assert.isFalse(yield* checkBetaPackage({ ...input, downloadedFile: other }));
        for (const size of [bytes.length - 1, bytes.length + 1, 0]) {
          yield* fs.writeFile(downloadedFile, new Uint8Array(size));
          assert.isFalse(yield* checkBetaPackage(input));
        }
        yield* fs.remove(downloadedFile);
        assert.isFalse(yield* checkBetaPackage(input));
        yield* fs.makeDirectory(downloadedFile);
        assert.isFalse(yield* checkBetaPackage(input));
        assert.deepStrictEqual(new Uint8Array(yield* fs.readFile(other)), bytes);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("requires the exact pending path and a single safe filename under a private root", () =>
    Effect.gen(function* () {
      const { fs, path, root, pending, downloadedFile, input } = yield* fixture;
      const outside = path.join(root, file.url);
      yield* fs.writeFile(outside, bytes);
      assert.isFalse(yield* checkBetaPackage({ ...input, downloadedFile: outside }));
      assert.isFalse(
        yield* checkBetaPackage({ ...input, downloadedFile: pending + "/./" + file.url }),
      );
      for (const url of [
        "../../" + file.url,
        outside,
        "sub/../" + file.url,
        "..\\other.zip",
        "%2e%2e%2fother.zip",
        "other.dmg",
      ]) {
        assert.isFalse(
          yield* checkBetaPackage({
            ...input,
            downloadedFile: path.resolve(pending, url),
            info: { ...input.info, files: [{ ...file, url }] },
          }),
        );
      }
      yield* fs.chmod(input.cacheDir, 0o755);
      assert.isFalse(yield* checkBetaPackage(input));
      assert.isTrue(yield* fs.exists(downloadedFile));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects links at the file, pending directory and cache root, even to matching bytes",
    () =>
      Effect.gen(function* () {
        const { fs, path, root, pending, downloadedFile, input } = yield* fixture;
        const outside = path.join(root, file.url);
        yield* fs.rename(downloadedFile, outside);
        yield* fs.symlink(outside, downloadedFile);
        assert.isFalse(yield* checkBetaPackage(input));
        yield* fs.remove(downloadedFile);
        yield* fs.link(outside, downloadedFile);
        assert.isFalse(yield* checkBetaPackage(input));
        yield* fs.remove(downloadedFile);
        yield* fs.rename(outside, downloadedFile);
        const moved = path.join(root, "moved");
        yield* fs.rename(pending, moved);
        yield* fs.symlink(moved, pending);
        assert.isFalse(yield* checkBetaPackage(input));
        yield* fs.remove(pending);
        yield* fs.rename(moved, pending);
        yield* fs.rename(input.cacheDir, moved);
        yield* fs.symlink(moved, input.cacheDir);
        assert.isFalse(yield* checkBetaPackage(input));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a matching cache entry if the host cannot accept this exact offer", () =>
    Effect.gen(function* () {
      const { input, approved } = yield* fixture;
      let confirmations = 0;
      const check = {
        ...input,
        confirm: (request: typeof approved) => {
          confirmations++;
          return Promise.resolve(request);
        },
      };
      assert.isFalse(
        yield* checkBetaPackage({ ...check, response: { ...input.response, redirected: true } }),
      );
      assert.isFalse(
        yield* checkBetaPackage({ ...check, host: { ...input.host, running: input.info.version } }),
      );
      assert.isFalse(
        yield* checkBetaPackage({ ...check, info: { ...input.info, files: [file, file] } }),
      );
      assert.strictEqual(confirmations, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("requires a fresh answer bound to this installation, offer and operation", () =>
    Effect.gen(function* () {
      const { input, approved } = yield* fixture;
      let previous: typeof approved | null = null;
      const check = checkBetaPackage({
        ...input,
        confirm: (request) => {
          const answer = previous ?? request;
          previous = request;
          return Promise.resolve(answer);
        },
      });
      assert.isTrue(yield* check);
      assert.isFalse(yield* check);
      for (const answer of [
        null,
        { ...approved, offer: Symbol() },
        { ...approved, installation: Symbol() },
      ]) {
        assert.isFalse(
          yield* checkBetaPackage({ ...input, confirm: () => Promise.resolve(answer) }),
        );
      }
      assert.isFalse(
        yield* checkBetaPackage({
          ...input,
          confirm: () => Promise.reject(new Error("unavailable")),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a late positive answer after access changes, even if access returns", () =>
    Effect.gen(function* () {
      const { access, input } = yield* fixture;
      const pending = yield* pauseConfirmation(input);
      yield* Scope.close(access, Exit.void);
      assert.isFalse(yield* pending.result);
      pending.answer.resolve();
      assert.isFalse(yield* checkBetaPackage(input));
      assert.isTrue(yield* checkBetaPackage({ ...input, invalidated: yield* Effect.abortSignal }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects replacement or mutation while confirmation is outstanding", () =>
    Effect.gen(function* () {
      for (const replace of [false, true]) {
        const { fs, path, root, downloadedFile, input } = yield* fixture;
        const replacement = path.join(root, "replacement");
        yield* fs.writeFile(replacement, bytes);
        const pending = yield* pauseConfirmation(input);
        if (replace) yield* fs.rename(replacement, downloadedFile);
        else yield* fs.writeFile(downloadedFile, changed);
        pending.answer.resolve();
        assert.isFalse(yield* pending.result);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
