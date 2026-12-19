import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { APP_NAME } from "../shared/appName.ts";
import type { UpdatesOffReason } from "../shared/bridge.ts";
import * as MacSelfUpdate from "./MacSelfUpdate.ts";

// Single source of packaged app identity: baked into the bundle's package.json at build time,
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
  productName: "Lazurio App",
  displayName: APP_NAME,
  dataFolder: "Lazurio App",
  packageName: "lazurio-app",
  updaterCacheDirName: "lazurio-app-updater",
  macLoginItemLabel: "io.lazurio.app.login",
  macUserDefaultsDomain: "io.lazurio.app",
};

export const MACOS_BETA_IDENTITY: AppIdentity = {
  variant: "macos-beta",
  appId: "io.lazurio.app.beta",
  productName: "Lazurio App Beta",
  displayName: "Lazurio (Beta)",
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
  productName: Schema.optional(Schema.Unknown),
  lazurioIdentity: Schema.optional(Schema.Unknown),
});

const decodePackageMetadata = Schema.decodeUnknownOption(Schema.fromJsonString(PackageMetadata));

// Synchronous check so startup can set userData and sessionData before Electron's ready event.
export const resolveAppIdentity = (options: {
  readonly packageJson: string;
  readonly platform: string;
  readonly packaged: boolean;
}): Result.Result<AppIdentity, InvalidAppIdentityError> => {
  const decoded = decodePackageMetadata(options.packageJson);
  if (Option.isNone(decoded)) {
    return options.packaged
      ? Result.fail(new InvalidAppIdentityError({ reason: "unreadable package.json" }))
      : Result.succeed(STANDARD_IDENTITY);
  }
  const { name, productName, lazurioIdentity } = decoded.value;
  if (lazurioIdentity === undefined || lazurioIdentity === "standard") {
    if (options.packaged && name !== STANDARD_IDENTITY.packageName) {
      return Result.fail(new InvalidAppIdentityError({ reason: "standard package name mismatch" }));
    }
    if (options.packaged && productName !== STANDARD_IDENTITY.productName) {
      return Result.fail(new InvalidAppIdentityError({ reason: "standard productName mismatch" }));
    }
    return Result.succeed(STANDARD_IDENTITY);
  }
  if (lazurioIdentity === "macos-beta") {
    if (!options.packaged) {
      return Result.fail(new InvalidAppIdentityError({ reason: "macos-beta must be packaged" }));
    }
    if (options.platform !== "darwin") {
      return Result.fail(
        new InvalidAppIdentityError({ reason: "macos-beta is restricted to darwin" }),
      );
    }
    if (name !== MACOS_BETA_IDENTITY.packageName) {
      return Result.fail(
        new InvalidAppIdentityError({ reason: "macos-beta package name mismatch" }),
      );
    }
    if (productName !== MACOS_BETA_IDENTITY.productName) {
      return Result.fail(
        new InvalidAppIdentityError({ reason: "macos-beta productName mismatch" }),
      );
    }
    return Result.succeed(MACOS_BETA_IDENTITY);
  }
  return Result.fail(new InvalidAppIdentityError({ reason: "unknown lazurioIdentity value" }));
};

export interface StartupIdentityPort {
  readonly appPath: string;
  readonly appDataPath: string;
  readonly packaged: boolean;
  readonly platform: string;
  readonly readPackageJson: (appPath: string) => string;
  readonly joinPath: (...segments: ReadonlyArray<string>) => string;
  readonly setPath: (name: "userData" | "sessionData", value: string) => void;
  readonly writeError: (message: string) => void;
  readonly exit: (code: number) => void;
}

// Runs synchronously at module load before ready or single-instance locking: isolates userData and
// sessionData on valid identity, or exits immediately without opening Alpha's profile.
export const applyStartupIdentity = (
  port: StartupIdentityPort,
): Option.Option<{ readonly identity: AppIdentity; readonly packageJson: string }> => {
  const packageJson = port.readPackageJson(port.appPath);
  const resolved = resolveAppIdentity({
    packageJson,
    platform: port.platform,
    packaged: port.packaged,
  });
  if (Result.isFailure(resolved)) {
    port.writeError(`${resolved.failure.message}\n`);
    port.exit(1);
    return Option.none();
  }
  const profileDirectory = port.joinPath(port.appDataPath, resolved.success.dataFolder);
  port.setPath("userData", profileDirectory);
  port.setPath("sessionData", profileDirectory);
  return Option.some({ identity: resolved.success, packageJson });
};

// Unconditional K1 update boundary for macOS Beta: stays completely inactive with no public feed
// and never mislabels a signed Beta build as unsigned.
export const selfUpdateBoundary = (options: {
  readonly identity: AppIdentity;
  readonly platform: string;
  readonly packageJson: string;
  readonly appImage: Option.Option<string>;
}): {
  readonly unsupported: Option.Option<UpdatesOffReason>;
  readonly disabled: boolean;
  readonly channelLocked: boolean;
  readonly allowPublicFeed: boolean;
} => {
  if (options.identity.variant === "macos-beta") {
    const signed = MacSelfUpdate.allowedBy(options.packageJson);
    return {
      unsupported: signed ? Option.none() : Option.some<UpdatesOffReason>("macos-unsigned"),
      disabled: true,
      channelLocked: true,
      allowPublicFeed: false,
    };
  }
  if (options.platform === "darwin") {
    return {
      unsupported: MacSelfUpdate.allowedBy(options.packageJson)
        ? Option.none()
        : Option.some<UpdatesOffReason>("macos-unsigned"),
      disabled: false,
      channelLocked: false,
      allowPublicFeed: true,
    };
  }
  if (options.platform === "linux") {
    return {
      unsupported: Option.isSome(options.appImage)
        ? Option.none()
        : Option.some<UpdatesOffReason>("linux-not-appimage"),
      disabled: false,
      channelLocked: false,
      allowPublicFeed: true,
    };
  }
  return {
    unsupported: Option.none(),
    disabled: false,
    channelLocked: false,
    allowPublicFeed: true,
  };
};
