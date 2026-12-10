// Verifies apps/desktop/dist-chat against apps/desktop/chat-bundle.lock (manifest SHA-256,
// commit pin, bridge contract, and every on-disk file digest).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { decodeChatBundleLock, verifyChatBundle } from "./lib/chat-bundle-lock.ts";

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const lockPath = path.join(root, "apps", "desktop", "chat-bundle.lock");
  const bundleDir = path.join(root, "apps", "desktop", "dist-chat");
  const lock = yield* decodeChatBundleLock(yield* fs.readFileString(lockPath));
  const manifest = yield* verifyChatBundle({ bundleDir, lock });
  yield* Console.log(
    `Chat bundle verified: ${manifest.files.length} files (${manifest.sourceCommit.slice(0, 7)}, ${manifest.bridgeContract})`,
  );
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
