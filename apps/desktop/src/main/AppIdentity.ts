import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { APP_NAME } from "../shared/appName.ts";

// Single source of packaged app identity: baked into the app bundle's package.json at build time,
// never selected from CLI arguments or runtime environment variables.
export interface AppIdentity {
  readonly variant: "standard" | "macos-beta";
  readonly appId: string;
  readonly productName: string;
  readonly displayName: string;
  readonly dataFolder: string;
  readonly packageName: string;
  readonly updaterCacheDirName: string;
  readonly macLoginItemLabel: string;
  readonly macUserDefaultsDomain: string;
}

export const STANDARD_IDENTITY: AppIdentity = {
  variant: "standard",
  appId: "io.lazurio.app",
  productName: APP_NAME,
  displayName: APP_NAME,
  dataFolder: APP_NAME,
  packageName: "lazurio-app",
  updaterCacheDirName: "lazurio-app-updater",
  macLoginItemLabel: "io.lazurio.app.login",
  macUserDefaultsDomain: "io.lazurio.app",
};

export const MACOS_BETA_IDENTITY: AppIdentity = {
  variant: "macos-beta",
  appId: "io.lazurio.app.beta",
  productName: "Lazurio App Beta",
  displayName: "Lazurio App (Beta)",
  dataFolder: "Lazurio App Beta",
  packageName: "lazurio-app-beta",
  updaterCacheDirName: "lazurio-app-beta-updater",
  macLoginItemLabel: "io.lazurio.app.beta.login",
  macUserDefaultsDomain: "io.lazurio.app.beta",
};

export class InvalidAppIdentityError extends Schema.TaggedError<InvalidAppIdentityError>()(
  "InvalidAppIdentityError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `invalid packaged app identity: ${this.reason}`;
  }
}

const PackageMetadata = Schema.Struct({
  name: Schema.optional(Schema.Unknown),
  lazurioIdentity: Schema.optional(Schema.Unknown),
});

const decodePackageMetadata = Schema.decodeUnknownOption(Schema.fromJsonString(PackageMetadata));

export const resolveAppIdentity = (options: {
  readonly packageJson: string;
  readonly platform: string;
  readonly packaged: boolean;
}): Effect.Effect<AppIdentity, InvalidAppIdentityError> => {
  const decoded = decodePackageMetadata(options.packageJson);
  if (Option.isNone(decoded)) {
    return options.packaged
      ? Effect.fail(new InvalidAppIdentityError({ reason: "unreadable package.json" }))
      : Effect.succeed(STANDARD_IDENTITY);
  }
  const { name, lazurioIdentity } = decoded.value;
  if (lazurioIdentity === undefined || lazurioIdentity === "standard") {
    if (options.packaged && name !== STANDARD_IDENTITY.packageName) {
      return Effect.fail(new InvalidAppIdentityError({ reason: "standard package name mismatch" }));
    }
    return Effect.succeed(STANDARD_IDENTITY);
  }
  if (lazurioIdentity === "macos-beta") {
    if (!options.packaged) {
      return Effect.fail(new InvalidAppIdentityError({ reason: "macos-beta must be packaged" }));
    }
    if (options.platform !== "darwin") {
      return Effect.fail(
        new InvalidAppIdentityError({ reason: "macos-beta is restricted to darwin" }),
      );
    }
    if (name !== MACOS_BETA_IDENTITY.packageName) {
      return Effect.fail(
        new InvalidAppIdentityError({ reason: "macos-beta package name mismatch" }),
      );
    }
    return Effect.succeed(MACOS_BETA_IDENTITY);
  }
  return Effect.fail(new InvalidAppIdentityError({ reason: "unknown lazurioIdentity value" }));
};
