// apps/desktop/chat-bundle.lock: pins the exact Lazurio/t3code commit, contract version, and
// SHA-256 of lazurio-chat-bundle.json built by scripts/build-lazurio-chat-bundle.mjs.
// @effect-diagnostics-next-line nodeBuiltinImport:off - SHA-256 verification of bundle manifest and files.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const CHAT_BUNDLE_LOCK_SCHEMA = "lazurio.chat-bundle-lock.v1";
export const CHAT_BUNDLE_MANIFEST_FILENAME = "lazurio-chat-bundle.json";

const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const InlineScriptHash = Schema.String.check(Schema.isPattern(/^sha256-[A-Za-z0-9+/]+={0,2}$/u));
const SafeBundlePath = Schema.String.check(
  Schema.isPattern(/^(?!\/)(?!.*\.\.)(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/u),
);

const ChatBundleLockSchema = Schema.Struct({
  schema: Schema.Literal(CHAT_BUNDLE_LOCK_SCHEMA),
  repository: Schema.Literal("Lazurio/t3code"),
  commit: CommitSha,
  bundleSchema: Schema.Literal("lazurio.chat-bundle.v1"),
  bridgeContract: Schema.Literal("lazurio.remote-desktop-bridge.v1"),
  manifestSha256: Sha256Hex,
  inlineScriptHashes: Schema.Array(InlineScriptHash).check(Schema.isMinLength(1)),
});

export type ChatBundleLock = typeof ChatBundleLockSchema.Type;

const ChatBundleManifestEntrySchema = Schema.Struct({
  path: SafeBundlePath,
  bytes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  sha256: Sha256Hex,
});

const ChatBundleManifestSchema = Schema.Struct({
  schema: Schema.Literal("lazurio.chat-bundle.v1"),
  bridgeContract: Schema.Literal("lazurio.remote-desktop-bridge.v1"),
  sourceCommit: CommitSha,
  entrypoint: Schema.Literal("index.html"),
  files: Schema.Array(ChatBundleManifestEntrySchema),
});

class ChatBundleLockInvalid extends Schema.TaggedError<ChatBundleLockInvalid>()(
  "ChatBundleLockInvalid",
  {
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `apps/desktop/chat-bundle.lock: ${this.problem}`;
  }
}

class ChatBundleVerificationError extends Schema.TaggedError<ChatBundleVerificationError>()(
  "ChatBundleVerificationError",
  {
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `Chat bundle verification failed: ${this.problem}`;
  }
}

const decodeLockJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ChatBundleLockSchema));
const decodeManifestJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ChatBundleManifestSchema),
);

export const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export const inlineScriptHashesOf = (html: string): ReadonlyArray<string> => {
  const hashes: Array<string> = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/\bsrc\s*=/iu.test(attrs) || body.length === 0) continue;
    const digest = NodeCrypto.createHash("sha256").update(body, "utf8").digest("base64");
    hashes.push(`sha256-${digest}`);
  }
  return hashes;
};

export const decodeChatBundleLock = Effect.fn("ChatBundleLock.decode")(function* (text: string) {
  return yield* decodeLockJson(text).pipe(
    Effect.mapError((error) => new ChatBundleLockInvalid({ problem: error.message })),
  );
});

const decodeChatBundleManifest = Effect.fn("ChatBundleManifest.decode")(function* (text: string) {
  return yield* decodeManifestJson(text).pipe(
    Effect.mapError((error) => new ChatBundleVerificationError({ problem: error.message })),
  );
});

const ROOT_ASSET_ATTR_PATTERN = /\b(?:src|href)=["']\/(?:assets|src)\//iu;

const walkRelativeFiles = Effect.fn("ChatBundle.walkRelativeFiles")(function* (
  rootDir: string,
): Effect.fn.Return<
  ReadonlyArray<string>,
  ChatBundleVerificationError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const results: Array<string> = [];

  const queue: Array<{ readonly dir: string; readonly prefix: string }> = [
    { dir: rootDir, prefix: "" },
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const entries = yield* fs
      .readDirectory(current.dir)
      .pipe(
        Effect.mapError(
          (error) =>
            new ChatBundleVerificationError({ problem: `cannot read ${current.dir}: ${error}` }),
        ),
      );
    for (const name of [...entries].sort((left, right) => left.localeCompare(right))) {
      const full = path.join(current.dir, name);
      const rel = current.prefix === "" ? name : `${current.prefix}/${name}`;
      const info = yield* fs
        .stat(full)
        .pipe(
          Effect.mapError(
            (error) => new ChatBundleVerificationError({ problem: `cannot stat ${rel}: ${error}` }),
          ),
        );
      if (info.type === "Directory") {
        queue.push({ dir: full, prefix: rel });
      } else if (info.type === "File" && rel !== CHAT_BUNDLE_MANIFEST_FILENAME) {
        results.push(rel);
      } else if (info.type !== "File") {
        return yield* new ChatBundleVerificationError({
          problem: `unsupported file type for ${rel}: ${info.type}`,
        });
      }
    }
  }

  results.sort((left, right) => left.localeCompare(right));
  return results;
});

// Verifies manifest SHA-256, pinned commit/contract, every on-disk file digest (no missing/extra
// files), and Lazurio Chat index.html invariants against apps/desktop/chat-bundle.lock.
export const verifyChatBundle = Effect.fn("ChatBundle.verify")(function* (options: {
  readonly bundleDir: string;
  readonly lock: ChatBundleLock;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(options.bundleDir, CHAT_BUNDLE_MANIFEST_FILENAME);
  const manifestBytes = yield* fs.readFile(manifestPath).pipe(
    Effect.mapError(
      () =>
        new ChatBundleVerificationError({
          problem: `missing ${CHAT_BUNDLE_MANIFEST_FILENAME} in ${options.bundleDir}`,
        }),
    ),
  );

  const actualManifestSha = sha256Hex(manifestBytes);
  if (actualManifestSha !== options.lock.manifestSha256) {
    return yield* new ChatBundleVerificationError({
      problem: `manifest SHA-256 mismatch: expected ${options.lock.manifestSha256}, got ${actualManifestSha}`,
    });
  }

  const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes);
  const manifest = yield* decodeChatBundleManifest(manifestText);
  if (manifest.schema !== options.lock.bundleSchema) {
    return yield* new ChatBundleVerificationError({
      problem: `bundle schema mismatch: expected ${options.lock.bundleSchema}, got ${manifest.schema}`,
    });
  }
  if (manifest.bridgeContract !== options.lock.bridgeContract) {
    return yield* new ChatBundleVerificationError({
      problem: `bridge contract mismatch: expected ${options.lock.bridgeContract}, got ${manifest.bridgeContract}`,
    });
  }
  if (manifest.sourceCommit !== options.lock.commit) {
    return yield* new ChatBundleVerificationError({
      problem: `sourceCommit mismatch: expected ${options.lock.commit}, got ${manifest.sourceCommit}`,
    });
  }

  const expectedByPath = new Map<string, (typeof manifest.files)[number]>();
  for (const entry of manifest.files) {
    if (expectedByPath.has(entry.path)) {
      return yield* new ChatBundleVerificationError({
        problem: `duplicate manifest entry: ${entry.path}`,
      });
    }
    expectedByPath.set(entry.path, entry);
  }

  const diskFiles = yield* walkRelativeFiles(options.bundleDir);
  if (diskFiles.length !== expectedByPath.size) {
    const diskSet = new Set(diskFiles);
    const missing = [...expectedByPath.keys()].filter((file) => !diskSet.has(file));
    const extra = diskFiles.filter((file) => !expectedByPath.has(file));
    return yield* new ChatBundleVerificationError({
      problem: `file set mismatch (missing: ${missing.slice(0, 5).join(", ") || "none"}; extra: ${extra.slice(0, 5).join(", ") || "none"})`,
    });
  }

  for (const rel of diskFiles) {
    const expected = expectedByPath.get(rel);
    if (expected === undefined) {
      return yield* new ChatBundleVerificationError({
        problem: `unexpected file not listed in manifest: ${rel}`,
      });
    }
    const bytes = yield* fs
      .readFile(path.join(options.bundleDir, rel))
      .pipe(
        Effect.mapError(
          (error) => new ChatBundleVerificationError({ problem: `cannot read ${rel}: ${error}` }),
        ),
      );
    if (bytes.byteLength !== expected.bytes) {
      return yield* new ChatBundleVerificationError({
        problem: `size mismatch for ${rel}: expected ${expected.bytes}, got ${bytes.byteLength}`,
      });
    }
    const digest = sha256Hex(bytes);
    if (digest !== expected.sha256) {
      return yield* new ChatBundleVerificationError({
        problem: `SHA-256 mismatch for ${rel}: expected ${expected.sha256}, got ${digest}`,
      });
    }
  }

  const indexHtml = yield* fs
    .readFileString(path.join(options.bundleDir, manifest.entrypoint))
    .pipe(
      Effect.mapError(
        () => new ChatBundleVerificationError({ problem: "missing entrypoint index.html" }),
      ),
    );
  if (ROOT_ASSET_ATTR_PATTERN.test(indexHtml)) {
    return yield* new ChatBundleVerificationError({
      problem: "index.html references root-absolute /assets/ or /src/ paths",
    });
  }
  if (!/<title>\s*Lazurio Chat\b/iu.test(indexHtml) || /\bT3 Code\b/iu.test(indexHtml)) {
    return yield* new ChatBundleVerificationError({
      problem: "index.html failed Lazurio Chat branding check",
    });
  }
  const actualInlineHashes = inlineScriptHashesOf(indexHtml);
  if (
    actualInlineHashes.length !== options.lock.inlineScriptHashes.length ||
    actualInlineHashes.some((hash, index) => hash !== options.lock.inlineScriptHashes[index])
  ) {
    return yield* new ChatBundleVerificationError({
      problem: `inline script hashes mismatch: expected ${options.lock.inlineScriptHashes.join(", ")}, got ${actualInlineHashes.join(", ")}`,
    });
  }

  return manifest;
});
