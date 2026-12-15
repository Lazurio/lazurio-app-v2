import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { decodePng } from "../../../scripts/lib/ico.ts";

// A 1024px RGBA icon has just over 4 MiB of uncompressed scanlines.
const MAX_ICON_BYTES = 8 * 1024 * 1024;
const decodeIconBytes = Schema.decodeUnknownEffect(
  Schema.Uint8Array.check(Schema.isMaxLength(MAX_ICON_BYTES)),
);

export const BETA_ICON_PATH = "build/beta/icon.png";

export class BetaIconRequirementError extends Schema.TaggedError<BetaIconRequirementError>()(
  "BetaIconRequirementError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `macOS Beta packaging requires a distinct ${BETA_ICON_PATH}: ${this.reason}`;
  }
}

const readIcon = Effect.fn("requireBetaIcon.readIcon")(function* (file: string, label: string) {
  const fs = yield* FileSystem.FileSystem;
  const invalid = new BetaIconRequirementError({
    reason: `${label} must be a readable 1024×1024 non-interlaced RGBA8 PNG of at most 8 MiB`,
  });
  const info = yield* fs.lstat(file).pipe(Effect.mapError(() => invalid));
  if (info.type !== "File" || info.size > MAX_ICON_BYTES) return yield* invalid;
  // Bound the read even if the file grows between stat and open.
  const chunks = yield* fs.stream(file, { bytesToRead: MAX_ICON_BYTES + 1 }).pipe(
    Stream.runCollect,
    Effect.mapError(() => invalid),
  );
  const bytes = yield* decodeIconBytes(Buffer.concat(chunks)).pipe(Effect.mapError(() => invalid));
  if (bytes.length !== Number(info.size)) return yield* invalid;
  return yield* Effect.try({
    try: () => decodePng(bytes, 1024).pixels,
    catch: () => invalid,
  });
});

export const verifyBetaIcon = Effect.fn("requireBetaIcon.verifyBetaIcon")(function* (
  desktopDir: string,
) {
  const path = yield* Path.Path;
  const beta = yield* readIcon(path.join(desktopDir, BETA_ICON_PATH), BETA_ICON_PATH);
  const alpha = yield* readIcon(path.join(desktopDir, "build", "icon.png"), "build/icon.png");
  if (Buffer.compare(beta, alpha) === 0) {
    return yield* new BetaIconRequirementError({
      reason: "Beta icon pixels must differ from Alpha build/icon.png",
    });
  }
});

interface BeforePackContext {
  readonly packager?: {
    readonly projectDir?: string;
  };
}

export default async function beforePack(context?: BeforePackContext): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const desktopDir = context?.packager?.projectDir ?? path.resolve(import.meta.dirname, "..");
      yield* verifyBetaIcon(desktopDir);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}
