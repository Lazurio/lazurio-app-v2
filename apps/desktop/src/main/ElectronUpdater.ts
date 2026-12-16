import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";
import { autoUpdater, BaseUpdater } from "electron-updater";

import type { makeBetaUpdateSession, Preparation } from "./BetaUpdateSession.ts";
import { startInstaller } from "./UpdateInstall.ts";

// electron-updater's autoUpdater as an Effect service, so that the updater (Updates.ts) runs against
// a fake in its tests. The shape follows the fork's ElectronUpdater (Lazurio/t3code,
// apps/desktop/src/electron/ElectronUpdater.ts, MIT), reduced to what Lazurio App uses.

export class ElectronUpdaterError extends Schema.TaggedError<ElectronUpdaterError>()(
  "ElectronUpdaterError",
  {
    operation: Schema.Literals(["check", "download", "install"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `electron-updater failed to ${this.operation}`;
  }
}

// The events Updates.ts listens to. Every argument is unknown until Schema decodes it.
export type UpdaterEvent =
  | "update-available"
  | "update-not-available"
  | "update-downloaded"
  | "error";

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterError>;
    // Starts the downloaded update's installer, and fails when it did not start.
    readonly install: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterError>;
    // Only an injected Mac session can bind a request to a specific prepared file.
    readonly macPreparation?: {
      // When present, only this session checks and downloads. Raw offer events are provisional.
      readonly check?: ReturnType<typeof makeBetaUpdateSession>["check"];
      readonly current: () => Preparation | undefined;
      readonly isPrepared: (expected: Preparation) => boolean;
      readonly usePrepared: (
        expected: Preparation,
        use: Effect.Effect<void, ElectronUpdaterError>,
      ) => Effect.Effect<void, ElectronUpdaterError | { readonly _tag: "BetaUpdateCheckError" }>;
    };
    // Quits the app for the installer that install started; `relaunch` starts the new version after
    // it, which on a Mac Squirrel does (on Windows the installer's run-after, given to install).
    readonly quitForUpdate: (options: {
      readonly relaunch: boolean;
    }) => Effect.Effect<void, ElectronUpdaterError>;
    // Listens for as long as the scope lives.
    readonly on: (
      event: UpdaterEvent,
      listener: (value: unknown) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@lazurio/app-desktop/main/ElectronUpdater") {}

// The updater's settings for a channel, the same in the app (Updates.ts) and at a start that
// installs (StartInstall.ts). Its channel setter turns allowDowngrade on, so that goes off after it.
export const applyChannel = Effect.fn("ElectronUpdater.applyChannel")(function* (
  updater: ElectronUpdater["Service"],
  channel: string,
) {
  yield* updater.setChannel(channel);
  yield* updater.setAllowPrerelease(channel === "nightly");
  yield* updater.setAllowDowngrade(false);
  yield* updater.setFullChangelog(channel === "nightly");
});

const make = ElectronUpdater.of({
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function* (channel: string) {
    yield* Effect.sync(() => {
      autoUpdater.channel = channel;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function* (value: boolean) {
    yield* Effect.sync(() => {
      autoUpdater.allowPrerelease = value;
    });
  }),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function* (value: boolean) {
    yield* Effect.sync(() => {
      autoUpdater.allowDowngrade = value;
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function* (value: boolean) {
    yield* Effect.sync(() => {
      autoUpdater.fullChangelog = value;
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function* (value: boolean) {
    yield* Effect.sync(() => {
      autoUpdater.autoDownload = value;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function* (
    value: boolean,
  ) {
    yield* Effect.sync(() => {
      autoUpdater.autoInstallOnAppQuit = value;
    });
  }),
  checkForUpdates: Effect.tryPromise({
    try: () => autoUpdater.checkForUpdates(),
    catch: (cause) => new ElectronUpdaterError({ operation: "check", cause }),
  }).pipe(Effect.asVoid),
  downloadUpdate: Effect.tryPromise({
    try: () => autoUpdater.downloadUpdate(),
    catch: (cause) => new ElectronUpdaterError({ operation: "download", cause }),
  }).pipe(Effect.asVoid),
  // NSIS and AppImage (BaseUpdater): install says whether the installer started, and the app
  // quits as electron-updater's quitAndInstall does, only after a start (UpdateInstall.ts).
  // Squirrel.Mac, once the app is signed, installs and quits in its quitAndInstall.
  install: Effect.fn("ElectronUpdater.install")(function* (options: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }) {
    if (!(autoUpdater instanceof BaseUpdater)) return;
    yield* startInstaller(autoUpdater, options).pipe(
      Effect.mapError((cause) => new ElectronUpdaterError({ operation: "install", cause })),
    );
  }),
  // On a Mac quitAndInstall ignores its arguments: autoRunAppAfterInstall decides whether Squirrel
  // installs and starts the app again, or the app only quits and Squirrel installs then
  // (electron-updater 6.8.9, MacUpdater.handleUpdateDownloaded).
  quitForUpdate: Effect.fn("ElectronUpdater.quitForUpdate")(function* (options: {
    readonly relaunch: boolean;
  }) {
    yield* Effect.try({
      try: () => {
        if (autoUpdater instanceof BaseUpdater) {
          Electron.autoUpdater.emit("before-quit-for-update");
          Electron.app.quit();
        } else {
          autoUpdater.autoRunAppAfterInstall = options.relaunch;
          autoUpdater.quitAndInstall(true, options.relaunch);
        }
      },
      catch: (cause) => new ElectronUpdaterError({ operation: "install", cause }),
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function* (
    event: UpdaterEvent,
    listener: (value: unknown) => void,
  ) {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        autoUpdater.on(event, listener);
      }),
      () =>
        Effect.sync(() => {
          autoUpdater.off(event, listener);
        }),
    );
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
