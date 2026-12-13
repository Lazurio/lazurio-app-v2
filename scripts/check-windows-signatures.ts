// Fails unless the installer and the installed app's .exe files, as Get-AuthenticodeSignature lists
// them in JSON, are signed and timestamped by AZURE_SIGNING_PUBLISHER, and the installed
// app-update.yml names that publisher for the expected feed (lib/windows-signature.ts).
// It prints only each file's path and status.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { load } from "js-yaml";

import {
  requiredWindowsFiles,
  signatureProblems,
  updateConfigProblems,
} from "./lib/windows-signature.ts";

const Entry = Schema.Struct({
  Path: Schema.String,
  Status: Schema.NullOr(Schema.Number),
  Subject: Schema.NullOr(Schema.String),
  Timestamped: Schema.Boolean,
});
// ConvertTo-Json writes one object, not an array, for a single file.
const decodeEntries = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([Schema.Array(Entry), Entry])),
);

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

// A folder's prefix, with forward slashes and a trailing one, compared without case as Windows does.
const folderPrefix = (folder: string): string =>
  folder.replaceAll("\\", "/").replace(/\/?$/, "/").toLowerCase();

const program = Effect.gen(function* () {
  const listing = yield* Config.String("WINDOWS_SIGNATURES");
  const releaseDir = yield* Config.String("WINDOWS_RELEASE_DIR");
  const installDir = yield* Config.String("WINDOWS_INSTALL_DIR");
  const updateConfigPath = yield* Config.String("WINDOWS_UPDATE_CONFIG");
  const version = yield* Config.String("RELEASE_VERSION");
  const owner = yield* Config.String("UPDATE_FEED_OWNER");
  const repo = yield* Config.String("UPDATE_FEED_REPO");
  const publisher = yield* Config.String("AZURE_SIGNING_PUBLISHER").pipe(Config.withDefault(""));
  const fs = yield* FileSystem.FileSystem;
  const decoded = yield* decodeEntries((yield* fs.readFileString(listing)).replace(/^﻿/, ""));
  const entries = Array.isArray(decoded) ? decoded : [decoded];
  const roots = [
    { prefix: folderPrefix(releaseDir), name: "release/" },
    { prefix: folderPrefix(installDir), name: "installed/" },
  ];
  const files = entries.map((entry) => {
    const path = entry.Path.replaceAll("\\", "/");
    const root = roots.find((candidate) => path.toLowerCase().startsWith(candidate.prefix));
    return {
      path: root === undefined ? path : root.name + path.slice(root.prefix.length),
      status: entry.Status,
      subject: entry.Subject,
      timestamped: entry.Timestamped,
    };
  });
  const updateConfigText = yield* fs.readFileString(updateConfigPath);
  const updateConfig = yield* Effect.try({
    try: () => load(updateConfigText),
    catch: (error) => new UnreadableUpdateConfig({ detail: String(error) }),
  });
  // Both checks report an unset publisher; it is said once.
  const problems = new Set([
    ...signatureProblems({
      expectedPublisher: publisher,
      required: requiredWindowsFiles(version),
      files,
    }),
    ...updateConfigProblems({
      expectedPublisher: publisher,
      feed: { owner, repo },
      config: updateConfig,
    }),
  ]);
  for (const file of files) yield* Effect.logInfo(`${file.path}: status ${file.status}`);
  if (problems.size > 0) return yield* new UnsignedBuild({ problems: [...problems] });
  yield* Effect.logInfo(`all ${files.length} files and app-update.yml are as expected`);
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
