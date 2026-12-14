import * as NodeModule from "node:module";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import {
  BETA_ICON_PATH,
  BetaIconRequirementError,
  verifyBetaIcon,
} from "../../scripts/require-beta-icon.ts";
import {
  InvalidAppIdentityError,
  MACOS_BETA_IDENTITY,
  resolveAppIdentity,
  STANDARD_IDENTITY,
} from "./AppIdentity.ts";

const desktopRoot = Effect.map(Path.Path, (path) => path.resolve(import.meta.dirname, "..", ".."));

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

interface AppBuilderLib {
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
  ) => Promise<unknown>;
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
  return {
    getConfig: configMod.getConfig,
    validateConfiguration: configMod.validateConfiguration,
    getFileMatchers: matcherMod.getFileMatchers,
    resolveFunction: resolveMod.resolveFunction,
  };
};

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

  it.effect("resolves standard builds unchanged across platforms without reading env or CLI", () =>
    Effect.gen(function* () {
      const standardPkg = JSON.stringify({ name: "lazurio-app", version: "1.0.0" });
      for (const platform of ["darwin", "win32", "linux"]) {
        assert.deepStrictEqual(
          yield* resolveAppIdentity({ packageJson: standardPkg, platform, packaged: true }),
          STANDARD_IDENTITY,
          platform,
        );
      }
      assert.deepStrictEqual(
        yield* resolveAppIdentity({
          packageJson: JSON.stringify({ name: "@lazurio/app-desktop", version: "0.0.0" }),
          platform: "darwin",
          packaged: false,
        }),
        STANDARD_IDENTITY,
      );
      assert.deepStrictEqual(
        yield* resolveAppIdentity({
          packageJson: JSON.stringify({ name: "lazurio-app", lazurioIdentity: "standard" }),
          platform: "darwin",
          packaged: true,
        }),
        STANDARD_IDENTITY,
      );
    }),
  );

  it.effect("resolves macOS Beta only on darwin with matching packaged metadata", () =>
    Effect.gen(function* () {
      const betaPkg = JSON.stringify({
        name: "lazurio-app-beta",
        version: "1.0.0",
        lazurioIdentity: "macos-beta",
      });
      assert.deepStrictEqual(
        yield* resolveAppIdentity({ packageJson: betaPkg, platform: "darwin", packaged: true }),
        MACOS_BETA_IDENTITY,
      );
    }),
  );

  it.effect("fails closed instead of falling back to the shared Alpha data folder", () =>
    Effect.gen(function* () {
      const betaPkg = JSON.stringify({
        name: "lazurio-app-beta",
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
          label: "beta with standard package name",
          packageJson: JSON.stringify({ name: "lazurio-app", lazurioIdentity: "macos-beta" }),
          platform: "darwin",
          packaged: true,
        },
        {
          label: "beta without package name",
          packageJson: JSON.stringify({ lazurioIdentity: "macos-beta" }),
          platform: "darwin",
          packaged: true,
        },
        {
          label: "standard with mismatched package name",
          packageJson: JSON.stringify({ name: "lazurio-app-beta", lazurioIdentity: "standard" }),
          platform: "darwin",
          packaged: true,
        },
        {
          label: "unknown identity value",
          packageJson: JSON.stringify({ name: "lazurio-app-beta", lazurioIdentity: "beta" }),
          platform: "darwin",
          packaged: true,
        },
        {
          label: "non-string identity value",
          packageJson: JSON.stringify({ name: "lazurio-app-beta", lazurioIdentity: true }),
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
          packageJson: JSON.stringify({ name: "lazurio-app-beta" }),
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
        const outcome = yield* Effect.result(resolveAppIdentity(testCase));
        assert.isTrue(Result.isFailure(outcome), testCase.label);
        if (Result.isFailure(outcome)) {
          assert.instanceOf(outcome.failure, InvalidAppIdentityError, testCase.label);
        }
      }
    }),
  );

  it.effect(
    "validates effective electron-builder.beta.yml without public publish, duplicate cs.lproj, or shared cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* desktopRoot;
        const builder = loadAppBuilderLib();

        const base = yield* Effect.promise(() =>
          builder.getConfig(root, "electron-builder.yml", null),
        );
        const beta = yield* Effect.promise(() =>
          builder.getConfig(root, "electron-builder.beta.yml", null),
        );
        yield* Effect.promise(() => builder.validateConfiguration(base, new Map()));
        yield* Effect.promise(() => builder.validateConfiguration(beta, new Map()));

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
        assert.deepStrictEqual(beta.publish, []);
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

        // beforePack resolves cleanly to the Beta icon gate function.
        const resolvedHook = yield* Effect.promise(() =>
          builder.resolveFunction(undefined, beta.beforePack, "beforePack", root),
        );
        assert.strictEqual(typeof resolvedHook, "function");

        const czechStrings = yield* fs.readFileString(
          path.join(root, "build", "beta", "cs.lproj", "InfoPlist.strings"),
        );
        assert.include(czechStrings, '"NSMicrophoneUsageDescription" = "Lazurio App (Beta)');
        assert.include(czechStrings, '"NSAppleEventsUsageDescription" = "Lazurio App (Beta)');

        // main.ts resolves identity before setPath("userData") and before requestSingleInstanceLock().
        const mainSource = yield* fs.readFileString(path.join(root, "src", "main", "main.ts"));
        const programStart = mainSource.indexOf("const program =");
        assert.isAbove(programStart, -1);
        const programSource = mainSource.slice(programStart);
        const resolveIndex = programSource.indexOf("AppIdentity.resolveAppIdentity");
        const setUserDataIndex = programSource.indexOf('Electron.app.setPath("userData"');
        const singleInstanceIndex = programSource.indexOf(
          "Electron.app.requestSingleInstanceLock()",
        );
        assert.isAbove(resolveIndex, -1);
        assert.isAbove(setUserDataIndex, resolveIndex);
        assert.isAbove(singleInstanceIndex, setUserDataIndex);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "requires a distinct local Beta icon before real packaging without committing one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* desktopRoot;

        // No private Beta icon asset is committed in the repository, so real packaging fails closed.
        assert.isFalse(yield* fs.exists(path.join(root, "build", "beta", "icon.png")));
        const repoOutcome = yield* Effect.result(verifyBetaIcon(root));
        assert.isTrue(Result.isFailure(repoOutcome));
        if (Result.isFailure(repoOutcome)) {
          assert.instanceOf(repoOutcome.failure, BetaIconRequirementError);
        }

        const tempDir = yield* fs.makeTempDirectoryScoped();
        const alphaPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
        const betaPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
        yield* fs.makeDirectory(path.join(tempDir, "build", "beta"), { recursive: true });
        yield* fs.writeFile(path.join(tempDir, "build", "icon.png"), alphaPng);

        // Missing Beta icon fails.
        assert.isTrue(Result.isFailure(yield* Effect.result(verifyBetaIcon(tempDir))));

        // Non-PNG fails.
        yield* fs.writeFileString(path.join(tempDir, "build", "beta", "icon.png"), "not-a-png");
        assert.isTrue(Result.isFailure(yield* Effect.result(verifyBetaIcon(tempDir))));

        // Identical copy of Alpha's icon fails.
        yield* fs.writeFile(path.join(tempDir, "build", "beta", "icon.png"), alphaPng);
        assert.isTrue(Result.isFailure(yield* Effect.result(verifyBetaIcon(tempDir))));

        // Distinct valid PNG succeeds.
        yield* fs.writeFile(path.join(tempDir, "build", "beta", "icon.png"), betaPng);
        assert.isTrue(Result.isSuccess(yield* Effect.result(verifyBetaIcon(tempDir))));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
