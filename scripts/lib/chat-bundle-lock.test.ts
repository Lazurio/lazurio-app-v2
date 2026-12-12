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
  verifyPackagedChatAsar,
} from "./chat-bundle-lock.ts";

const SAMPLE_COMMIT = "86f7782a9525ddc8518bb8ab8ddbff49c771aedf";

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
      bridgeContract: "lazurio.remote-desktop-bridge.v2",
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
    bridgeContract: "lazurio.remote-desktop-bridge.v2",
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
      assert.strictEqual(lock.bridgeContract, "lazurio.remote-desktop-bridge.v2");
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
            bridgeContract: "lazurio.remote-desktop-bridge.v2",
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

      // 7. Symlink pointing outside the bundle fails closed even with identical bytes.
      const outsideCopy = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "chat-bundle-outside-" }),
        "outside.js",
      );
      yield* fs.writeFileString(outsideCopy, originalAsset);
      yield* fs.remove(assetPath);
      yield* fs.symlink(outsideCopy, assetPath);
      const symlinkError = yield* Effect.flip(verifyChatBundle({ bundleDir: dir, lock }));
      assert.include(symlinkError.message, "symlink not allowed");
      yield* fs.remove(assetPath);
      yield* fs.writeFileString(assetPath, originalAsset);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("verifies packaged app.asar embeds chat-bundle.lock and dist-chat entries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "chat-bundle-asar-" });
      const bundleDir = path.join(dir, "dist-chat");
      yield* fs.makeDirectory(bundleDir, { recursive: true });
      const lock = yield* writeSampleBundle(bundleDir);

      const lockBytes = new TextEncoder().encode(`${JSON.stringify(lock, undefined, 2)}\n`);
      const manifestBytes = yield* fs.readFile(path.join(bundleDir, CHAT_BUNDLE_MANIFEST_FILENAME));
      const indexBytes = yield* fs.readFile(path.join(bundleDir, "index.html"));
      const assetBytes = yield* fs.readFile(path.join(bundleDir, "assets", "index.js"));

      const buildSyntheticAsar = (
        entries: ReadonlyArray<readonly [string, Uint8Array]>,
      ): Uint8Array => {
        const root: Record<string, unknown> = {};
        let offset = 0;
        const payloads: Array<Uint8Array> = [];
        for (const [relPath, bytes] of entries) {
          const parts = relPath.split("/");
          let current = root;
          for (let index = 0; index < parts.length; index += 1) {
            const part = parts[index];
            if (part === undefined) continue;
            if (index === parts.length - 1) {
              current[part] = { offset: String(offset), size: bytes.byteLength };
            } else {
              const existing = current[part] as { files: Record<string, unknown> } | undefined;
              if (existing === undefined) {
                const next = { files: {} as Record<string, unknown> };
                current[part] = next;
                current = next.files;
              } else {
                current = existing.files;
              }
            }
          }
          payloads.push(bytes);
          offset += bytes.byteLength;
        }
        const headerJson = new TextEncoder().encode(JSON.stringify({ files: root }));
        const paddedLen = Math.ceil(headerJson.byteLength / 4) * 4;
        const headerPicklePayloadSize = 4 + paddedLen;
        const headerSize = 4 + headerPicklePayloadSize;
        const total = 8 + headerSize + offset;
        const out = new Uint8Array(total);
        const view = new DataView(out.buffer);
        view.setUint32(0, 4, true);
        view.setUint32(4, headerSize, true);
        view.setUint32(8, headerPicklePayloadSize, true);
        view.setUint32(12, headerJson.byteLength, true);
        out.set(headerJson, 16);
        let cursor = 8 + headerSize;
        for (const chunk of payloads) {
          out.set(chunk, cursor);
          cursor += chunk.byteLength;
        }
        return out;
      };

      const validAsar = path.join(dir, "valid.asar");
      yield* fs.writeFile(
        validAsar,
        buildSyntheticAsar([
          ["chat-bundle.lock", lockBytes],
          [`dist-chat/${CHAT_BUNDLE_MANIFEST_FILENAME}`, manifestBytes],
          ["dist-chat/index.html", indexBytes],
          ["dist-chat/assets/index.js", assetBytes],
        ]),
      );
      const verified = yield* verifyPackagedChatAsar({ asarPath: validAsar, lock });
      assert.strictEqual(verified.fileCount, 2);
      assert.strictEqual(verified.manifestSha256, lock.manifestSha256);

      // Missing dist-chat fails closed (the release.yml bug caught in review).
      const missingChatAsar = path.join(dir, "missing-chat.asar");
      yield* fs.writeFile(missingChatAsar, buildSyntheticAsar([["chat-bundle.lock", lockBytes]]));
      const missingChatErr = yield* Effect.flip(
        verifyPackagedChatAsar({ asarPath: missingChatAsar, lock }),
      );
      assert.include(missingChatErr.message, "missing dist-chat/lazurio-chat-bundle.json");

      // Missing individual bundle file fails closed.
      const missingAssetAsar = path.join(dir, "missing-asset.asar");
      yield* fs.writeFile(
        missingAssetAsar,
        buildSyntheticAsar([
          ["chat-bundle.lock", lockBytes],
          [`dist-chat/${CHAT_BUNDLE_MANIFEST_FILENAME}`, manifestBytes],
          ["dist-chat/index.html", indexBytes],
        ]),
      );
      const missingAssetErr = yield* Effect.flip(
        verifyPackagedChatAsar({ asarPath: missingAssetAsar, lock }),
      );
      assert.include(missingAssetErr.message, "missing dist-chat/assets/index.js");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
