import * as NodeModule from "node:module";
// Generate PNG streams with different compression.
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  BETA_ICON_PATH,
  BetaIconRequirementError,
  verifyBetaIcon,
} from "../../scripts/require-beta-icon.ts";
import {
  applyStartupIdentity,
  InvalidAppIdentityError,
  MACOS_BETA_IDENTITY,
  resolveAppIdentity,
  selfUpdateBoundary,
  STANDARD_IDENTITY,
} from "./AppIdentity.ts";

const desktopRoot = Effect.map(Path.Path, (path) => path.resolve(import.meta.dirname, "..", ".."));

const pngChunk = (name: string, data: Uint8Array) => {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4);
  chunk.set(data, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
};

const iconRows = (shade: number) => {
  const rows = Buffer.alloc(4097 * 1024, shade);
  for (let y = 0; y < 1024; y++) rows[y * 4097] = 0;
  return rows;
};

const syntheticPng = (rows: Uint8Array, level = 9, width = 1024) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1024, 4);
  header.set([8, 6], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", NodeZlib.deflateSync(rows, { level })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
};

interface ResolvedBuilderConfig {
  readonly appId?: string;
  readonly productName?: string;
  readonly directories?: { readonly output?: string; readonly buildResources?: string };
  readonly beforePack?: string;
  readonly extraMetadata?: Record<string, unknown>;
  readonly publish?: unknown;
  readonly electronFuses?: Record<string, unknown>;
  readonly mac?: {
    readonly icon?: string;
    readonly entitlements?: string;
    readonly entitlementsInherit?: string;
    readonly hardenedRuntime?: boolean;
    readonly artifactName?: string;
    readonly extendInfo?: Record<string, unknown>;
    readonly extraResources?: unknown;
  };
  readonly dmg?: { readonly artifactName?: string };
}

type FileTransformer = (file: string) => Promise<string | Buffer | null> | string | Buffer | null;

interface AppBuilderLib {
  readonly macUpdateConfig: (config: ResolvedBuilderConfig) => Promise<unknown>;
  readonly getConfig: (
    projectDir: string,
    configPath: string,
    configFromOptions: null,
  ) => Promise<ResolvedBuilderConfig>;
  readonly validateConfiguration: (
    config: ResolvedBuilderConfig,
    debugLogger: Map<string, unknown>,
  ) => Promise<void>;
  readonly getFileMatchers: (
    config: ResolvedBuilderConfig,
    name: "extraResources",
    defaultDestination: string,
    options: {
      readonly macroExpander: (value: string) => string;
      readonly customBuildOptions: ResolvedBuilderConfig["mac"];
      readonly globalOutDir: string;
      readonly defaultSrc: string;
    },
  ) => ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly resolveFunction: (
    type: unknown,
    executor: string | undefined,
    name: string,
    rootSearchDir: string,
  ) => Promise<typeof import("../../scripts/require-beta-icon.ts").default | undefined>;
  readonly createTransformer: (
    srcDir: string,
    configuration: ResolvedBuilderConfig,
    extraMetadata: Record<string, unknown> | undefined,
    extraTransformer: null,
  ) => FileTransformer;
}

const loadAppBuilderLib = (): AppBuilderLib => {
  const localRequire = NodeModule.createRequire(import.meta.url);
  const ebRequire = NodeModule.createRequire(localRequire.resolve("electron-builder"));
  const configMod = ebRequire("app-builder-lib/out/util/config/config") as Pick<
    AppBuilderLib,
    "getConfig" | "validateConfiguration"
  >;
  const matcherMod = ebRequire("app-builder-lib/out/fileMatcher") as Pick<
    AppBuilderLib,
    "getFileMatchers"
  >;
  const resolveMod = ebRequire("app-builder-lib/out/util/resolve") as Pick<
    AppBuilderLib,
    "resolveFunction"
  >;
  const transformerMod = ebRequire("app-builder-lib/out/fileTransformer") as Pick<
    AppBuilderLib,
    "createTransformer"
  >;
  const { Platform, Arch } = ebRequire("app-builder-lib") as {
    Platform: { MAC: unknown };
    Arch: { arm64: number };
  };
  const { getAppUpdatePublishConfiguration } = ebRequire(
    "app-builder-lib/out/publish/PublishManager",
  ) as {
    getAppUpdatePublishConfiguration: (
      packager: unknown,
      target: null,
      arch: number,
      errorIfCannot: boolean,
    ) => Promise<unknown>;
  };
  return {
    macUpdateConfig: (config) => {
      const appInfo = {
        version: "1.0.0-beta.1",
        channel: "beta",
        updaterCacheDirName: `${String(config.extraMetadata?.["name"])}-updater`,
      };
      const repositoryInfo = Promise.resolve({
        type: "github",
        user: "example",
        project: "example",
      });
      return getAppUpdatePublishConfiguration(
        {
          info: { repositoryInfo, config, appInfo },
          appInfo,
          platform: Platform.MAC,
          config,
          platformSpecificBuildOptions: config.mac,
          expandMacro: (value: string) => value,
        },
        null,
        Arch.arm64,
        false,
      );
    },
    getConfig: configMod.getConfig,
    validateConfiguration: configMod.validateConfiguration,
    getFileMatchers: matcherMod.getFileMatchers,
    resolveFunction: resolveMod.resolveFunction,
    createTransformer: transformerMod.createTransformer,
  };
};

const decodeJsonObject = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const encodeJsonObject = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

describe("AppIdentity", () => {
  it("keeps standard identity defaults untouched and separates every macOS Beta slot from Alpha", () => {
    assert.deepStrictEqual(STANDARD_IDENTITY, {
      variant: "standard",
      appId: "io.lazurio.app",
      productName: "Lazurio App",
      displayName: "Lazurio App",
      dataFolder: "Lazurio App",
      packageName: "lazurio-app",
      updaterCacheDirName: "lazurio-app-updater",
      macLoginItemLabel: "io.lazurio.app.login",
      macUserDefaultsDomain: "io.lazurio.app",
    });

    assert.deepStrictEqual(MACOS_BETA_IDENTITY, {
      variant: "macos-beta",
      appId: "io.lazurio.app.beta",
      productName: "Lazurio App Beta",
      displayName: "Lazurio App (Beta)",
      dataFolder: "Lazurio App Beta",
      packageName: "lazurio-app-beta",
      updaterCacheDirName: "lazurio-app-beta-updater",
      macLoginItemLabel: "io.lazurio.app.beta.login",
      macUserDefaultsDomain: "io.lazurio.app.beta",
    });

    assert.notStrictEqual(MACOS_BETA_IDENTITY.appId, STANDARD_IDENTITY.appId);
    assert.notStrictEqual(MACOS_BETA_IDENTITY.productName, STANDARD_IDENTITY.productName);
    assert.notStrictEqual(MACOS_BETA_IDENTITY.displayName, STANDARD_IDENTITY.displayName);
    assert.notStrictEqual(MACOS_BETA_IDENTITY.dataFolder, STANDARD_IDENTITY.dataFolder);
    assert.notStrictEqual(MACOS_BETA_IDENTITY.packageName, STANDARD_IDENTITY.packageName);
    assert.notStrictEqual(
      MACOS_BETA_IDENTITY.updaterCacheDirName,
      STANDARD_IDENTITY.updaterCacheDirName,
    );
    assert.notStrictEqual(
      MACOS_BETA_IDENTITY.macLoginItemLabel,
      STANDARD_IDENTITY.macLoginItemLabel,
    );
    assert.notStrictEqual(
      MACOS_BETA_IDENTITY.macUserDefaultsDomain,
      STANDARD_IDENTITY.macUserDefaultsDomain,
    );
  });

  it("resolves standard builds unchanged across platforms without reading env or CLI", () => {
    const standardPkg = encodeJsonObject({
      name: "lazurio-app",
      productName: "Lazurio App",
      version: "1.0.0",
    });
    for (const platform of ["darwin", "win32", "linux"]) {
      assert.deepStrictEqual(
        resolveAppIdentity({ packageJson: standardPkg, platform, packaged: true }),
        Result.succeed(STANDARD_IDENTITY),
        platform,
      );
    }
    assert.deepStrictEqual(
      resolveAppIdentity({
        packageJson: encodeJsonObject({
          name: "@lazurio/app-desktop",
          productName: "Lazurio App",
          version: "0.0.0",
        }),
        platform: "darwin",
        packaged: false,
      }),
      Result.succeed(STANDARD_IDENTITY),
    );
    assert.deepStrictEqual(
      resolveAppIdentity({
        packageJson: encodeJsonObject({
          name: "lazurio-app",
          productName: "Lazurio App",
          lazurioIdentity: "standard",
        }),
        platform: "darwin",
        packaged: true,
      }),
      Result.succeed(STANDARD_IDENTITY),
    );
  });

  it("resolves macOS Beta only on darwin with matching packaged name and productName", () => {
    const betaPkg = encodeJsonObject({
      name: "lazurio-app-beta",
      productName: "Lazurio App Beta",
      version: "1.0.0",
      lazurioIdentity: "macos-beta",
    });
    assert.deepStrictEqual(
      resolveAppIdentity({ packageJson: betaPkg, platform: "darwin", packaged: true }),
      Result.succeed(MACOS_BETA_IDENTITY),
    );
  });

  it("fails closed on mismatched productName, wrong platform, missing fields, or corrupt JSON", () => {
    const betaPkg = encodeJsonObject({
      name: "lazurio-app-beta",
      productName: "Lazurio App Beta",
      lazurioIdentity: "macos-beta",
    });
    const invalidCases: ReadonlyArray<{
      readonly label: string;
      readonly packageJson: string;
      readonly platform: string;
      readonly packaged: boolean;
    }> = [
      { label: "beta on windows", packageJson: betaPkg, platform: "win32", packaged: true },
      { label: "beta on linux", packageJson: betaPkg, platform: "linux", packaged: true },
      {
        label: "beta with Alpha productName",
        packageJson: encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App",
          lazurioIdentity: "macos-beta",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "beta without productName",
        packageJson: encodeJsonObject({
          name: "lazurio-app-beta",
          lazurioIdentity: "macos-beta",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "beta with standard package name",
        packageJson: encodeJsonObject({
          name: "lazurio-app",
          productName: "Lazurio App Beta",
          lazurioIdentity: "macos-beta",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "standard with Beta productName",
        packageJson: encodeJsonObject({
          name: "lazurio-app",
          productName: "Lazurio App Beta",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "standard without productName",
        packageJson: encodeJsonObject({ name: "lazurio-app" }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "standard with mismatched package name",
        packageJson: encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App",
          lazurioIdentity: "standard",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "unknown identity value",
        packageJson: encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App Beta",
          lazurioIdentity: "beta",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "non-string identity value",
        packageJson: encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App Beta",
          lazurioIdentity: true,
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "beta when unpackaged",
        packageJson: betaPkg,
        platform: "darwin",
        packaged: false,
      },
      {
        label: "beta package name without identity field",
        packageJson: encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App Beta",
        }),
        platform: "darwin",
        packaged: true,
      },
      {
        label: "corrupt packaged package.json",
        packageJson: "{not-json",
        platform: "darwin",
        packaged: true,
      },
    ];

    for (const testCase of invalidCases) {
      const outcome = resolveAppIdentity(testCase);
      assert.isTrue(Result.isFailure(outcome), testCase.label);
      if (Result.isFailure(outcome)) {
        assert.instanceOf(outcome.failure, InvalidAppIdentityError, testCase.label);
      }
    }
  });

  it("sets userData and sessionData synchronously on startup or exits without touching paths", () => {
    const betaPaths: Array<readonly [string, string]> = [];
    const betaExits: Array<number> = [];
    const betaErrors: Array<string> = [];
    const betaResult = applyStartupIdentity({
      appPath: "/Applications/Lazurio App Beta.app/Contents/Resources/app.asar",
      appDataPath: "/Users/example/Library/Application Support",
      packaged: true,
      platform: "darwin",
      readPackageJson: () =>
        encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App Beta",
          lazurioIdentity: "macos-beta",
        }),
      joinPath: (...segments) => segments.join("/"),
      setPath: (name, value) => betaPaths.push([name, value]),
      writeError: (message) => betaErrors.push(message),
      exit: (code) => betaExits.push(code),
    });
    assert.isTrue(Option.isSome(betaResult));
    if (Option.isSome(betaResult)) {
      assert.deepStrictEqual(betaResult.value.identity, MACOS_BETA_IDENTITY);
    }
    assert.deepStrictEqual(betaPaths, [
      ["userData", "/Users/example/Library/Application Support/Lazurio App Beta"],
      ["sessionData", "/Users/example/Library/Application Support/Lazurio App Beta"],
    ]);
    assert.deepStrictEqual(betaExits, []);
    assert.deepStrictEqual(betaErrors, []);

    const invalidPaths: Array<readonly [string, string]> = [];
    const invalidExits: Array<number> = [];
    const invalidErrors: Array<string> = [];
    const invalidResult = applyStartupIdentity({
      appPath: "/Applications/Lazurio App Beta.app/Contents/Resources/app.asar",
      appDataPath: "/Users/example/Library/Application Support",
      packaged: true,
      platform: "darwin",
      readPackageJson: () =>
        encodeJsonObject({
          name: "lazurio-app-beta",
          productName: "Lazurio App",
          lazurioIdentity: "macos-beta",
        }),
      joinPath: (...segments) => segments.join("/"),
      setPath: (name, value) => invalidPaths.push([name, value]),
      writeError: (message) => invalidErrors.push(message),
      exit: (code) => invalidExits.push(code),
    });
    assert.isTrue(Option.isNone(invalidResult));
    assert.deepStrictEqual(invalidPaths, []);
    assert.deepStrictEqual(invalidExits, [1]);
    assert.lengthOf(invalidErrors, 1);
  });

  it("keeps macOS Beta updates unconditionally inactive without mislabeling a signed bundle as unsigned", () => {
    const unsignedBetaPkg = encodeJsonObject({
      name: "lazurio-app-beta",
      productName: "Lazurio App Beta",
      lazurioIdentity: "macos-beta",
    });
    const signedBetaPkg = encodeJsonObject({
      name: "lazurio-app-beta",
      productName: "Lazurio App Beta",
      lazurioIdentity: "macos-beta",
      macSelfUpdate: true,
    });
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: MACOS_BETA_IDENTITY,
        platform: "darwin",
        packageJson: unsignedBetaPkg,
        appImage: Option.none(),
      }),
      {
        unsupported: Option.some("macos-unsigned"),
        disabled: true,
        channelLocked: true,
        allowPublicFeed: false,
      },
    );
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: MACOS_BETA_IDENTITY,
        platform: "darwin",
        packageJson: signedBetaPkg,
        appImage: Option.none(),
      }),
      {
        unsupported: Option.none(),
        disabled: true,
        channelLocked: true,
        allowPublicFeed: false,
      },
    );

    // Standard platform defaults remain untouched.
    const unsignedStandard = encodeJsonObject({
      name: "lazurio-app",
      productName: "Lazurio App",
    });
    const signedStandard = encodeJsonObject({
      name: "lazurio-app",
      productName: "Lazurio App",
      macSelfUpdate: true,
    });
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: STANDARD_IDENTITY,
        platform: "darwin",
        packageJson: unsignedStandard,
        appImage: Option.none(),
      }),
      {
        unsupported: Option.some("macos-unsigned"),
        disabled: false,
        channelLocked: false,
        allowPublicFeed: true,
      },
    );
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: STANDARD_IDENTITY,
        platform: "darwin",
        packageJson: signedStandard,
        appImage: Option.none(),
      }),
      {
        unsupported: Option.none(),
        disabled: false,
        channelLocked: false,
        allowPublicFeed: true,
      },
    );
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: STANDARD_IDENTITY,
        platform: "win32",
        packageJson: unsignedStandard,
        appImage: Option.none(),
      }),
      {
        unsupported: Option.none(),
        disabled: false,
        channelLocked: false,
        allowPublicFeed: true,
      },
    );
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: STANDARD_IDENTITY,
        platform: "linux",
        packageJson: unsignedStandard,
        appImage: Option.none(),
      }),
      {
        unsupported: Option.some("linux-not-appimage"),
        disabled: false,
        channelLocked: false,
        allowPublicFeed: true,
      },
    );
    assert.deepStrictEqual(
      selfUpdateBoundary({
        identity: STANDARD_IDENTITY,
        platform: "linux",
        packageJson: unsignedStandard,
        appImage: Option.some("/opt/Lazurio.AppImage"),
      }),
      {
        unsupported: Option.none(),
        disabled: false,
        channelLocked: false,
        allowPublicFeed: true,
      },
    );
  });

  it.effect(
    "validates effective electron-builder configs and real package.json transforms for standard and Beta",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* desktopRoot;
        const builder = loadAppBuilderLib();
        const packageJsonPath = path.join(root, "package.json");

        const base = yield* Effect.promise(() =>
          builder.getConfig(root, "electron-builder.yml", null),
        );
        const beta = yield* Effect.promise(() =>
          builder.getConfig(root, "electron-builder.beta.yml", null),
        );
        yield* Effect.promise(() => builder.validateConfiguration(base, new Map()));
        yield* Effect.promise(() => builder.validateConfiguration(beta, new Map()));

        // The macOS ZIP/DMG hook resolves app-update.yml even with --publish never.
        assert.deepStrictEqual(yield* Effect.promise(() => builder.macUpdateConfig(base)), {
          provider: "github",
          owner: "Lazurio",
          repo: "lazurio-app-v2",
          updaterCacheDirName: STANDARD_IDENTITY.updaterCacheDirName,
        });
        assert.isNull(yield* Effect.promise(() => builder.macUpdateConfig(beta)));

        // Real electron-builder package.json transform for standard and Beta.
        const baseTransformedRaw = yield* Effect.promise(async () =>
          builder.createTransformer(root, base, base.extraMetadata, null)(packageJsonPath),
        );
        const betaTransformedRaw = yield* Effect.promise(async () =>
          builder.createTransformer(root, beta, beta.extraMetadata, null)(packageJsonPath),
        );
        assert.isString(baseTransformedRaw);
        assert.isString(betaTransformedRaw);
        const baseTransformed = String(baseTransformedRaw);
        const betaTransformed = String(betaTransformedRaw);

        const basePkg = decodeJsonObject(baseTransformed);
        assert.strictEqual(basePkg["name"], STANDARD_IDENTITY.packageName);
        assert.strictEqual(basePkg["productName"], STANDARD_IDENTITY.productName);
        assert.isUndefined(basePkg["lazurioIdentity"]);
        assert.deepStrictEqual(
          resolveAppIdentity({ packageJson: baseTransformed, platform: "darwin", packaged: true }),
          Result.succeed(STANDARD_IDENTITY),
        );

        const betaPkg = decodeJsonObject(betaTransformed);
        assert.strictEqual(betaPkg["name"], MACOS_BETA_IDENTITY.packageName);
        assert.strictEqual(betaPkg["productName"], MACOS_BETA_IDENTITY.productName);
        assert.strictEqual(betaPkg["lazurioIdentity"], "macos-beta");
        assert.deepStrictEqual(
          resolveAppIdentity({ packageJson: betaTransformed, platform: "darwin", packaged: true }),
          Result.succeed(MACOS_BETA_IDENTITY),
        );
        assert.isTrue(
          Result.isFailure(
            resolveAppIdentity({ packageJson: betaTransformed, platform: "win32", packaged: true }),
          ),
        );

        // Regress the missing-productName bug: Beta transformed with Alpha's productName must fail closed.
        const brokenBetaTransformed = encodeJsonObject({
          ...betaPkg,
          productName: STANDARD_IDENTITY.productName,
        });
        assert.isTrue(
          Result.isFailure(
            resolveAppIdentity({
              packageJson: brokenBetaTransformed,
              platform: "darwin",
              packaged: true,
            }),
          ),
        );

        // Base configuration stays completely untouched.
        assert.strictEqual(base.appId, STANDARD_IDENTITY.appId);
        assert.strictEqual(base.productName, STANDARD_IDENTITY.productName);
        assert.deepStrictEqual(base.extraMetadata, { name: STANDARD_IDENTITY.packageName });
        assert.deepStrictEqual(base.publish, {
          provider: "github",
          owner: "Lazurio",
          repo: "lazurio-app-v2",
        });

        // Beta effective configuration separates identity, cache, icon lookup, and disables public publish.
        assert.strictEqual(beta.appId, MACOS_BETA_IDENTITY.appId);
        assert.strictEqual(beta.productName, MACOS_BETA_IDENTITY.productName);
        assert.deepStrictEqual(beta.extraMetadata, {
          name: MACOS_BETA_IDENTITY.packageName,
          productName: MACOS_BETA_IDENTITY.productName,
          lazurioIdentity: "macos-beta",
        });
        assert.strictEqual(
          `${String(beta.extraMetadata?.["name"])}-updater`,
          MACOS_BETA_IDENTITY.updaterCacheDirName,
        );
        assert.notStrictEqual(
          `${String(beta.extraMetadata?.["name"])}-updater`,
          STANDARD_IDENTITY.updaterCacheDirName,
        );
        assert.isNull(beta.publish);
        assert.strictEqual(beta.directories?.buildResources, "build/beta");
        assert.strictEqual(beta.mac?.icon, BETA_ICON_PATH);
        assert.strictEqual(beta.mac?.entitlements, "build/entitlements.mac.plist");
        assert.strictEqual(beta.mac?.entitlementsInherit, "build/entitlements.mac.inherit.plist");
        assert.strictEqual(beta.mac?.hardenedRuntime, true);
        assert.deepStrictEqual(beta.electronFuses, base.electronFuses);
        assert.strictEqual(
          beta.mac?.extendInfo?.["CFBundleDisplayName"],
          MACOS_BETA_IDENTITY.displayName,
        );
        assert.strictEqual(
          beta.mac?.artifactName,
          "Lazurio-App-Beta-${version}-${arch}-mac.${ext}",
        );
        assert.strictEqual(beta.dmg?.artifactName, "Lazurio-App-Beta-${version}-${arch}.${ext}");

        // Only Beta's Czech InfoPlist.strings is packaged — Alpha's build/cs.lproj is not inherited.
        const matchers = builder.getFileMatchers(beta, "extraResources", "/virtual-resources", {
          macroExpander: (value) => value,
          customBuildOptions: beta.mac,
          globalOutDir: "/virtual-resources",
          defaultSrc: root,
        });
        const infoPlists = matchers
          .filter((entry) => entry.to.endsWith("InfoPlist.strings"))
          .map(({ from, to }) => ({ from, to }));
        assert.deepStrictEqual(infoPlists, [
          {
            from: path.join(root, "build", "beta", "cs.lproj", "InfoPlist.strings"),
            to: "/virtual-resources/cs.lproj/InfoPlist.strings",
          },
        ]);

        const czechStrings = yield* fs.readFileString(
          path.join(root, "build", "beta", "cs.lproj", "InfoPlist.strings"),
        );
        assert.include(czechStrings, '"NSMicrophoneUsageDescription" = "Lazurio App (Beta)');
        assert.include(czechStrings, '"NSAppleEventsUsageDescription" = "Lazurio App (Beta)');

        // main.ts resolves identity synchronously at top level before NodeRuntime.runMain, lock, and ready.
        const mainSource = yield* fs.readFileString(path.join(root, "src", "main", "main.ts"));
        const sandboxIndex = mainSource.indexOf("Electron.app.enableSandbox();");
        const startupIndex = mainSource.indexOf("AppIdentity.applyStartupIdentity(");
        const lockIndex = mainSource.indexOf("Electron.app.requestSingleInstanceLock()");
        const readyIndex = mainSource.indexOf("Electron.app.whenReady()");
        const runMainIndex = mainSource.indexOf("NodeRuntime.runMain(");
        assert.isAbove(sandboxIndex, -1);
        assert.isAbove(startupIndex, sandboxIndex);
        assert.isAbove(lockIndex, startupIndex);
        assert.isAbove(readyIndex, lockIndex);
        assert.isAbove(runMainIndex, startupIndex);
        assert.notInclude(
          mainSource,
          'readFileString(path.join(Electron.app.getAppPath(), "package.json"))',
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the Beta icon untracked and ignored whether or not it exists locally", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* desktopRoot;
      const tracked = yield* spawner.exitCode(
        ChildProcess.make("git", ["ls-files", "--error-unmatch", "--", BETA_ICON_PATH], {
          cwd: root,
        }),
      );
      assert.strictEqual(Number(tracked), 1, "the Beta icon must be absent from the Git index");
      const ignored = yield* spawner.exitCode(
        ChildProcess.make("git", ["check-ignore", "-q", "--", BETA_ICON_PATH], { cwd: root }),
      );
      assert.strictEqual(Number(ignored), 0, "Git must ignore the local Beta icon");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a recompressed copy through the configured Beta beforePack hook", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* desktopRoot;
      const builder = loadAppBuilderLib();
      const config = yield* Effect.promise(() =>
        builder.getConfig(root, "electron-builder.beta.yml", null),
      );
      const hook = yield* Effect.promise(() =>
        builder.resolveFunction(undefined, config.beforePack, "beforePack", root),
      );
      if (typeof hook !== "function") return assert.fail("missing beforePack hook");
      const projectDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(projectDir, "build", "beta"), { recursive: true });
      const beta = path.join(projectDir, BETA_ICON_PATH);
      const rows = iconRows(255);
      const original = syntheticPng(rows, 1);
      const reexport = syntheticPng(rows, 9);
      assert.isFalse(original.equals(reexport));
      yield* fs.writeFile(path.join(projectDir, "build", "icon.png"), original);
      yield* fs.writeFile(beta, syntheticPng(iconRows(128)));
      yield* Effect.promise(() => hook({ packager: { projectDir } }));
      yield* fs.writeFile(beta, reexport);
      const result = yield* Effect.result(
        Effect.tryPromise({
          try: () => hook({ packager: { projectDir } }),
          catch: (error) => String(error),
        }),
      );
      if (Result.isSuccess(result)) return assert.fail("beforePack accepted recompressed pixels");
      assert.include(result.failure, "pixels must differ");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed on missing, identical or malformed icon inputs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(tempDir, "build", "beta"), { recursive: true });
      const alpha = path.join(tempDir, "build", "icon.png");
      const beta = path.join(tempDir, BETA_ICON_PATH);
      const original = syntheticPng(iconRows(255));
      yield* fs.writeFile(alpha, original);
      assert.instanceOf(yield* Effect.flip(verifyBetaIcon(tempDir)), BetaIconRequirementError);

      const rows = iconRows(128);
      const valid = syntheticPng(rows);
      // Sub filtering encodes each pixel after the first as a delta of zero.
      const filtered = iconRows(0);
      for (let y = 0; y < 1024; y++) filtered.set([1, 255, 255, 255, 255], y * 4097);
      const badCrc = Buffer.from(valid);
      badCrc.writeUInt32BE(0, 29);
      const badFilter = Buffer.from(rows);
      badFilter[0] = 5;
      for (const [label, bytes] of [
        ["identical", original],
        ["same pixels with Sub filtering", syntheticPng(filtered)],
        ["not PNG", Buffer.from("not PNG")],
        ["signature only", valid.subarray(0, 8)],
        ["missing IEND", valid.subarray(0, -12)],
        ["bad CRC", badCrc],
        ["invalid filter", syntheticPng(badFilter)],
        ["short scanline", syntheticPng(rows.subarray(0, -1))],
        ["excess output", syntheticPng(Buffer.concat([rows, Buffer.of(0)]))],
        ["wrong dimensions", syntheticPng(rows, 9, 1023)],
        [
          "oversized file",
          Buffer.concat([
            valid.subarray(0, -12),
            pngChunk("teSt", Buffer.alloc(8 * 1024 * 1024)),
            valid.subarray(-12),
          ]),
        ],
      ] as const) {
        yield* fs.writeFile(beta, bytes);
        const outcome = yield* Effect.result(verifyBetaIcon(tempDir));
        assert.isTrue(Result.isFailure(outcome), label);
        if (Result.isFailure(outcome)) assert.instanceOf(outcome.failure, BetaIconRequirementError);
      }
      yield* fs.writeFile(beta, valid);
      yield* fs.writeFile(alpha, badCrc);
      assert.instanceOf(yield* Effect.flip(verifyBetaIcon(tempDir)), BetaIconRequirementError);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
