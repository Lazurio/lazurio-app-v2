// Verifies that the packaged app.asar produced by electron-builder contains chat-bundle.lock,
// dist-chat/index.html, the exact pinned dist-chat/lazurio-chat-bundle.json manifest, and every
// manifest file entry.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  decodeChatBundleLock,
  verifyPackagedChatAsar,
} from "../../../scripts/lib/chat-bundle-lock.ts";

const readAsarArg = (argv: ReadonlyArray<string>): string | undefined => {
  const index = argv.indexOf("--asar");
  return index >= 0 ? argv[index + 1] : undefined;
};

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const desktopDir = path.resolve(import.meta.dirname, "..");
  const lockPath = path.join(desktopDir, "chat-bundle.lock");
  const lockText = yield* fs.readFileString(lockPath);
  const lock = yield* decodeChatBundleLock(lockText);

  const explicitAsar = readAsarArg(process.argv.slice(2));
  const asarPath =
    explicitAsar !== undefined
      ? path.resolve(explicitAsar)
      : platform === "darwin"
        ? path.join(
            desktopDir,
            "release",
            architecture === "arm64" ? "mac-arm64" : "mac",
            "Lazurio App.app",
            "Contents",
            "Resources",
            "app.asar",
          )
        : platform === "win32"
          ? path.join(desktopDir, "release", "win-unpacked", "resources", "app.asar")
          : path.join(desktopDir, "release", "linux-unpacked", "resources", "app.asar");

  const result = yield* verifyPackagedChatAsar({ asarPath, lock });
  yield* Console.log(
    `Packaged Chat bundle verified in ${asarPath} (${result.fileCount} files, manifest ${result.manifestSha256.slice(0, 12)}…)`,
  );
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
