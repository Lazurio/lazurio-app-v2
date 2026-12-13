// Fails unless the build's .exe files, as PowerShell's Get-AuthenticodeSignature lists them in JSON
// (Path, Status, Subject), are all signed by AZURE_SIGNING_PUBLISHER (lib/windows-signature.ts).
// It prints only each file's path and status.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { requiredWindowsFiles, signatureProblems } from "./lib/windows-signature.ts";

const Entry = Schema.Struct({
  Path: Schema.String,
  Status: Schema.NullOr(Schema.Number),
  Subject: Schema.NullOr(Schema.String),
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

const program = Effect.gen(function* () {
  const listing = yield* Config.String("WINDOWS_SIGNATURES");
  const releaseDir = yield* Config.String("WINDOWS_RELEASE_DIR");
  const version = yield* Config.String("RELEASE_VERSION");
  const publisher = yield* Config.String("AZURE_SIGNING_PUBLISHER").pipe(Config.withDefault(""));
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(listing);
  const decoded = yield* decodeEntries(raw.replace(/^\uFEFF/, ""));
  const entries = Array.isArray(decoded) ? decoded : [decoded];
  const prefix = releaseDir.replaceAll("\\", "/").replace(/\/?$/, "/");
  const files = entries.map((entry) => ({
    path: entry.Path.replaceAll("\\", "/").replace(prefix, ""),
    status: entry.Status,
    subject: entry.Subject,
  }));
  const problems = signatureProblems({
    expectedPublisher: publisher,
    required: requiredWindowsFiles(version),
    files,
  });
  for (const file of files) yield* Effect.logInfo(`${file.path}: status ${file.status}`);
  if (problems.length > 0) return yield* new UnsignedBuild({ problems });
  yield* Effect.logInfo(`all ${files.length} files are signed by the expected publisher`);
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
