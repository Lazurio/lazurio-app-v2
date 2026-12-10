import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  CHAT_BUNDLE_LOCK_SCHEMA,
  CHAT_BUNDLE_MANIFEST_FILENAME,
  type ChatBundleLock,
  decodeChatBundleLock,
  inlineScriptHashesOf,
  sha256Hex,
  verifyChatBundle,
} from "./chat-bundle-lock.ts";

const SAMPLE_COMMIT = "98dabbbc71c20c877494457cba4f7ede9401e16e";

const writeSampleBundle = Effect.fn("chatBundleLockTest.writeSampleBundle")(function* (
  dir: string,
  options: {
    readonly indexHtml?: string;
    readonly sourceCommit?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const indexHtml =
    options.indexHtml ??
    '<!doctype html><html><head><title>Lazurio Chat</title><script>window.__boot = 1;</script><script type="module" src="./assets/index.js"></script></head><body></body></html>';
  const assetJs = "console.log('lazurio-chat');\n";

  yield* fs.makeDirectory(path.join(dir, "assets"), { recursive: true });
  yield* fs.writeFileString(path.join(dir, "index.html"), indexHtml);
  yield* fs.writeFileString(path.join(dir, "assets", "index.js"), assetJs);

  const indexBytes = new TextEncoder().encode(indexHtml);
  const assetBytes = new TextEncoder().encode(assetJs);
  const manifestText = `${JSON.stringify(
    {
      schema: "lazurio.chat-bundle.v1",
      bridgeContract: "lazurio.remote-desktop-bridge.v1",
      sourceCommit: options.sourceCommit ?? SAMPLE_COMMIT,
      entrypoint: "index.html",
      files: [
        {
          path: "assets/index.js",
          bytes: assetBytes.byteLength,
          sha256: sha256Hex(assetBytes),
        },
        {
          path: "index.html",
          bytes: indexBytes.byteLength,
          sha256: sha256Hex(indexBytes),
        },
      ],
    },
    undefined,
    2,
  )}\n`;
  yield* fs.writeFileString(path.join(dir, CHAT_BUNDLE_MANIFEST_FILENAME), manifestText);

  const lock: ChatBundleLock = {
    schema: CHAT_BUNDLE_LOCK_SCHEMA,
    repository: "Lazurio/t3code",
    commit: SAMPLE_COMMIT,
    bundleSchema: "lazurio.chat-bundle.v1",
    bridgeContract: "lazurio.remote-desktop-bridge.v1",
    manifestSha256: sha256Hex(new TextEncoder().encode(manifestText)),
    inlineScriptHashes: inlineScriptHashesOf(indexHtml),
  };
  return lock;
});

describe("chat-bundle-lock", () => {
  it.effect("decodes the repository's apps/desktop/chat-bundle.lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const lockPath = path.resolve(
        import.meta.dirname,
        "..",
        "..",
        "apps",
        "desktop",
        "chat-bundle.lock",
      );
      const lock = yield* decodeChatBundleLock(yield* fs.readFileString(lockPath));
      assert.strictEqual(lock.repository, "Lazurio/t3code");
      assert.strictEqual(lock.bridgeContract, "lazurio.remote-desktop-bridge.v1");
      assert.match(lock.commit, /^[0-9a-f]{40}$/u);
      assert.match(lock.manifestSha256, /^[0-9a-f]{64}$/u);
      assert.strictEqual(lock.inlineScriptHashes.length, 4);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects malformed lockfiles", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeChatBundleLock(
          JSON.stringify({
            schema: CHAT_BUNDLE_LOCK_SCHEMA,
            repository: "other/repo",
            commit: "not-a-sha",
            bundleSchema: "lazurio.chat-bundle.v1",
            bridgeContract: "lazurio.remote-desktop-bridge.v1",
            manifestSha256: "short",
          }),
        ),
      );
      assert.strictEqual(error._tag, "ChatBundleLockInvalid");
    }),
  );

  it.effect("verifies a clean bundle and fails closed on tampering, extras, or bad branding", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "chat-bundle-verify-" });

      const lock = yield* writeSampleBundle(dir);
      const manifest = yield* verifyChatBundle({ bundleDir: dir, lock });
      assert.strictEqual(manifest.files.length, 2);

      // 1. Wrong manifest SHA-256 in lock fails closed.
      const badManifestSha = yield* Effect.flip(
        verifyChatBundle({
          bundleDir: dir,
          lock: { ...lock, manifestSha256: "0".repeat(64) },
        }),
      );
      assert.include(badManifestSha.message, "manifest SHA-256 mismatch");

      // 2. Unexpected extra file on disk fails closed.
      const extraPath = path.join(dir, "extra.js");
      yield* fs.writeFileString(extraPath, "alert(1)\n");
      const extraError = yield* Effect.flip(verifyChatBundle({ bundleDir: dir, lock }));
      assert.include(extraError.message, "file set mismatch");
      yield* fs.remove(extraPath);

      // 3. Altered file bytes fail closed.
      const assetPath = path.join(dir, "assets", "index.js");
      const originalAsset = yield* fs.readFileString(assetPath);
      yield* fs.writeFileString(assetPath, "console.log('tampered');\n");
      const alteredError = yield* Effect.flip(verifyChatBundle({ bundleDir: dir, lock }));
      assert.include(alteredError.message, "size mismatch");
      yield* fs.writeFileString(assetPath, originalAsset);

      // 4. Root-absolute /assets/ path in index.html fails closed.
      const dirRoot = yield* fs.makeTempDirectoryScoped({ prefix: "chat-bundle-root-" });
      const lockRoot = yield* writeSampleBundle(dirRoot, {
        indexHtml:
          '<!doctype html><html><head><title>Lazurio Chat</title><script src="/assets/index.js"></script></head></html>',
      });
      const rootAssetError = yield* Effect.flip(
        verifyChatBundle({ bundleDir: dirRoot, lock: lockRoot }),
      );
      assert.include(rootAssetError.message, "root-absolute");

      // 5. Forbidden T3 Code branding in index.html fails closed.
      const dirBrand = yield* fs.makeTempDirectoryScoped({ prefix: "chat-bundle-brand-" });
      const lockBrand = yield* writeSampleBundle(dirBrand, {
        indexHtml:
          "<!doctype html><html><head><title>T3 Code</title><script>1</script></head></html>",
      });
      const brandError = yield* Effect.flip(
        verifyChatBundle({ bundleDir: dirBrand, lock: lockBrand }),
      );
      assert.include(brandError.message, "branding check");

      // 6. Mismatched inline script hash fails closed.
      const badInlineHash = yield* Effect.flip(
        verifyChatBundle({
          bundleDir: dir,
          lock: {
            ...lock,
            inlineScriptHashes: ["sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
          },
        }),
      );
      assert.include(badInlineHash.message, "inline script hashes mismatch");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
