import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// Packaging gate for electron-builder.beta.yml: fails before packaging unless a distinct
// build/beta/icon.png exists locally and differs from Alpha's build/icon.png.
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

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

const hasPngSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= PNG_SIGNATURE.length &&
  PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

export const verifyBetaIcon = Effect.fn("requireBetaIcon.verifyBetaIcon")(function* (
  desktopDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const betaIconPath = path.join(desktopDir, "build", "beta", "icon.png");
  const alphaIconPath = path.join(desktopDir, "build", "icon.png");
  const betaBytes = yield* fs
    .readFile(betaIconPath)
    .pipe(
      Effect.mapError(
        () => new BetaIconRequirementError({ reason: "file missing before packaging" }),
      ),
    );
  if (!hasPngSignature(betaBytes)) {
    return yield* new BetaIconRequirementError({
      reason: "file does not start with a PNG signature",
    });
  }
  const alphaBytes = yield* fs
    .readFile(alphaIconPath)
    .pipe(
      Effect.mapError(
        () => new BetaIconRequirementError({ reason: "Alpha reference build/icon.png unreadable" }),
      ),
    );
  if (bytesEqual(betaBytes, alphaBytes)) {
    return yield* new BetaIconRequirementError({
      reason: "Beta icon must differ from Alpha build/icon.png",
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
