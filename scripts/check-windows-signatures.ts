// Fails unless the installer and the installed app's .exe files, as the workflow lists them
// (lib/windows-signature.ts, ListedFile), are signed and timestamped by AZURE_SIGNING_PUBLISHER,
// and the installed app's resources/app-update.yml names that publisher for the expected feed.
// It prints only each file's path and status.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { YAMLException, load } from "js-yaml";

import {
  readListing,
  requiredWindowsFiles,
  signatureProblems,
  signedFilesFrom,
  updateConfigProblems,
} from "./lib/windows-signature.ts";

class UnsignedBuild extends Schema.TaggedError<UnsignedBuild>()("UnsignedBuild", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `the Windows build is not signed as expected:\n${this.problems.join("\n")}`;
  }
}

class UnreadableUpdateConfig extends Schema.TaggedError<UnreadableUpdateConfig>()(
  "UnreadableUpdateConfig",
  { detail: Schema.String },
) {}

const program = Effect.gen(function* () {
  const listing = yield* Config.String("WINDOWS_SIGNATURES");
  const releaseDir = yield* Config.String("WINDOWS_RELEASE_DIR");
  const installDir = yield* Config.String("WINDOWS_INSTALL_DIR");
  const version = yield* Config.String("RELEASE_VERSION");
  const owner = yield* Config.String("UPDATE_FEED_OWNER");
  const repo = yield* Config.String("UPDATE_FEED_REPO");
  const publisher = yield* Config.String("AZURE_SIGNING_PUBLISHER").pipe(Config.withDefault(""));
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* readListing(yield* fs.readFileString(listing));
  const mapped = signedFilesFrom(Array.isArray(listed) ? listed : [listed], {
    release: releaseDir,
    installed: installDir,
  });
  // The installed app's own copy, the one its updater reads, never one named apart from it.
  const updateConfigText = yield* fs.readFileString(
    `${installDir.replace(/[\\/]+$/, "")}\\resources\\app-update.yml`,
  );
  const updateConfig = yield* Effect.try({
    try: () => load(updateConfigText),
    // Only the reason and line: js-yaml's message quotes the file, and the log may be public.
    catch: (error) =>
      new UnreadableUpdateConfig({
        detail:
          error instanceof YAMLException
            ? `${error.reason} at line ${error.mark.line + 1}`
            : "not readable as YAML",
      }),
  });
  // Both checks report an unset publisher; it is said once.
  const problems = new Set([
    ...mapped.problems,
    ...signatureProblems({
      expectedPublisher: publisher,
      required: requiredWindowsFiles(version),
      files: mapped.files,
    }),
    ...updateConfigProblems({
      expectedPublisher: publisher,
      feed: { owner, repo },
      config: updateConfig,
    }),
  ]);
  for (const file of mapped.files) yield* Effect.logInfo(`${file.path}: status ${file.status}`);
  if (problems.size > 0) return yield* new UnsignedBuild({ problems: [...problems] });
  yield* Effect.logInfo(`all ${mapped.files.length} files and app-update.yml are as expected`);
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
