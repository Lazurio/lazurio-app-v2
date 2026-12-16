import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  mergeUpdateManifests,
  serializeUpdateManifest,
  type UpdateManifest,
} from "../../../scripts/lib/update-manifest.ts";
import { MACOS_BETA_IDENTITY } from "../src/main/AppIdentity.ts";
import { channelOfVersion } from "../src/main/UpdateChannel.ts";

const Output = Schema.Struct({
  appId: Schema.Literal(MACOS_BETA_IDENTITY.appId),
  version: Schema.String,
  arch: Schema.Literals(["arm64", "x64"]),
  name: Schema.String,
  size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  sha512: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{85}[AQgw]==$/u)),
});
const decodeOutputs = Schema.decodeUnknownOption(Schema.Array(Output));

// The planned version and measurements must come from independently verified builds.
// This checks consistency, not the contents, signature or provenance of a package.
export function matchesBetaNightlyManifest(
  version: string,
  inputs: Readonly<Partial<Record<"arm64" | "x64", UpdateManifest | null>>>,
  mergedYaml: string,
  verifiedOutputs: unknown,
): boolean {
  const decoded = decodeOutputs(verifiedOutputs);
  if (channelOfVersion(version) !== "nightly" || Option.isNone(decoded)) return false;
  const outputs = decoded.value;
  if (outputs.length !== 2 && outputs.length !== 4) return false;
  if (new Set(outputs.map((file) => file.sha512)).size !== outputs.length) return false;

  // Check each architecture before URL deduplication can hide a repeated or misplaced file.
  const { arm64, x64 } = inputs;
  if (arm64 == null || x64 == null) return false;
  for (const [arch, input] of [
    ["arm64", arm64],
    ["x64", x64],
  ] as const) {
    const prefix = `Lazurio-App-Beta-${version}-${arch}`;
    const names = new Set([`${prefix}-mac.zip`]);
    if (outputs.length === 4) names.add(`${prefix}.dmg`);
    if (
      input.version !== version ||
      !Option.exists(
        DateTime.make(input.releaseDate),
        (date) => DateTime.formatIso(date) === input.releaseDate,
      ) ||
      Object.keys(input.extras).length !== 0 ||
      input.files.length !== names.size
    )
      return false;
    for (const file of input.files) {
      if (
        !names.delete(file.url) ||
        !outputs.some(
          (output) =>
            output.arch === arch &&
            output.version === version &&
            output.name === file.url &&
            output.size === file.size &&
            output.sha512 === file.sha512,
        )
      )
        return false;
    }
  }

  // Compare the actual bytes, including any fields the parser would discard.
  const matches = (first: UpdateManifest, second: UpdateManifest) =>
    mergedYaml ===
    serializeUpdateManifest(mergeUpdateManifests(first, second, "macOS"), {
      platformLabel: "macOS",
    });
  return matches(arm64, x64) || matches(x64, arm64);
}
