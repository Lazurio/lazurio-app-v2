// Builds apps/desktop/dist-chat from the exact Lazurio/t3code commit pinned in
// apps/desktop/chat-bundle.lock and verifies every file's SHA-256 against the lock.
// Usage:
//   pnpm build:chat-bundle [--source <path-to-t3code-checkout>]
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { decodeChatBundleLock, verifyChatBundle } from "./lib/chat-bundle-lock.ts";
import { runCaptured, runInherited } from "./lib/run.ts";

class ChatBundleSourceError extends Schema.TaggedError<ChatBundleSourceError>()(
  "ChatBundleSourceError",
  {
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `Chat bundle build source error: ${this.problem}`;
  }
}

const sourceArgument = (argv: ReadonlyArray<string>): string | undefined => {
  const index = argv.indexOf("--source");
  if (index === -1) return undefined;
  return argv[index + 1];
};

// Normalized environment so local builds and GitHub Actions produce byte-identical manifests
// regardless of GITHUB_REPOSITORY or developer shell variables.
const DETERMINISTIC_BUILD_ENV: Readonly<Record<string, string | undefined>> = {
  T3CODE_WEB_BASE: "./",
  T3CODE_WEB_SOURCEMAP: "false",
  GITHUB_REPOSITORY: "",
  T3CODE_DESKTOP_UPDATE_REPOSITORY: "",
  VITE_WS_URL: "",
  VITE_HTTP_URL: "",
  VITE_HOSTED_APP_URL: "",
  VITE_HOSTED_APP_CHANNEL: "",
  VITE_RELEASE_CHANNEL: "",
  APP_VERSION: "",
  VERCEL_ENV: "",
  VERCEL_URL: "",
  VERCEL_PROJECT_PRODUCTION_URL: "",
};

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const root = path.resolve(import.meta.dirname, "..");
  const lockPath = path.join(root, "apps", "desktop", "chat-bundle.lock");
  const outDir = path.join(root, "apps", "desktop", "dist-chat");
  const lock = yield* decodeChatBundleLock(yield* fs.readFileString(lockPath));

  const explicitSource = sourceArgument(process.argv.slice(2));
  const sourceDir =
    explicitSource !== undefined
      ? path.resolve(root, explicitSource)
      : path.join(root, ".cache", "t3code-chat-bundle");

  if (explicitSource === undefined) {
    const exists = yield* fs.exists(path.join(sourceDir, ".git"));
    if (!exists) {
      yield* fs.makeDirectory(path.dirname(sourceDir), { recursive: true });
      yield* runInherited(
        "git",
        [
          "clone",
          "--no-checkout",
          "-c",
          "core.autocrlf=false",
          `https://github.com/${lock.repository}.git`,
          sourceDir,
        ],
        root,
      );
    }
    yield* runInherited("git", ["fetch", "--depth=1", "origin", lock.commit], sourceDir);
    yield* runInherited(
      "git",
      ["-c", "core.autocrlf=false", "checkout", "--force", "--detach", lock.commit],
      sourceDir,
    );
  }

  const head = (yield* runCaptured("git", ["rev-parse", "HEAD"], sourceDir)).trim();
  if (head !== lock.commit) {
    return yield* new ChatBundleSourceError({
      problem: `${sourceDir} is at ${head}, expected pinned commit ${lock.commit}`,
    });
  }

  const pnpmCommand = platform === "win32" ? "cmd.exe" : "pnpm";
  const pnpmArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
    platform === "win32" ? ["/d", "/s", "/c", "pnpm", ...args] : args;

  const hasNodeModules = yield* fs.exists(path.join(sourceDir, "node_modules"));
  if (!hasNodeModules) {
    yield* runInherited(pnpmCommand, pnpmArgs(["install", "--frozen-lockfile"]), sourceDir);
  }

  yield* runInherited(
    process.execPath,
    [path.join(sourceDir, "scripts", "build-lazurio-chat-bundle.mjs"), "--out", outDir],
    sourceDir,
    {
      ...DETERMINISTIC_BUILD_ENV,
      LAZURIO_CHAT_SOURCE_COMMIT: lock.commit,
    },
  );

  const manifest = yield* verifyChatBundle({ bundleDir: outDir, lock });
  yield* Console.log(
    `Verified Chat bundle in ${outDir}: ${manifest.files.length} files, commit ${manifest.sourceCommit.slice(0, 7)}, manifest ${lock.manifestSha256.slice(0, 12)}`,
  );
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
