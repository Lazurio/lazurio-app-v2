import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { AppUpdater } from "electron-updater";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import {
  parseUpdateInfo,
  type ProviderRuntimeOptions,
} from "electron-updater/out/providers/Provider.js";

import { MACOS_BETA_IDENTITY, selfUpdateBoundary } from "./AppIdentity.ts";
import { makeBetaUpdateSession, type Preparation } from "./BetaUpdateSession.ts";
import { DeviceActivity, type DeviceActivityShape } from "./DeviceActivity.ts";
import { ElectronUpdater, ElectronUpdaterError, type UpdaterEvent } from "./ElectronUpdater.ts";
import {
  failureState,
  make,
  quitDecision,
  type Updates,
  type UpdatesOptions,
  type UpdateState,
} from "./Updates.ts";

// A fake electron-updater that records every call in order and lets a test emit its events.
const fakeUpdater = (
  options: { readonly failInstall?: boolean; readonly checkGate?: Deferred.Deferred<void> } = {},
) => {
  const calls: Array<string> = [];
  const listeners = new Map<UpdaterEvent, (value: unknown) => void>();
  const record = (call: string) =>
    Effect.sync(() => {
      calls.push(call);
    });
  const service = ElectronUpdater.of({
    setChannel: (channel) => record(`channel ${channel}`),
    setAllowPrerelease: (value) => record(`allowPrerelease ${value}`),
    setAllowDowngrade: (value) => record(`allowDowngrade ${value}`),
    setFullChangelog: (value) => record(`fullChangelog ${value}`),
    setAutoDownload: (value) => record(`autoDownload ${value}`),
    setAutoInstallOnAppQuit: (value) => record(`autoInstallOnAppQuit ${value}`),
    checkForUpdates: record("check").pipe(
      Effect.andThen(
        options.checkGate === undefined ? Effect.void : Deferred.await(options.checkGate),
      ),
    ),
    downloadUpdate: record("download"),
    install: ({ isSilent, isForceRunAfter }) =>
      record(`install silent=${isSilent} runAfter=${isForceRunAfter}`).pipe(
        Effect.andThen(
          options.failInstall === true
            ? Effect.fail(new ElectronUpdaterError({ operation: "install", cause: "broken" }))
            : Effect.void,
        ),
      ),
    quitForUpdate: ({ relaunch }) => record(`quitForUpdate relaunch=${relaunch}`),
    on: (event, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          listeners.set(event, listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(event);
          }),
      ),
  });
  const emit = (event: UpdaterEvent, value?: unknown) =>
    Effect.sync(() => {
      listeners.get(event)?.(value);
    });
  return { calls, service, emit };
};

// The Device's activity, busy or idle as a test sets it, recording when the computer is held.
const fakeActivity = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<boolean>();
  const state = { idle: true, held: false, confirmed: true, reachable: true };
  const activity: DeviceActivityShape = {
    isIdle: Effect.sync(() => state.idle),
    idleChanges: Stream.fromPubSub(changes),
    holdForUpdate: Effect.suspend(() =>
      state.idle
        ? Effect.acquireRelease(
            Effect.sync(() => {
              state.held = true;
            }),
            () =>
              Effect.sync(() => {
                state.held = false;
              }),
          ).pipe(Effect.as(true))
        : Effect.succeed(false),
    ),
    confirmStopped: Effect.sync(() => state.confirmed),
    reachable: Effect.sync(() => state.reachable),
  };
  const setIdle = (idle: boolean) =>
    Effect.sync(() => {
      state.idle = idle;
    }).pipe(Effect.andThen(PubSub.publish(changes, idle)));
  return { activity, state, setIdle };
});

const waitFor = (updates: Updates, phase: UpdateState["phase"]) =>
  updates.changes.pipe(
    Stream.filter((status) => status.state.phase === phase),
    Stream.runHead,
  );

const withUpdates = <A, E>(
  setup: {
    readonly updater: ReturnType<typeof fakeUpdater>;
    readonly activity?: DeviceActivityShape;
    readonly options?: Partial<UpdatesOptions>;
    // The file system the updater gets, for a test that holds its writes.
    readonly fileSystem?: (real: FileSystem.FileSystem) => FileSystem.FileSystem;
  },
  run: (updates: Updates, settingsPath: string) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const settingsPath = (yield* Path.Path).join(directory, "updates.json");
    const updates = yield* make({
      appVersion: "0.1.0",
      packaged: true,
      unsupported: Option.none(),
      settingsPath,
      notInstalledPath: (yield* Path.Path).join(directory, "update-not-installed.json"),
      stopHelpers: Effect.void,
      restartHelpers: Effect.void,
      ...setup.options,
    }).pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        setup.fileSystem === undefined ? fileSystem : setup.fileSystem(fileSystem),
      ),
      Effect.provideService(ElectronUpdater, setup.updater.service),
      setup.activity === undefined
        ? (effect) => effect
        : Effect.provideService(DeviceActivity, setup.activity),
    );
    return yield* run(updates, settingsPath);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Updates", () => {
  it.effect("does nothing in an unpackaged app", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater, options: { packaged: false } }, (updates) =>
      Effect.gen(function* () {
        yield* updates.check;
        assert.deepStrictEqual(updater.calls, []);
        assert.strictEqual(updates.current().state.phase, "off");
      }),
    );
  });

  it.effect("does nothing on a system that cannot update the app by itself", () => {
    const updater = fakeUpdater();
    return withUpdates(
      { updater, options: { unsupported: Option.some("macos-unsigned") } },
      (updates) =>
        Effect.gen(function* () {
          yield* updates.check;
          yield* updates.setChannel("nightly");
          assert.deepStrictEqual(updater.calls, []);
          assert.deepStrictEqual(updates.current(), {
            channel: "nightly",
            state: { phase: "off", reason: "macos-unsigned" },
          });
        }),
    );
  });

  it.effect("sets its channel and turns downgrades off after it", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater }, () =>
      Effect.sync(() => {
        // electron-updater's channel setter turns allowDowngrade on.
        assert.deepStrictEqual(updater.calls, [
          "autoDownload false",
          "autoInstallOnAppQuit false",
          "channel latest",
          "allowPrerelease false",
          "allowDowngrade false",
          "fullChangelog false",
        ]);
      }),
    );
  });

  it.effect("says a channel without a release only when its feed confirms none", () => {
    const updater = fakeUpdater();
    // What the channel's feed answers (ReleaseFeed): none confirmed, unknown, or a release.
    let answer = Option.some(false);
    const asked: Array<string> = [];
    const channelHasRelease = (channel: "latest" | "nightly") =>
      Effect.sync(() => {
        asked.push(channel);
        return answer;
      });
    // electron-updater 6.8.9's GitHub provider wraps every failure to find the latest release,
    // an absent one and a network failure alike, in one error.
    const wrapped = (detail: string) =>
      Object.assign(new Error(`Cannot parse releases feed: ${detail}`), {
        code: "ERR_UPDATER_INVALID_RELEASE_FEED",
      });
    return withUpdates({ updater, options: { channelHasRelease } }, (updates) =>
      Effect.gen(function* () {
        yield* updater.emit("error", wrapped("Unable to find latest version on GitHub: 404"));
        const none = yield* waitFor(updates, "no-release");
        assert.deepStrictEqual(none._tag === "Some" ? none.value.state : undefined, {
          phase: "no-release",
        });
        assert.deepStrictEqual(asked, ["latest"]);
        // A channel without a release is checked again later, like an idle one.
        yield* updates.check;
        assert.include(updater.calls, "check");
        // GitHub does not answer: the same error is a failure.
        answer = Option.none();
        yield* updater.emit("error", wrapped("net::ERR_INTERNET_DISCONNECTED"));
        const failed = yield* waitFor(updates, "failed");
        assert.deepStrictEqual(failed._tag === "Some" ? failed.value.state : undefined, {
          phase: "failed",
          problem: "Cannot parse releases feed: net::ERR_INTERNET_DISCONNECTED",
        });
      }),
    );
  });

  it.effect("drops the feed's late answer once the channel or the check has moved on", () => {
    const updater = fakeUpdater();
    // Each lookup waits until the test answers it.
    const pending: Array<Deferred.Deferred<Option.Option<boolean>>> = [];
    const channelHasRelease = () =>
      Effect.suspend(() => {
        const answer = Deferred.makeUnsafe<Option.Option<boolean>>();
        pending.push(answer);
        return Deferred.await(answer);
      });
    // The failure's fiber resumes after the answer and finishes before these yields return.
    const answer = (index: number) => {
      const lookup = pending[index];
      if (lookup === undefined) return Effect.die(`no lookup ${index}`);
      return Deferred.succeed(lookup, Option.some(false)).pipe(
        Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 20 })),
      );
    };
    return withUpdates({ updater, options: { channelHasRelease } }, (updates) =>
      Effect.gen(function* () {
        // A switch to Nightly before Stable's answer: the answer is Stable's, and is dropped.
        yield* updater.emit("error", new Error("feed failed"));
        yield* waitFor(updates, "failed");
        yield* updates.setChannel("nightly");
        const nightly = updates.current();
        yield* answer(0);
        assert.deepStrictEqual(updates.current(), nightly);

        // A newer check finds an update before the old answer comes: the download stays.
        yield* updater.emit("error", new Error("feed failed"));
        yield* waitFor(updates, "failed");
        yield* updates.check;
        yield* updater.emit("update-available", { version: "0.2.0-nightly.20261118.1", files: [] });
        yield* waitFor(updates, "downloading");
        yield* answer(1);
        assert.strictEqual(updates.current().state.phase, "downloading");
        assert.strictEqual(pending.length, 2);
      }),
    );
  });

  it.effect("shows no release when the feed's late answer finds the same failure", () => {
    const updater = fakeUpdater();
    const gate = Deferred.makeUnsafe<Option.Option<boolean>>();
    return withUpdates(
      { updater, options: { channelHasRelease: () => Deferred.await(gate) } },
      (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("error", new Error("feed failed"));
          yield* waitFor(updates, "failed");
          yield* Deferred.succeed(gate, Option.some(false));
          const none = yield* waitFor(updates, "no-release");
          assert.strictEqual(none._tag, "Some");
        }),
    );
  });

  it("leaves no release only when the feed confirms none", () => {
    assert.deepStrictEqual(failureState(Option.some(false), "x"), { phase: "no-release" });
    assert.deepStrictEqual(failureState(Option.some(true), "x"), { phase: "failed", problem: "x" });
    assert.deepStrictEqual(failureState(Option.none(), "x"), { phase: "failed", problem: "x" });
  });

  it.effect("downloads an offered update and is ready once it is downloaded", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater }, (updates) =>
      Effect.gen(function* () {
        yield* updates.check;
        yield* updater.emit("update-available", { version: "0.1.1", files: [] });
        yield* waitFor(updates, "downloading");
        yield* updater.emit("update-downloaded", { version: "0.1.1" });
        const ready = yield* waitFor(updates, "ready");
        assert.include(updater.calls, "download");
        assert.deepStrictEqual(ready._tag === "Some" ? ready.value.state : undefined, {
          phase: "ready",
          version: "0.1.1",
        });
      }),
    );
  });

  it.effect("never downloads an older build, another channel's build or an unreadable one", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater }, (updates) =>
      Effect.gen(function* () {
        for (const info of [
          { version: "0.0.9" },
          { version: "0.1.0" },
          { version: "0.2.0-nightly.20261116.5" },
          { files: [] },
          "0.2.0",
        ]) {
          yield* updates.check;
          yield* updater.emit("update-available", info);
          yield* waitFor(updates, "idle");
        }
        assert.notInclude(updater.calls, "download");
      }),
    );
  });

  it.effect("keeps a switch of channel and applies it", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater }, (updates, settingsPath) =>
      Effect.gen(function* () {
        updater.calls.length = 0;
        yield* updates.setChannel("nightly");
        assert.strictEqual(updates.current().channel, "nightly");
        assert.deepStrictEqual(updater.calls, [
          "channel nightly",
          "allowPrerelease true",
          "allowDowngrade false",
          "fullChangelog true",
          "check",
        ]);
        const saved = yield* (yield* FileSystem.FileSystem).readFileString(settingsPath);
        assert.deepStrictEqual(JSON.parse(saved), { channel: "nightly" });
      }),
    );
  });

  it.effect("installs nothing when no update is ready", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater }, (updates) =>
      Effect.gen(function* () {
        assert.isFalse(yield* updates.install);
        assert.isFalse(updater.calls.some((call) => call.startsWith("install ")));
      }),
    );
  });

  it.effect(
    "waits while an agent works, then holds the computer, stops the helpers and installs",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        const { activity, state, setIdle } = yield* fakeActivity;
        const heldDuringInstall: Array<boolean> = [];
        const service = ElectronUpdater.of({
          ...updater.service,
          install: (options) =>
            Effect.sync(() => heldDuringInstall.push(state.held)).pipe(
              Effect.andThen(updater.service.install(options)),
            ),
        });
        return yield* withUpdates(
          {
            updater: { ...updater, service },
            activity,
            options: {
              stopHelpers: Effect.sync(() => {
                updater.calls.push("stop helpers");
              }),
            },
          },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.emit("update-available", { version: "0.1.1" });
              yield* updater.emit("update-downloaded", { version: "0.1.1" });
              yield* waitFor(updates, "ready");
              yield* setIdle(false);
              const installing = yield* Effect.forkChild(updates.install);
              yield* waitFor(updates, "installing");
              assert.notInclude(updater.calls, "stop helpers");
              yield* setIdle(true);
              assert.isTrue(yield* Fiber.join(installing));
              const tail = updater.calls.slice(-3);
              assert.deepStrictEqual(tail, [
                "stop helpers",
                "install silent=true runAfter=true",
                "quitForUpdate relaunch=true",
              ]);
              assert.strictEqual(updates.current().state.phase, "restarting");
              assert.deepStrictEqual(heldDuringInstall, [true]);
              assert.isFalse(state.held);
            }),
        );
      }),
  );

  it.effect("starts the helpers again when the install fails", () => {
    const updater = fakeUpdater({ failInstall: true });
    const steps: Array<string> = [];
    return withUpdates(
      {
        updater,
        options: {
          stopHelpers: Effect.sync(() => steps.push("stop")),
          restartHelpers: Effect.sync(() => steps.push("restart")),
        },
      },
      (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.1" });
          yield* updater.emit("update-downloaded", { version: "0.1.1" });
          yield* waitFor(updates, "ready");
          assert.isFalse(yield* updates.install);
          assert.deepStrictEqual(steps, ["stop", "restart"]);
          assert.strictEqual(updates.current().state.phase, "failed");
          assert.isFalse(updater.calls.some((call) => call.startsWith("quitForUpdate")));
        }),
    );
  });

  it.effect(
    "joins an install that waits for the computer instead of starting or ending another",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        const { activity, setIdle } = yield* fakeActivity;
        const stops: Array<string> = [];
        return yield* withUpdates(
          {
            updater,
            activity,
            options: { stopHelpers: Effect.sync(() => stops.push("stop")) },
          },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.emit("update-available", { version: "0.1.1" });
              yield* updater.emit("update-downloaded", { version: "0.1.1" });
              yield* waitFor(updates, "ready");
              yield* setIdle(false);
              // The first quit starts the install, which waits while an agent works.
              const first = yield* Effect.forkChild(updates.install);
              yield* waitFor(updates, "installing");
              // A second quit, or the last window closing, joins it instead of returning at once.
              const second = yield* Effect.forkChild(updates.install);
              yield* Effect.yieldNow;
              assert.deepStrictEqual(stops, []);
              assert.isUndefined(second.pollUnsafe());
              yield* setIdle(true);
              assert.isTrue(yield* Fiber.join(first));
              assert.isTrue(yield* Fiber.join(second));
              assert.deepStrictEqual(stops, ["stop"]);
              assert.deepStrictEqual(
                updater.calls.filter(
                  (call) => call.startsWith("install ") || call.startsWith("quitForUpdate"),
                ),
                ["install silent=true runAfter=true", "quitForUpdate relaunch=true"],
              );
            }),
        );
      }),
  );
});

describe("Updates.installQuietly", () => {
  it.effect("leaves the update ready and installs nothing while an agent works", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater();
      const { activity, setIdle } = yield* fakeActivity;
      const steps: Array<string> = [];
      return yield* withUpdates(
        {
          updater,
          activity,
          options: { stopHelpers: Effect.sync(() => steps.push("stop")) },
        },
        (updates) =>
          Effect.gen(function* () {
            yield* updater.emit("update-available", { version: "0.1.1" });
            yield* updater.emit("update-downloaded", { version: "0.1.1" });
            yield* waitFor(updates, "ready");
            yield* setIdle(false);
            assert.isFalse(yield* updates.installQuietly(Effect.succeed(true)));
            assert.deepStrictEqual(updates.current().state, { phase: "ready", version: "0.1.1" });
            assert.deepStrictEqual(steps, []);
            assert.isFalse(updater.calls.some((call) => call.startsWith("install")));
            assert.isFalse(updates.leftForPerson());
            // A later calm installs it.
            yield* setIdle(true);
            assert.isTrue(yield* updates.installQuietly(Effect.succeed(true)));
          }),
      );
    }),
  );

  it.effect("notes its versions and installs with a restart once the computer is free", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater();
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const quietMarkerPath = (yield* Path.Path).join(directory, "quiet-install.json");
      return yield* withUpdates({ updater, options: { quietMarkerPath } }, (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.1" });
          yield* updater.emit("update-downloaded", { version: "0.1.1" });
          yield* waitFor(updates, "ready");
          assert.isTrue(yield* updates.installQuietly(Effect.succeed(true)));
          assert.deepStrictEqual(updater.calls.slice(-2), [
            "install silent=true runAfter=true",
            "quitForUpdate relaunch=true",
          ]);
          assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(quietMarkerPath)), {
            from: "0.1.0",
            to: "0.1.1",
          });
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("removes its note and leaves the version to the person when the install fails", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater({ failInstall: true });
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const quietMarkerPath = (yield* Path.Path).join(directory, "quiet-install.json");
      return yield* withUpdates({ updater, options: { quietMarkerPath } }, (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.1" });
          yield* updater.emit("update-downloaded", { version: "0.1.1" });
          yield* waitFor(updates, "ready");
          assert.isFalse(yield* updates.installQuietly(Effect.succeed(true)));
          assert.isFalse(yield* fileSystem.exists(quietMarkerPath));
          assert.strictEqual(updates.current().state.phase, "failed");
          assert.strictEqual(updates.current().notInstalled?.version, "0.1.1");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Updates.installQuietly when the person comes back", () => {
  it.effect("asks again once it holds the computer, and stops nothing once the app is in use", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater();
      const { activity, state } = yield* fakeActivity;
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const quietMarkerPath = (yield* Path.Path).join(directory, "quiet-install.json");
      const steps: Array<string> = [];
      return yield* withUpdates(
        {
          updater,
          activity,
          options: { quietMarkerPath, stopHelpers: Effect.sync(() => steps.push("stop")) },
        },
        (updates) =>
          Effect.gen(function* () {
            yield* updater.emit("update-available", { version: "0.1.1" });
            yield* updater.emit("update-downloaded", { version: "0.1.1" });
            yield* waitFor(updates, "ready");
            const heldWhenAsked: Array<boolean> = [];
            const back = Effect.sync(() => {
              heldWhenAsked.push(state.held);
              return false;
            });
            assert.isFalse(yield* updates.installQuietly(back));
            assert.deepStrictEqual(heldWhenAsked, [true]);
            assert.deepStrictEqual(steps, []);
            assert.isFalse(updater.calls.some((call) => call.startsWith("install")));
            assert.isFalse(state.held);
            assert.isFalse(yield* fileSystem.exists(quietMarkerPath));
            assert.deepStrictEqual(updates.current().state, { phase: "ready", version: "0.1.1" });
            assert.isFalse(updates.leftForPerson());
          }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Updates after a quiet install did not apply", () => {
  it.effect("leaves that version to the person in this start and in the starts after it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const notInstalledPath = (yield* Path.Path).join(directory, "update-not-installed.json");
      const startWith = (quietNotApplied?: string) => {
        const updater = fakeUpdater();
        return withUpdates(
          {
            updater,
            options: {
              notInstalledPath,
              ...(quietNotApplied === undefined ? {} : { quietNotApplied }),
            },
          },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.emit("update-available", { version: "0.1.1" });
              yield* updater.emit("update-downloaded", { version: "0.1.1" });
              yield* waitFor(updates, "ready");
              return {
                left: updates.leftForPerson(),
                notInstalled: updates.current().notInstalled?.version,
              };
            }),
        );
      };
      // The start right after it, and two later ones that know nothing of the marker.
      for (const quietNotApplied of ["0.1.1", undefined, undefined]) {
        assert.deepStrictEqual(yield* startWith(quietNotApplied), {
          left: true,
          notInstalled: "0.1.1",
        });
      }
      // A newer update is not left alone.
      const updater = fakeUpdater();
      const newer = yield* withUpdates({ updater, options: { notInstalledPath } }, (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.2" });
          yield* updater.emit("update-downloaded", { version: "0.1.2" });
          yield* waitFor(updates, "ready");
          return updates.leftForPerson();
        }),
      );
      assert.isFalse(newer);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Updates after the helpers stopped", () => {
  it.effect(
    "installs nothing and starts the helpers again when the Device helper did not confirm that every engine ended",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        const { activity, state } = yield* fakeActivity;
        state.confirmed = false;
        const steps: Array<string> = [];
        return yield* withUpdates(
          {
            updater,
            activity,
            options: {
              stopHelpers: Effect.sync(() => steps.push("stop")),
              restartHelpers: Effect.sync(() => steps.push("restart")),
            },
          },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.emit("update-available", { version: "0.1.1" });
              yield* updater.emit("update-downloaded", { version: "0.1.1" });
              yield* waitFor(updates, "ready");
              assert.isFalse(yield* updates.install);
              assert.deepStrictEqual(steps, ["stop", "restart"]);
              assert.isFalse(updater.calls.some((call) => call.startsWith("install ")));
              assert.isFalse(updater.calls.some((call) => call.startsWith("quitForUpdate")));
              assert.strictEqual(updates.current().state.phase, "failed");
            }),
        );
      }),
  );
});

describe("Updates on Windows, installing at the next start", () => {
  // StartInstall.ts installs the noted version before the window of the next start; a quit only quits.
  it.effect("notes each downloaded update for the next start, and a quit installs nothing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const readyPath = (yield* Path.Path).join(directory, "update-ready.json");
      const updater = fakeUpdater();
      const { activity, state } = yield* fakeActivity;
      state.idle = true;
      state.reachable = true;
      return yield* withUpdates(
        { updater, activity, options: { installAtStart: { readyPath } } },
        (updates) =>
          Effect.gen(function* () {
            assert.isTrue(updates.current().installsAtStart);
            yield* updater.emit("update-available", { version: "0.1.1" });
            yield* updater.emit("update-downloaded", {
              version: "0.1.1",
              downloadedFile: "C:/updater/pending/setup.exe",
            });
            yield* waitFor(updates, "ready");
            // Only the version: the start asks electron-updater for its checked file.
            assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(readyPath)), {
              version: "0.1.1",
            });
            // The quit itself leaves the update alone, so a second before-quit does not try again;
            // a quiet install still may take it.
            assert.strictEqual(quitDecision("ready", true, updates.quitLeavesUpdate()), "quit");
            assert.isFalse(updates.leftForPerson());
            assert.isFalse(yield* updates.installOnQuit);
            assert.isFalse(updater.calls.some((call) => call.startsWith("install ")));
            // The window's Restart still installs now and opens the new version.
            assert.isTrue(yield* updates.install);
            assert.include(updater.calls, "install silent=true runAfter=true");
          }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Updates on Windows, a channel switch with an update noted for the next start", () => {
  it.effect(
    "drops the noted version, and notes none a download of the old channel brings later",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        const readyPath = (yield* Path.Path).join(directory, "update-ready.json");
        const updater = fakeUpdater();
        const nightly = "0.2.0-nightly.20261118.1";
        return yield* withUpdates(
          { updater, options: { installAtStart: { readyPath } } },
          (updates) =>
            Effect.gen(function* () {
              yield* updates.setChannel("nightly");
              yield* updater.emit("update-available", { version: nightly });
              yield* updater.emit("update-downloaded", { version: nightly });
              yield* waitFor(updates, "ready");
              assert.isTrue(yield* fileSystem.exists(readyPath));
              // Back to stable: the nightly is no longer noted for the next start.
              yield* updates.setChannel("latest");
              assert.isFalse(yield* fileSystem.exists(readyPath));
              // A nightly download under way at the switch ends after it: nothing is noted.
              yield* updates.setChannel("nightly");
              yield* updater.emit("update-available", { version: nightly });
              yield* updates.setChannel("latest");
              yield* updater.emit("update-downloaded", { version: nightly });
              assert.isFalse(yield* fileSystem.exists(readyPath));
              assert.strictEqual(updates.current().state.phase, "idle");
            }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Updates when the Device helper cannot be reached", () => {
  it.effect(
    "lets a quit end the app without installing or waiting, and installs once a stop is confirmed",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        const { activity, state } = yield* fakeActivity;
        // The connection to the helper was lost: the computer is not idle and never becomes so.
        state.idle = false;
        state.reachable = false;
        const steps: Array<string> = [];
        return yield* withUpdates(
          {
            updater,
            activity,
            options: {
              stopHelpers: Effect.sync(() => steps.push("stop")),
              restartHelpers: Effect.sync(() => steps.push("restart")),
            },
          },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.emit("update-available", { version: "0.1.1" });
              yield* updater.emit("update-downloaded", { version: "0.1.1" });
              yield* waitFor(updates, "ready");
              assert.strictEqual(quitDecision("ready", false), "quit");
              // The quit's own install answers at once: the app quits, the update stays ready.
              assert.isFalse(yield* updates.installOnQuit);
              assert.deepStrictEqual(steps, []);
              assert.isFalse(updater.calls.some((call) => call.startsWith("install ")));
              assert.strictEqual(updates.current().state.phase, "ready");
              // After the app's restart a helper answers and confirms its stop: it installs.
              state.reachable = true;
              state.idle = true;
              assert.isTrue(yield* updates.installOnQuit);
              assert.deepStrictEqual(steps, ["stop"]);
              // A quit installs, and the app stays closed: no run after, no relaunch.
              assert.deepStrictEqual(
                updater.calls.filter(
                  (call) => call.startsWith("install ") || call.startsWith("quitForUpdate"),
                ),
                ["install silent=true runAfter=false", "quitForUpdate relaunch=false"],
              );
            }),
        );
      }),
  );

  it.effect("joins the install its quit started, though the helpers it stopped are gone", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater();
      const { activity, state } = yield* fakeActivity;
      return yield* withUpdates(
        {
          updater,
          activity,
          options: {
            // As DeviceService: once its helper is stopped, it counts as lost.
            stopHelpers: Effect.sync(() => {
              state.reachable = false;
            }),
          },
        },
        (updates) =>
          Effect.gen(function* () {
            yield* updater.emit("update-available", { version: "0.1.1" });
            yield* updater.emit("update-downloaded", { version: "0.1.1" });
            yield* waitFor(updates, "ready");
            assert.isTrue(yield* updates.installOnQuit);
            // The program's end asks once more: it joins the install, which says nothing of a
            // helper that cannot be reached, and installs nothing twice.
            assert.isTrue(yield* updates.installOnQuit);
            assert.lengthOf(
              updater.calls.filter((call) => call.startsWith("quitForUpdate")),
              1,
            );
          }),
      );
    }),
  );

  it("quits instead of joining an install that waits for an unreachable helper", () => {
    assert.strictEqual(quitDecision("installing", false), "quit");
    assert.strictEqual(quitDecision("installing", true), "wait");
    assert.strictEqual(quitDecision("ready", true), "install");
  });
});

describe("Updates while an install waits", () => {
  it.effect("refuses a change of channel, so a quit still waits for the install", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater();
      const { activity, setIdle } = yield* fakeActivity;
      return yield* withUpdates({ updater, activity }, (updates, settingsPath) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.1" });
          yield* updater.emit("update-downloaded", { version: "0.1.1" });
          yield* waitFor(updates, "ready");
          yield* setIdle(false);
          const installing = yield* Effect.forkChild(updates.install);
          yield* waitFor(updates, "installing");
          const change = yield* updates.setChannel("nightly").pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(change));
          assert.deepStrictEqual(updates.current().channel, "latest");
          assert.strictEqual(quitDecision(updates.current().state.phase), "wait");
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(settingsPath));
          yield* setIdle(true);
          assert.isTrue(yield* Fiber.join(installing));
        }),
      );
    }),
  );
});

describe("Updates while a change of channel is saving", () => {
  it.effect(
    "lets an install start only after the change, which then leaves nothing to install",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        const saving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        return yield* withUpdates(
          {
            updater,
            fileSystem: (real) =>
              FileSystem.FileSystem.of({
                ...real,
                writeFileString: (path, data, options) =>
                  Deferred.succeed(saving, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(real.writeFileString(path, data, options)),
                  ),
              }),
          },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.emit("update-available", { version: "0.1.1" });
              yield* updater.emit("update-downloaded", { version: "0.1.1" });
              yield* waitFor(updates, "ready");
              // The change of channel holds its turn while it saves updates.json.
              const change = yield* Effect.forkChild(updates.setChannel("nightly"));
              yield* Deferred.await(saving);
              // The person presses Restart and update, or quits, meanwhile.
              const installing = yield* Effect.forkChild(updates.install);
              yield* Effect.yieldNow;
              assert.strictEqual(updates.current().state.phase, "ready");
              yield* Deferred.succeed(release, undefined);
              yield* Fiber.join(change);
              // The ready update belonged to the old channel; no install started or got overwritten.
              assert.isFalse(yield* Fiber.join(installing));
              assert.strictEqual(updates.current().channel, "nightly");
              assert.notInclude(updater.calls, "install silent=true runAfter=true");
              assert.strictEqual(quitDecision(updates.current().state.phase), "quit");
            }),
        );
      }),
  );
});

describe("quitDecision", () => {
  it("installs a ready update first, joins a waiting install, and quits otherwise", () => {
    assert.strictEqual(quitDecision("ready"), "install");
    assert.strictEqual(quitDecision("installing"), "wait");
    for (const phase of [
      "restarting",
      "idle",
      "checking",
      "downloading",
      "failed",
      "off",
    ] as const) {
      assert.strictEqual(quitDecision(phase), "quit");
    }
  });
});

describe("Updates after a quit could not install", () => {
  it("lets a quit leave alone the update the person has to allow", () => {
    assert.strictEqual(quitDecision("ready", true, true), "quit");
    assert.strictEqual(quitDecision("ready", true, false), "install");
  });

  it.effect(
    "takes Squirrel's error after the quit as a failed install, and leaves that version alone",
    () => {
      const updater = fakeUpdater();
      const steps: Array<string> = [];
      return withUpdates(
        {
          updater,
          options: {
            stopHelpers: Effect.sync(() => steps.push("stop")),
            restartHelpers: Effect.sync(() => steps.push("restart")),
          },
        },
        (updates) =>
          Effect.gen(function* () {
            yield* updater.emit("update-available", { version: "0.1.1" });
            yield* updater.emit("update-downloaded", { version: "0.1.1" });
            yield* waitFor(updates, "ready");
            assert.isTrue(yield* updates.installOnQuit);
            assert.strictEqual(updates.current().state.phase, "restarting");
            // macOS asked for an administrator and the person cancelled.
            yield* updater.emit(
              "error",
              new Error("The operation couldn’t be completed. (OSStatus error -60006.)"),
            );
            yield* waitFor(updates, "failed");
            // The helpers come back right after the failed state (on a quit the app just ends).
            yield* Effect.yieldNow;
            assert.deepStrictEqual(steps, ["stop", "restart"]);
            assert.deepStrictEqual(updates.current().notInstalled, {
              version: "0.1.1",
              reason: "administrator",
            });
            // The hourly check brings the same version back: quits leave it alone.
            yield* updater.emit("update-available", { version: "0.1.1" });
            yield* updater.emit("update-downloaded", { version: "0.1.1" });
            yield* waitFor(updates, "ready");
            assert.isTrue(updates.leftForPerson());
            assert.isTrue(updates.quitLeavesUpdate());
            assert.isFalse(yield* updates.installOnQuit);
            assert.deepStrictEqual(steps, ["stop", "restart"]);
            // A newer version is the person's update again.
            yield* updater.emit("update-available", { version: "0.1.2" });
            yield* updater.emit("update-downloaded", { version: "0.1.2" });
            yield* waitFor(updates, "ready");
            assert.isFalse(updates.leftForPerson());
            assert.isFalse(updates.quitLeavesUpdate());
          }),
      );
    },
  );

  it.effect(
    "says the update that did not install until it was seen, and forgets it once it runs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        const notInstalledPath = path.join(directory, "update-not-installed.json");
        yield* fileSystem.writeFileString(
          notInstalledPath,
          JSON.stringify({ version: "0.1.1", reason: "administrator", noticed: false }),
        );
        const start = (appVersion: string) =>
          make({
            appVersion,
            packaged: true,
            unsupported: Option.none(),
            settingsPath: path.join(directory, "updates.json"),
            notInstalledPath,
            stopHelpers: Effect.void,
            restartHelpers: Effect.void,
          }).pipe(Effect.provideService(ElectronUpdater, fakeUpdater().service), Effect.scoped);
        const first = yield* start("0.1.0");
        assert.deepStrictEqual(first.current().notInstalled, {
          version: "0.1.1",
          reason: "administrator",
        });
        const notice = Option.some({ version: "0.1.1", reason: "administrator" });
        assert.deepStrictEqual(first.unnoticed(), notice);
        // A start where nobody saw it said, its label held by another or its window hidden, says it
        // again at the next start.
        const unseen = yield* start("0.1.0");
        assert.deepStrictEqual(unseen.unnoticed(), notice);
        yield* unseen.markNoticed;
        assert.isTrue(Option.isNone(unseen.unnoticed()));
        // The next start of the same build keeps it, without a second notice.
        const second = yield* start("0.1.0");
        assert.isDefined(second.current().notInstalled);
        assert.isTrue(Option.isNone(second.unnoticed()));
        assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(notInstalledPath)), {
          version: "0.1.1",
          reason: "administrator",
          noticed: true,
        });
        // Another channel does not forget it: the old build still runs without that version.
        yield* fileSystem.writeFileString(
          path.join(directory, "updates.json"),
          JSON.stringify({ channel: "nightly" }),
        );
        const onNightly = yield* start("0.1.0");
        assert.isDefined(onNightly.current().notInstalled);
        yield* fileSystem.writeFileString(
          path.join(directory, "updates.json"),
          JSON.stringify({ channel: "latest" }),
        );
        const backOnStable = yield* start("0.1.0");
        assert.deepStrictEqual(backOnStable.current().notInstalled, {
          version: "0.1.1",
          reason: "administrator",
        });
        // A start that runs that version, or a newer nightly of it, forgets it.
        const updated = yield* start("0.1.1");
        assert.isUndefined(updated.current().notInstalled);
        assert.isFalse(yield* fileSystem.exists(notInstalledPath));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Updates while an update is ready", () => {
  it.effect("keeps looking and replaces the ready update only with a newer one", () => {
    const updater = fakeUpdater();
    return withUpdates({ updater }, (updates) =>
      Effect.gen(function* () {
        yield* updater.emit("update-available", { version: "0.1.1" });
        yield* updater.emit("update-downloaded", { version: "0.1.1" });
        yield* waitFor(updates, "ready");
        const checks = () => updater.calls.filter((call) => call === "check").length;
        const downloads = () => updater.calls.filter((call) => call === "download").length;
        // The hourly check runs while ready, and the ready update stays while it looks.
        const before = checks();
        yield* updates.check;
        assert.strictEqual(checks(), before + 1);
        assert.deepStrictEqual(updates.current().state, { phase: "ready", version: "0.1.1" });
        // Nothing newer, the same version again, or a failed look: it stays ready, unchanged.
        yield* updater.emit("update-not-available");
        yield* updater.emit("update-available", { version: "0.1.1" });
        yield* updater.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
        yield* Effect.yieldNow;
        assert.deepStrictEqual(updates.current().state, { phase: "ready", version: "0.1.1" });
        assert.strictEqual(downloads(), 1);
        // A newer release replaces it: one quit then reaches the latest.
        yield* updater.emit("update-available", { version: "0.1.2" });
        yield* waitFor(updates, "downloading");
        assert.strictEqual(downloads(), 2);
        yield* updater.emit("update-downloaded", { version: "0.1.2" });
        yield* waitFor(updates, "ready");
        assert.deepStrictEqual(updates.current().state, { phase: "ready", version: "0.1.2" });
      }),
    );
  });
});

describe("Updates when a look while ready answers during an install", () => {
  it.effect("keeps the install and its quit's wait, whatever the late answer", () =>
    Effect.gen(function* () {
      const updater = fakeUpdater();
      const { activity, setIdle } = yield* fakeActivity;
      return yield* withUpdates({ updater, activity }, (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.1" });
          yield* updater.emit("update-downloaded", { version: "0.1.1" });
          yield* waitFor(updates, "ready");
          yield* updates.check;
          // An agent works, so the install waits; the look's answers come in meanwhile.
          yield* setIdle(false);
          const install = yield* Effect.forkChild(updates.install);
          yield* waitFor(updates, "installing");
          yield* updater.emit("update-not-available");
          yield* updater.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
          yield* updater.emit("update-available", { version: "0.1.2" });
          yield* Effect.yieldNow;
          assert.deepStrictEqual(updates.current().state, {
            phase: "installing",
            version: "0.1.1",
          });
          assert.strictEqual(quitDecision(updates.current().state.phase), "wait");
          assert.strictEqual(updater.calls.filter((call) => call === "download").length, 1);
          yield* setIdle(true);
          assert.isTrue(yield* Fiber.join(install));
        }),
      );
    }),
  );
});

describe("Updates when looks while ready queue behind an install", () => {
  it.effect("runs no look once the install has started, so no late error ends it", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const updater = fakeUpdater({ checkGate: gate });
      return yield* withUpdates({ updater }, (updates) =>
        Effect.gen(function* () {
          yield* updater.emit("update-available", { version: "0.1.1" });
          yield* updater.emit("update-downloaded", { version: "0.1.1" });
          yield* waitFor(updates, "ready");
          const checks = () => updater.calls.filter((call) => call === "check").length;
          const before = checks();
          // A look holds the turn; an install and a second look queue behind it.
          const first = yield* Effect.forkChild(updates.check);
          yield* Effect.yieldNow;
          const install = yield* Effect.forkChild(updates.install);
          yield* Effect.yieldNow;
          const second = yield* Effect.forkChild(updates.check);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(first);
          assert.isTrue(yield* Fiber.join(install));
          yield* Fiber.join(second);
          // Only the first look ran; the install went on to restart and nothing turned it failed.
          assert.strictEqual(checks(), before + 1);
          assert.deepStrictEqual(updates.current().state, {
            phase: "restarting",
            version: "0.1.1",
          });
          assert.isUndefined(updates.current().notInstalled);
        }),
      );
    }),
  );
});

// Use the pinned provider's own macOS manifest selection and decoding. Only its transport
// is replaced. Production Beta never enables this provider.
class OfflineMacFeed extends GenericProvider {
  readonly requests: Array<string> = [];
  version = "";

  override httpRequest(url: URL) {
    this.requests.push(url.href);
    return Promise.resolve(JSON.stringify({ version: this.version }));
  }
}

describe("Updates with a locked Beta channel", () => {
  it.effect("uses the running build for the Mac manifest on start and restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const settingsPath = (yield* Path.Path).join(
        yield* fs.makeTempDirectoryScoped(),
        "updates.json",
      );
      const nightly = "1.0.0-nightly.20261215.10";
      const next = "1.0.0-nightly.20261215.11";
      const mirror = "https://updates.example.invalid/mac/";
      const start = (appVersion: string, locked: boolean, channel: "latest" | "nightly") =>
        Effect.gen(function* () {
          const updater = fakeUpdater();
          const target = { channel: null } as AppUpdater;
          const feed = new OfflineMacFeed({ provider: "generic", url: mirror }, target, {
            platform: "darwin",
            isUseMultipleRangeRequest: false,
          } as ProviderRuntimeOptions);
          const service = ElectronUpdater.of({
            ...updater.service,
            setChannel: (value) =>
              Effect.sync(() => {
                target.channel = value;
              }),
            checkForUpdates: Effect.promise(() => feed.getLatestVersion()).pipe(
              Effect.flatMap((info) => updater.emit("update-available", info)),
            ),
          });
          const updates = yield* make({
            appVersion,
            packaged: true,
            settingsPath,
            channelLocked: locked,
            unsupported: Option.none(),
            stopHelpers: Effect.void,
            restartHelpers: Effect.void,
          }).pipe(Effect.provideService(ElectronUpdater, service));
          assert.strictEqual(updates.current().channel, channel);
          assert.strictEqual(target.channel, channel);
          assert.include(updater.calls, "allowDowngrade false");
          const rejected =
            channel === "nightly" ? ["1.0.0", nightly, "1.0.0-nightly.20261215.9"] : [next];
          for (const version of rejected) {
            feed.version = version;
            yield* updates.check;
            yield* waitFor(updates, "idle");
            assert.notInclude(updater.calls, "download");
          }
          feed.version = channel === "nightly" ? next : "1.0.1";
          yield* updates.check;
          yield* waitFor(updates, "downloading");
          assert.deepStrictEqual(updates.current().state, {
            phase: "downloading",
            version: feed.version,
          });
          assert.include(updater.calls, "download");
          const manifest = channel === "nightly" ? "nightly-mac.yml" : "latest-mac.yml";
          assert.deepStrictEqual(feed.requests, Array(rejected.length + 1).fill(mirror + manifest));
        }).pipe(Effect.scoped);

      yield* start(nightly, true, "nightly");
      const saved = JSON.stringify({ channel: "latest" });
      yield* fs.writeFileString(settingsPath, saved);
      yield* start(nightly, true, "nightly");
      assert.strictEqual(yield* fs.readFileString(settingsPath), saved);
      // A standard installation still honours the same saved preference.
      yield* start(nightly, false, "latest");
      yield* fs.writeFileString(settingsPath, "{");
      yield* start(nightly, true, "nightly");
      yield* fs.writeFileString(settingsPath, JSON.stringify({ channel: "nightly" }));
      yield* start("1.0.0", true, "latest");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never contacts a provider for the actual Beta boundary or an unreadable locked version",
    () =>
      Effect.gen(function* () {
        const boundary = selfUpdateBoundary({
          identity: MACOS_BETA_IDENTITY,
          platform: "darwin",
          appImage: Option.none(),
          packageJson: JSON.stringify({ macSelfUpdate: true }),
        });
        assert.isTrue(boundary.channelLocked);
        assert.isTrue(boundary.disabled);
        assert.isFalse(boundary.allowPublicFeed);
        for (const [appVersion, disabled, channel] of [
          ["1.0.0-nightly.20261215.10", boundary.disabled, "nightly"],
          ["broken", boundary.disabled, "latest"],
          // An unrecognized build must stay inactive even if only the channel lock remains.
          ["1.0.0-preview.1", false, "latest"],
        ] as const) {
          const updater = fakeUpdater();
          yield* withUpdates(
            {
              updater,
              options: {
                appVersion,
                disabled,
                channelLocked: boundary.channelLocked,
                unsupported: boundary.unsupported,
                channelHasRelease: () => Effect.die("unexpected public lookup"),
              },
              fileSystem: (fs) => ({
                ...fs,
                readFileString: (file) =>
                  file.endsWith("updates.json")
                    ? Effect.die("read locked settings")
                    : fs.readFileString(file),
              }),
            },
            (updates) =>
              Effect.gen(function* () {
                assert.strictEqual(updates.current().channel, channel);
                yield* TestClock.adjust("15 seconds");
                yield* updates.check;
                assert.isTrue(Result.isFailure(yield* Effect.result(updates.setChannel("latest"))));
                assert.isFalse(yield* updates.installOnQuit);
                assert.deepStrictEqual(updater.calls, []);
                assert.strictEqual(updates.current().state.phase, "no-release");
              }),
          );
        }
      }),
  );

  it.effect(
    "stays off for unsigned Beta with zero outbound calls, ignores updates.json, and refuses channel switches",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        let feedChecks = 0;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        const settingsPath = path.join(directory, "updates.json");
        const savedBefore = JSON.stringify({ channel: "nightly" });
        yield* fileSystem.writeFileString(settingsPath, savedBefore);

        const updates = yield* make({
          appVersion: "1.0.0",
          packaged: true,
          unsupported: Option.some("macos-unsigned"),
          disabled: true,
          settingsPath,
          notInstalledPath: path.join(directory, "update-not-installed.json"),
          stopHelpers: Effect.void,
          restartHelpers: Effect.void,
          channelLocked: true,
          channelHasRelease: () =>
            Effect.sync(() => {
              feedChecks += 1;
              return Option.none();
            }),
        }).pipe(Effect.provideService(ElectronUpdater, updater.service));

        assert.strictEqual(updates.current().channel, "latest");
        yield* updates.check;
        const switchToNightly = yield* Effect.result(updates.setChannel("nightly"));
        const switchToLatest = yield* Effect.result(updates.setChannel("latest"));
        assert.isTrue(Result.isFailure(switchToNightly));
        assert.isTrue(Result.isFailure(switchToLatest));
        assert.isFalse(yield* updates.install);
        assert.isFalse(yield* updates.installOnQuit);
        assert.strictEqual(feedChecks, 0);
        assert.deepStrictEqual(updater.calls, []);
        assert.deepStrictEqual(updates.current().state, {
          phase: "off",
          reason: "macos-unsigned",
        });
        assert.strictEqual(yield* fileSystem.readFileString(settingsPath), savedBefore);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps signed Beta inactive without claiming macos-unsigned, makes zero outbound calls, and installs nothing",
    () =>
      Effect.gen(function* () {
        const updater = fakeUpdater();
        let feedChecks = 0;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        const settingsPath = path.join(directory, "updates.json");
        const savedBefore = JSON.stringify({ channel: "nightly" });
        yield* fileSystem.writeFileString(settingsPath, savedBefore);

        const updates = yield* make({
          appVersion: "1.0.0",
          packaged: true,
          unsupported: Option.none(),
          disabled: true,
          settingsPath,
          notInstalledPath: path.join(directory, "update-not-installed.json"),
          stopHelpers: Effect.void,
          restartHelpers: Effect.void,
          channelLocked: true,
          channelHasRelease: () =>
            Effect.sync(() => {
              feedChecks += 1;
              return Option.some(true);
            }),
        }).pipe(Effect.provideService(ElectronUpdater, updater.service));

        assert.strictEqual(updates.current().channel, "latest");
        assert.deepStrictEqual(updates.current().state, { phase: "no-release" });
        yield* updates.check;
        assert.isTrue(Result.isFailure(yield* Effect.result(updates.setChannel("nightly"))));
        assert.isTrue(Result.isFailure(yield* Effect.result(updates.setChannel("latest"))));
        assert.isFalse(yield* updates.install);
        assert.isFalse(yield* updates.installOnQuit);
        assert.strictEqual(feedChecks, 0);
        assert.deepStrictEqual(updater.calls, []);
        assert.strictEqual(yield* fileSystem.readFileString(settingsPath), savedBefore);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const preparedMac = (failInstall = false) => {
  const gate = Deferred.makeUnsafe<void>();
  const checking = Deferred.makeUnsafe<void>();
  const updater = fakeUpdater({ checkGate: gate, failInstall });
  const claimed: Array<Preparation> = [];
  let current: Preparation | undefined;
  const service = ElectronUpdater.of({
    ...updater.service,
    checkForUpdates: Deferred.succeed(checking, undefined).pipe(
      Effect.andThen(updater.service.checkForUpdates),
    ),
    macPreparation: {
      current: () => current,
      isPrepared: (expected) => current === expected,
      usePrepared: (expected, use) =>
        Effect.gen(function* () {
          if (current !== expected)
            return yield* Effect.fail({ _tag: "BetaUpdateCheckError" } as const);
          current = undefined;
          claimed.push(expected);
          yield* use;
        }),
    },
  });
  const publish = (next: Preparation) =>
    Effect.sync(() => {
      current = next;
    }).pipe(Effect.andThen(updater.emit("update-downloaded", next)));
  return { ...updater, service, publish, claimed, gate, checking };
};

const build = (version: string, marker: string): Preparation =>
  Object.freeze({
    version,
    name: version + ".zip",
    size: 12,
    sha512: btoa(marker.repeat(64)),
    requested: true,
  });

describe("Updates with an injected Mac preparation", () => {
  it.effect("keeps scheduled and manual checks out of a handoff and its recovery", () =>
    Effect.gen(function* () {
      const updater = preparedMac();
      const a = build("0.1.1", "a");
      const b = Object.freeze({ ...a });
      const recovering = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const resume = yield* Deferred.make<void>();
      const restartHelpers = Effect.gen(function* () {
        yield* Deferred.succeed(recovering, yield* Effect.fiber);
        yield* Deferred.await(resume);
      });
      yield* Deferred.succeed(updater.gate, undefined);
      yield* withUpdates({ updater, options: { restartHelpers } }, (updates) =>
        Effect.gen(function* () {
          yield* updater.publish(a);
          yield* waitFor(updates, "ready");
          assert.isTrue(yield* updates.installOnQuit);
          yield* updater.publish(b);
          yield* waitFor(updates, "ready");
          yield* TestClock.adjust("15 seconds");
          yield* updates.check;
          assert.isFalse(updater.calls.includes("check"));
          assert.isFalse(yield* updates.install);
          assert.isUndefined(updates.current().notInstalled);
          yield* updater.emit("error", new Error("handoff failed"));
          const recovery = yield* Deferred.await(recovering);
          yield* updates.check;
          yield* TestClock.adjust("1 hour");
          assert.isFalse(updater.calls.includes("check"));
          assert.isFalse(yield* updates.install);
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.await(recovery);
          yield* TestClock.adjust("1 hour");
          assert.strictEqual(updater.calls.filter((call) => call === "check").length, 1);
          assert.deepStrictEqual(updater.claimed, [a]);
          assert.isTrue(yield* updates.install);
          assert.strictEqual(updater.claimed[1], b);
        }),
      );
    }),
  );

  it.effect("rechecks the prepared attempt when a queued check sees a new ready state", () =>
    Effect.gen(function* () {
      const updater = preparedMac();
      const b = build("0.1.2", "b");
      const { activity } = yield* fakeActivity;
      const device = {
        ...activity,
        holdForUpdate: Effect.acquireRelease(activity.holdForUpdate, () => updater.publish(b)),
      };
      yield* withUpdates({ updater, activity: device }, (updates) =>
        Effect.gen(function* () {
          yield* updater.publish(build("0.1.1", "a"));
          yield* waitFor(updates, "ready");
          const first = yield* Effect.forkChild(updates.check);
          yield* Deferred.await(updater.checking);
          const install = yield* Effect.forkChild(updates.install);
          yield* Effect.yieldNow;
          const queued = yield* Effect.forkChild(updates.check);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(updater.gate, undefined);
          yield* Fiber.join(first);
          assert.isTrue(yield* Fiber.join(install));
          yield* Fiber.join(queued);
          assert.deepStrictEqual(updates.current().state, { phase: "ready", version: b.version });
          assert.strictEqual(updater.calls.filter((call) => call === "check").length, 1);
          yield* updater.emit("update-available", { version: "0.1.3" });
          yield* Effect.yieldNow;
          assert.isFalse(updater.calls.includes("download"));
          assert.deepStrictEqual(updates.current().state, { phase: "ready", version: b.version });
        }),
      );
    }),
  );

  it.effect(
    "waits for the initial check even when a preparation arrives before its rejection",
    () =>
      Effect.gen(function* () {
        const updater = preparedMac();
        const error = new ElectronUpdaterError({ operation: "check", cause: "unavailable" });
        const service = ElectronUpdater.of({
          ...updater.service,
          checkForUpdates: updater.service.checkForUpdates.pipe(
            Effect.andThen(updater.emit("error", error)),
            Effect.andThen(Effect.fail(error)),
          ),
        });
        yield* withUpdates({ updater: { ...updater, service } }, (updates) =>
          Effect.gen(function* () {
            const check = yield* Effect.forkChild(updates.check);
            yield* Deferred.await(updater.checking);
            const a = build("0.1.1", "a");
            yield* updater.publish(a);
            yield* waitFor(updates, "ready");
            const install = yield* Effect.forkChild(updates.install);
            yield* Effect.yieldNow;
            assert.deepStrictEqual(updater.claimed, []);
            yield* Deferred.succeed(updater.gate, undefined);
            yield* Fiber.join(check);
            assert.isTrue(yield* Fiber.join(install));
            assert.strictEqual(updater.claimed[0], a);
            assert.isUndefined(updates.current().notInstalled);
          }),
        );
      }),
  );

  it.effect.each(["install", "installOnQuit"] as const)(
    "%s keeps the original object across a queued look, even at the same version",
    (choice) =>
      Effect.gen(function* () {
        const updater = preparedMac();
        const a = build("0.1.1", "a");
        const b = build(a.version, "b");
        let stops = 0;
        yield* withUpdates(
          {
            updater,
            options: {
              stopHelpers: Effect.sync(() => {
                stops++;
              }),
            },
          },
          (updates) =>
            Effect.gen(function* () {
              const empty = updates[choice];
              yield* updater.publish(a);
              yield* waitFor(updates, "ready");
              const before = updates[choice];
              const check = yield* Effect.forkChild(updates.check);
              yield* Deferred.await(updater.checking);
              const queued = yield* Effect.forkChild(updates[choice]);
              yield* Effect.yieldNow;
              yield* updater.publish(b);
              yield* Deferred.succeed(updater.gate, undefined);
              yield* Fiber.join(check);
              assert.isFalse(yield* Fiber.join(queued));
              assert.isFalse(yield* before);
              assert.isFalse(yield* empty);
              assert.strictEqual(stops, 0);
              assert.isUndefined(updates.current().notInstalled);
              assert.isTrue(yield* updates[choice]);
              assert.strictEqual(stops, 1);
              assert.strictEqual(updater.claimed[0], b);
              assert.strictEqual(
                updater.calls.at(-1),
                "quitForUpdate relaunch=" + (choice === "install"),
              );
            }),
        );
      }),
  );

  it.effect.each(["working", "stopping", "unconfirmed"] as const)(
    "leaves a replacement available if it arrives while %s",
    (stage) =>
      Effect.gen(function* () {
        const updater = preparedMac();
        const { activity, setIdle, state } = yield* fakeActivity;
        const a = build("0.1.1", "a");
        const b = build(stage === "working" ? "0.1.2" : a.version, "b");
        const stopped = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const calls: string[] = [];
        const options = {
          stopHelpers: Effect.gen(function* () {
            calls.push("stop");
            yield* Deferred.succeed(stopped, undefined);
            yield* Deferred.await(resume);
          }),
          restartHelpers: Effect.sync(() => {
            calls.push("restart");
          }),
        };
        yield* withUpdates({ updater, activity, options }, (updates) =>
          Effect.gen(function* () {
            yield* updater.publish(a);
            yield* waitFor(updates, "ready");
            yield* setIdle(stage !== "working");
            const owner = yield* Effect.forkChild(updates.install);
            yield* waitFor(updates, "installing");
            if (stage !== "working") yield* Deferred.await(stopped);
            state.confirmed = stage !== "unconfirmed";
            const joined = updates.installOnQuit;
            yield* updater.publish(b);
            yield* waitFor(updates, "ready");
            yield* setIdle(true);
            yield* Deferred.succeed(resume, undefined);
            assert.isFalse(yield* Fiber.join(owner));
            assert.isFalse(yield* joined);
            assert.isFalse(state.held);
            assert.deepStrictEqual(calls, stage === "working" ? [] : ["stop", "restart"]);
            assert.deepStrictEqual(updater.claimed, []);
            assert.deepStrictEqual(updates.current().state, { phase: "ready", version: b.version });
            assert.isUndefined(updates.current().notInstalled);
            state.confirmed = true;
            assert.isTrue(yield* updates.installOnQuit);
            assert.strictEqual(updater.claimed[0], b);
          }),
        );
      }),
  );

  it.effect("pins quit before reachability and lets a queued request be interrupted", () =>
    Effect.gen(function* () {
      const updater = preparedMac();
      const { activity } = yield* fakeActivity;
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<boolean>();
      const reachable = Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(answer)),
      );
      yield* withUpdates({ updater, activity: { ...activity, reachable } }, (updates) =>
        Effect.gen(function* () {
          yield* updater.publish(build("0.1.1", "a"));
          yield* waitFor(updates, "ready");
          const quit = yield* Effect.forkChild(updates.installOnQuit);
          yield* Deferred.await(asked);
          const check = yield* Effect.forkChild(updates.check);
          yield* Deferred.await(updater.checking);
          const queued = yield* Effect.forkChild(updates.install);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(queued);
          const next = build("0.1.2", "b");
          yield* updater.publish(next);
          yield* Deferred.succeed(answer, true);
          yield* Deferred.succeed(updater.gate, undefined);
          yield* Fiber.join(check);
          assert.isFalse(yield* Fiber.join(quit));
          assert.deepStrictEqual(updater.claimed, []);
          assert.isTrue(yield* updates.install);
          assert.strictEqual(updater.claimed[0], next);
        }),
      );
    }),
  );

  it.effect.each(["working", "stopping", "confirming", "handoff"] as const)(
    "propagates owner interruption while %s without allowing a retry",
    (stage) =>
      Effect.gen(function* () {
        const updater = preparedMac();
        const { activity, state, setIdle } = yield* fakeActivity;
        const entered = yield* Deferred.make<void>();
        const pause = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        let stops = 0;
        const stopHelpers = Effect.sync(() => {
          stops++;
        }).pipe(Effect.andThen(stage === "stopping" ? pause : Effect.void));
        const device = {
          ...activity,
          idleChanges: stage === "working" ? Stream.fromEffect(pause) : activity.idleChanges,
          confirmStopped: stage === "confirming" ? pause : activity.confirmStopped,
        };
        const service =
          stage === "handoff"
            ? { ...updater.service, quitForUpdate: () => pause }
            : updater.service;
        yield* withUpdates(
          { updater: { ...updater, service }, activity: device, options: { stopHelpers } },
          (updates) =>
            Effect.gen(function* () {
              yield* updater.publish(build("0.1.1", "a"));
              yield* waitFor(updates, "ready");
              yield* setIdle(stage !== "working");
              const owner = yield* Effect.forkChild(updates.install);
              yield* Deferred.await(entered);
              const waiter = yield* Effect.forkChild(updates.installOnQuit);
              yield* Effect.yieldNow;
              assert.isUndefined(waiter.pollUnsafe());
              yield* Fiber.interrupt(owner);
              yield* Effect.yieldNow;
              assert.isDefined(waiter.pollUnsafe());
              assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiter)));
              assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(updates.install)));
              assert.isFalse(state.held);
              assert.strictEqual(stops, stage === "working" ? 0 : 1);
              assert.strictEqual(updater.claimed.length, stage === "handoff" ? 1 : 0);
              assert.isUndefined(updates.current().notInstalled);
            }),
        );
      }),
  );

  it.effect("interrupts a waiter without changing the original quit or a surviving join", () =>
    Effect.gen(function* () {
      const updater = preparedMac();
      const { activity, setIdle } = yield* fakeActivity;
      yield* withUpdates({ updater, activity }, (updates) =>
        Effect.gen(function* () {
          const a = build("0.1.1", "a");
          yield* updater.publish(a);
          yield* waitFor(updates, "ready");
          yield* setIdle(false);
          const owner = yield* Effect.forkChild(updates.installOnQuit);
          yield* waitFor(updates, "installing");
          const waiter = yield* Effect.forkChild(updates.install);
          const survivor = yield* Effect.forkChild(updates.install);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(waiter);
          assert.isUndefined(owner.pollUnsafe());
          assert.isUndefined(survivor.pollUnsafe());
          yield* setIdle(true);
          assert.isTrue(yield* Fiber.join(owner));
          assert.isTrue(yield* Fiber.join(survivor));
          assert.isTrue(yield* updates.install);
          assert.deepStrictEqual(updater.claimed, [a]);
          assert.strictEqual(updater.calls.at(-1), "quitForUpdate relaunch=false");
        }),
      );
    }),
  );

  for (const choice of ["install", "installOnQuit"] as const) {
    it.effect.each(["returned", "interrupted", "releasing"] as const)(
      choice + " recovers the original handoff (%s) after a replacement was announced",
      (stage) =>
        Effect.gen(function* () {
          const updater = preparedMac();
          const a = build("0.1.1", "a");
          const b = stage === "returned" ? build("0.1.2", "b") : Object.freeze({ ...a });
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const recovered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
          let recoveries = 0;
          const pause = Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          );
          const { activity } = yield* fakeActivity;
          const service = ElectronUpdater.of({
            ...updater.service,
            quitForUpdate: (options) =>
              stage === "interrupted" && updater.claimed.at(-1) === a
                ? pause
                : updater.service.quitForUpdate(options),
          });
          yield* withUpdates(
            {
              updater: { ...updater, service },
              activity: {
                ...activity,
                holdForUpdate: Effect.acquireRelease(activity.holdForUpdate, () =>
                  stage === "releasing" ? pause : Effect.void,
                ),
              },
              options: {
                restartHelpers: Effect.gen(function* () {
                  recoveries++;
                  yield* Deferred.succeed(recovered, yield* Effect.fiber);
                }),
              },
            },
            (updates) =>
              Effect.gen(function* () {
                yield* updater.publish(a);
                yield* waitFor(updates, "ready");
                const owner = yield* Effect.forkChild(updates[choice]);
                if (stage === "returned") assert.isTrue(yield* Fiber.join(owner));
                else yield* Deferred.await(entered);
                if (stage === "interrupted") yield* Fiber.interrupt(owner);
                assert.strictEqual(updates.current().state.phase, "restarting");
                yield* updater.publish(b);
                yield* waitFor(updates, "ready");
                const early = updates.install;
                yield* updater.emit("error", new Error("handoff failed"));
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.await(owner);
                yield* Effect.yieldNow;
                assert.strictEqual(updates.current().notInstalled?.version, a.version);
                assert.isTrue(Exit.isSuccess(yield* Fiber.await(yield* Deferred.await(recovered))));
                assert.strictEqual(recoveries, 1);
                assert.isFalse(yield* early);
                assert.deepStrictEqual(updates.current().state, {
                  phase: "ready",
                  version: b.version,
                });
                assert.deepStrictEqual(updater.claimed, [a]);
                assert.isTrue(yield* updates.install);
                assert.strictEqual(updater.claimed[1], b);
              }),
          );
        }),
    );

    for (const failure of ["install", "event"] as const) {
      it.effect.each(["0.1.1", "0.1.2"])(
        choice + " preserves a replacement at %s while recording an " + failure + " error",
        (version) =>
          Effect.gen(function* () {
            const a = build("0.1.1", "a");
            const b = build(version, "b");
            const updater = preparedMac();
            const saving = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const recovering = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
            const resume = yield* Deferred.make<void>();
            let recoveries = 0;
            const error = new ElectronUpdaterError({ operation: "install", cause: "broken" });
            const service = ElectronUpdater.of({
              ...updater.service,
              install: (options) =>
                failure === "install" && updater.claimed.at(-1) === a
                  ? Effect.fail(error)
                  : updater.service.install(options),
            });
            yield* withUpdates(
              {
                updater: { ...updater, service },
                options: {
                  restartHelpers: Effect.gen(function* () {
                    recoveries++;
                    yield* Deferred.succeed(recovering, yield* Effect.fiber);
                    yield* Deferred.await(resume);
                  }),
                },
                fileSystem: (real) =>
                  FileSystem.FileSystem.of({
                    ...real,
                    writeFileString: (path, data, options) =>
                      Deferred.succeed(saving, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(real.writeFileString(path, data, options)),
                      ),
                  }),
              },
              (updates) =>
                Effect.gen(function* () {
                  yield* updater.publish(a);
                  yield* waitFor(updates, "ready");
                  const first = yield* Effect.forkChild(updates[choice]);
                  if (failure === "event") {
                    assert.isTrue(yield* Fiber.join(first));
                    yield* updater.emit("error", error);
                  }
                  yield* Deferred.await(saving);
                  yield* updater.publish(b);
                  yield* waitFor(updates, "ready");
                  const duringWrite = updates.install;
                  if (failure === "event") {
                    assert.isFalse(yield* updates.installOnQuit);
                    assert.isFalse(yield* duringWrite);
                  }
                  yield* Deferred.succeed(release, undefined);
                  const recovery = yield* Deferred.await(recovering);
                  const duringRecovery = updates.installOnQuit;
                  yield* updater.emit("error", error);
                  if (failure === "event") {
                    assert.isFalse(yield* updates.install);
                    assert.isFalse(yield* duringRecovery);
                  }
                  yield* Deferred.succeed(resume, undefined);
                  assert.isTrue(Exit.isSuccess(yield* Fiber.await(recovery)));
                  if (failure === "install") assert.isFalse(yield* Fiber.join(first));
                  assert.strictEqual(recoveries, 1);
                  assert.isFalse(yield* duringWrite);
                  assert.isFalse(yield* duringRecovery);
                  assert.strictEqual(updates.current().notInstalled?.version, a.version);
                  assert.deepStrictEqual(updates.current().state, { phase: "ready", version });
                  assert.deepStrictEqual(updater.claimed, [a]);
                  assert.isTrue(yield* updates.install);
                  assert.strictEqual(updater.claimed[1], b);
                }),
            );
          }),
      );
    }
  }

  it.effect("recovers helpers after a failed handoff without restoring the consumed choice", () =>
    Effect.gen(function* () {
      const updater = preparedMac(true);
      let restarts = 0;
      const restartHelpers = Effect.sync(() => {
        restarts++;
      });
      yield* withUpdates({ updater, options: { restartHelpers } }, (updates) =>
        Effect.gen(function* () {
          const a = build("0.1.1", "a");
          yield* updater.publish(a);
          yield* waitFor(updates, "ready");
          const request = updates.install;
          assert.isFalse(yield* request);
          assert.isFalse(yield* request);
          assert.isFalse(yield* updates.installOnQuit);
          assert.strictEqual(restarts, 1);
          assert.strictEqual(updates.current().state.phase, "failed");
          assert.strictEqual(updates.current().notInstalled?.version, a.version);
          assert.deepStrictEqual(updater.claimed, [a]);
        }),
      );
    }),
  );
});

describe("Updates with an injected Beta session", () => {
  const running = "1.0.0-nightly.20261215.1";
  const a = "1.0.0-nightly.20261215.2";
  const b = "1.0.0-nightly.20261215.3";
  const options = { appVersion: running, channelLocked: true };
  const fixture = (holdZip?: () => Promise<void>) => {
    const updater = fakeUpdater();
    const source = {
      provider: "generic",
      channel: "nightly",
      url: "https://updates.example.test/mac/",
    } as const;
    const feed = {
      version: "",
      marker: "a",
      failManifest: false,
      failZip: false,
      checks: 0,
      downloads: 0,
    };
    const session = makeBetaUpdateSession(
      {
        channel: "nightly",
        autoDownload: false,
        autoInstallOnAppQuit: false,
        allowDowngrade: false,
        disableDifferentialDownload: true,
        checkForUpdates: async () => {
          feed.checks++;
          if (feed.failManifest) throw new Error("offline");
          const request = { id: feed.checks, url: source.url + "nightly-mac.yml" };
          session.beforeRequest({ ...request, method: "GET" });
          session.headersReceived({ ...request, statusCode: 200 });
          const version = feed.version;
          const files = ["arm64", "x64"].map((arch) => ({
            url: `Lazurio-App-Beta-${version}-${arch}-mac.zip`,
            size: 12,
            sha512: btoa(feed.marker.repeat(64)),
          }));
          const updateInfo = parseUpdateInfo(
            JSON.stringify({ version, files, releaseDate: "2026-12-15T12:00:00.000Z" }),
            "nightly-mac.yml",
            new URL(request.url),
          );
          return {
            isUpdateAvailable: version !== "",
            updateInfo,
            versionInfo: updateInfo,
            downloadPromise: null,
          };
        },
        downloadUpdate: async () => {
          feed.downloads++;
          if (holdZip && feed.version === b) await holdZip();
          if (feed.failZip) throw new Error("download failed");
          return [`/fixture/Lazurio-App-Beta-${feed.version}-arm64-mac.zip`];
        },
      },
      MACOS_BETA_IDENTITY,
      { source, arch: "arm64", running },
      { ...source, updaterCacheDirName: MACOS_BETA_IDENTITY.updaterCacheDirName },
    );
    return {
      ...updater,
      feed,
      session,
      service: ElectronUpdater.of({ ...updater.service, macPreparation: session }),
    };
  };

  it.effect("finishes empty checks and only publishes the session's accepted download", () => {
    const updater = fixture();
    const { feed } = updater;
    return withUpdates({ updater, options }, (updates) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(updates.current().state.phase, "idle");
        assert.strictEqual(feed.checks, 1);
        yield* updater.emit("update-available", { version: b });
        yield* updater.emit("update-downloaded", { version: b });
        yield* Effect.yieldNow;
        assert.strictEqual(updates.current().state.phase, "idle");
        feed.version = a;
        yield* TestClock.adjust("1 hour");
        assert.deepStrictEqual(updates.current().state, { phase: "ready", version: a });
        yield* updater.emit("update-not-available");
        yield* updater.emit("update-downloaded", { version: b });
        feed.marker = "b";
        yield* updates.check;
        assert.strictEqual(feed.downloads, 1);
        assert.strictEqual(updater.session.current()?.sha512, btoa("a".repeat(64)));
        assert.deepStrictEqual(updates.current().state, { phase: "ready", version: a });
        assert.notInclude(updater.calls, "check");
        assert.notInclude(updater.calls, "download");
      }),
    );
  });

  it.effect(
    "keeps a preparation through a manifest error but drops a failed replacement and reacquires the same version",
    () => {
      const updater = fixture();
      const { feed } = updater;
      return withUpdates({ updater, options }, (updates) =>
        Effect.gen(function* () {
          feed.version = a;
          yield* updates.check;
          assert.strictEqual(updates.current().state.phase, "ready");
          const original = updates.install;
          feed.failManifest = true;
          yield* updates.check;
          assert.deepStrictEqual(updates.current().state, { phase: "ready", version: a });
          feed.failManifest = false;
          feed.failZip = true;
          feed.version = b;
          yield* updates.check;
          assert.strictEqual(updates.current().state.phase, "failed");
          assert.isFalse(yield* updates.installOnQuit);
          feed.failZip = false;
          feed.version = a;
          feed.marker = "b";
          yield* TestClock.adjust("15 seconds");
          assert.strictEqual(feed.downloads, 3);
          assert.strictEqual(updater.session.current()?.sha512, btoa("b".repeat(64)));
          assert.isFalse(yield* original);
          assert.isTrue(yield* updates.install);
          yield* updates.check;
          assert.strictEqual(feed.checks, 4);
          assert.deepStrictEqual(
            updater.calls.filter((call) => call.startsWith("quitForUpdate")),
            ["quitForUpdate relaunch=true"],
          );
        }),
      );
    },
  );
  it.effect(
    "discards provisional events and a late download after an interrupted replacement",
    () => {
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const updater = fixture(() => {
        started.resolve();
        return finish.promise;
      });
      return withUpdates({ updater, options }, (updates) =>
        Effect.gen(function* () {
          updater.feed.version = a;
          yield* updates.check;
          assert.strictEqual(updates.current().state.phase, "ready");
          const original = updates.installOnQuit;
          updater.feed.version = b;
          const checking = yield* Effect.forkChild(updates.check);
          yield* Effect.promise(() => started.promise);
          yield* updater.emit("update-downloaded", { version: b });
          yield* updater.emit("error", new Error("provisional"));
          assert.isFalse(yield* updates.install);
          yield* Fiber.interrupt(checking);
          assert.strictEqual(updates.current().state.phase, "failed");
          finish.resolve();
          yield* updater.emit("update-downloaded", { version: b });
          assert.isFalse(yield* original);
          assert.isUndefined(updater.session.current());
          assert.strictEqual(updates.current().state.phase, "failed");
          yield* TestClock.adjust("15 seconds");
          assert.deepStrictEqual(updates.current().state, { phase: "ready", version: b });
          assert.strictEqual(updater.feed.downloads, 3);
          assert.isFalse(updater.calls.some((call) => call.startsWith("install")));
        }),
      );
    },
  );
});

describe("prepared Mac shutdown", () => {
  it.effect.each([false, true])(
    "keeps the first quit selection even when initially ready is %s",
    (ready) =>
      Effect.gen(function* () {
        const updater = preparedMac();
        let closing = false;
        const isQuitting = () => closing;
        yield* withUpdates({ updater, options: { isQuitting } }, (updates) =>
          Effect.gen(function* () {
            if (ready) {
              yield* updater.publish(build("0.1.1", "a"));
              yield* waitFor(updates, "ready");
            }
            closing = true;
            const original = updates.installOnQuit;
            yield* updater.publish(build("0.1.2", "b"));
            yield* waitFor(updates, "ready");
            assert.isFalse(yield* original);
            assert.isFalse(yield* updates.install);
            assert.deepStrictEqual(updater.claimed, []);
          }),
        );
      }),
  );

  it.effect("rechecks a missed idle change for cleanup and never treats time as a hold", () =>
    Effect.gen(function* () {
      const updater = preparedMac();
      const { activity, state } = yield* fakeActivity;
      state.idle = false;
      yield* withUpdates({ updater, activity }, (updates) =>
        Effect.gen(function* () {
          const hold = updates.holdForQuit;
          assert.isDefined(hold);
          if (!hold) return;
          const cleanup = yield* Effect.forkChild(Effect.scoped(hold));
          yield* TestClock.adjust("30 seconds");
          assert.isUndefined(cleanup.pollUnsafe());
          state.idle = true;
          yield* TestClock.adjust(29999);
          assert.isUndefined(cleanup.pollUnsafe());
          yield* TestClock.adjust(1);
          assert.isTrue(yield* Fiber.join(cleanup));
          assert.isFalse(state.held);
          assert.deepStrictEqual(updater.claimed, []);
        }),
      );
    }),
  );

  it.effect("leaves an unreachable helper without a claim and releases the joined quit", () =>
    Effect.gen(function* () {
      const updater = preparedMac();
      const { activity, state } = yield* fakeActivity;
      state.idle = false;
      yield* withUpdates(
        { updater, activity, options: { stopHelpers: Effect.die("no hold") } },
        (updates) =>
          Effect.gen(function* () {
            yield* updater.publish(build("0.1.1", "a"));
            yield* waitFor(updates, "ready");
            const owner = yield* Effect.forkChild(updates.install);
            yield* waitFor(updates, "installing");
            const join = yield* Effect.forkChild(updates.installOnQuit);
            yield* TestClock.adjust(1);
            state.reachable = false;
            yield* TestClock.adjust("30 seconds");
            assert.isDefined(owner.pollUnsafe());
            assert.isFalse(yield* Fiber.join(owner));
            assert.isFalse(yield* Fiber.join(join));
            assert.strictEqual(updates.current().state.phase, "ready");
            assert.deepStrictEqual(updater.claimed, []);
          }),
      );
    }),
  );
});
