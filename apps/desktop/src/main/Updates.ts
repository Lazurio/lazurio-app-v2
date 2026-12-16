import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type {
  UpdateNotInstalled,
  UpdateState,
  UpdatesOffReason,
  UpdatesStatus,
} from "../shared/bridge.ts";
import type { Preparation } from "./BetaUpdateSession.ts";
import { DeviceActivity, type DeviceActivityShape } from "./DeviceActivity.ts";
import { encodeMarker } from "./QuietInstall.ts";
import { encodeReady } from "./StartInstall.ts";
import { applyChannel, ElectronUpdater } from "./ElectronUpdater.ts";
import {
  encodeSettings,
  isOffered,
  hasReleaseVersionShape,
  runsAtLeast,
  settingsFrom,
  type UpdateChannel,
} from "./UpdateChannel.ts";

// The app's updater (docs/adr/0005, points 4 and 5), after the fork's DesktopUpdates
// (Lazurio/t3code, apps/desktop/src/updates). It runs only in a packaged app, checks 15 seconds
// after start and then every hour, downloads an update of the selected channel in the background,
// and installs it only once no agent works on the computer and the helpers have stopped.

const FIRST_CHECK = "15 seconds";
const CHECK_EVERY = "1 hour";
// A fallback for an idle change that came before the updater listened for it.
const IDLE_RECHECK = "30 seconds";

export type { UpdateState, UpdatesStatus } from "../shared/bridge.ts";

// The channel does not change while an install runs: it would end the install's state, and a quit
// would no longer wait for the attempt (quitDecision).
class UpdateChannelBusy extends Schema.TaggedError<UpdateChannelBusy>()("UpdateChannelBusy", {
  phase: Schema.String,
}) {
  override get message(): string {
    return `the update channel does not change while the app is ${this.phase}`;
  }
}

class UpdateChannelLocked extends Schema.TaggedError<UpdateChannelLocked>()(
  "UpdateChannelLocked",
  {},
) {
  override get message(): string {
    return "the update channel is fixed for this build";
  }
}

// The Device helper did not confirm, after the helpers stopped, that no tool can still run
// (docs/adr/0006, point 7): nothing installs and the helpers start again.
class DeviceNotStopped extends Schema.TaggedError<DeviceNotStopped>()("DeviceNotStopped", {}) {
  override get message(): string {
    return "the Device helper did not confirm that every agent's work ended";
  }
}

// A quiet install found an agent at work: the update stays ready for a later calm.
class AgentWorking extends Schema.TaggedError<AgentWorking>()("AgentWorking", {}) {
  override get message(): string {
    return "an agent works on the computer";
  }
}

// The person came back while a quiet install waited for the computer: nothing installs.
class QuietEnded extends Schema.TaggedError<QuietEnded>()("QuietEnded", {}) {
  override get message(): string {
    return "the app is in use again";
  }
}

class UpdateSettingsError extends Schema.TaggedError<UpdateSettingsError>()("UpdateSettingsError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `the update settings could not be saved to ${this.path}`;
  }
}

export interface UpdatesOptions {
  readonly appVersion: string;
  readonly packaged: boolean;
  // Why this system cannot update the app by itself, if it cannot (docs/adr/0005, point 7).
  readonly unsupported: Option.Option<UpdatesOffReason>;
  // `<userData>/updates.json`.
  readonly settingsPath: string;
  // `<userData>/update-not-installed.json`: the ready update a quit could not install.
  readonly notInstalledPath?: string;
  // Where a quiet install notes the versions it leaves and installs (QuietInstall.MARKER_FILE).
  readonly quietMarkerPath?: string;
  // A quiet install of this version did not apply before this start: it is remembered as an
  // update that could not install, so no later start tries it quietly again (leftForPerson).
  readonly quietNotApplied?: string;
  // Stops every helper and waits for it to exit. On Windows a running helper keeps its .exe locked,
  // and the installer would fail.
  readonly stopHelpers: Effect.Effect<void>;
  // After a failed install, brings the stopped helpers back.
  readonly restartHelpers: Effect.Effect<void>;
  // A prepared Mac quit has already selected its update, including no update.
  readonly isQuitting?: () => boolean;
  // Windows: a ready update installs at the app's next start, before any window, and a quit only
  // quits (StartInstall.ts). Each downloaded version is noted here for that start.
  readonly installAtStart?: { readonly readyPath: string };
  // Whether a channel has a release, asked after a failed check: Some(false) only when its feed
  // confirms none (ReleaseFeed.channelHasRelease), none when that is not known.
  readonly channelHasRelease?: (channel: UpdateChannel) => Effect.Effect<Option.Option<boolean>>;
  // Locks the build against switching update channels: ignores updates.json overrides and refuses setChannel.
  readonly channelLocked?: boolean;
  // Keeps self-updates completely inactive with zero updater calls even when signed (e.g. K1 Beta).
  readonly disabled?: boolean;
}

export interface Updates {
  readonly current: () => UpdatesStatus;
  readonly changes: Stream.Stream<UpdatesStatus>;
  readonly check: Effect.Effect<void>;
  readonly setChannel: (
    channel: UpdateChannel,
  ) => Effect.Effect<void, UpdateSettingsError | UpdateChannelBusy | UpdateChannelLocked>;
  // The window's Restart: installs a downloaded update and starts the new version, `true` when the
  // app quits to install it, `false` when there is none or the install failed.
  readonly install: Effect.Effect<boolean>;
  // The install of a quit: as `install`, but the app stays closed after it, and `false` at once
  // while the Device helper cannot be reached, so the update stays downloaded for a later quit. A
  // quit during an install joins that install. It leaves alone an update that could not install
  // before (notInstalled) until the person asks again or a newer version is ready.
  readonly installOnQuit: Effect.Effect<boolean>;
  // Only an injected Mac preparation needs a final hold when its selection did not install.
  readonly holdForQuit?: Effect.Effect<boolean, never, Scope.Scope>;
  // The install while nobody uses the app on Windows (QuietInstall.ts): as the window's Restart, but
  // it asks the Device helper's lock once, and asks `stillQuiet` again once it holds it, right
  // before it stops anything. While an agent works or once the app is in use again it installs
  // nothing and the update stays ready; `true` when the app quits to install.
  readonly installQuietly: (stillQuiet: Effect.Effect<boolean>) => Effect.Effect<boolean>;
  // Whether the ready update could not install before, so a quiet install leaves it alone.
  readonly leftForPerson: () => boolean;
  // Whether a quit leaves the ready update alone (quitDecision): one that could not install
  // before, and on Windows every one, which installs at the next start.
  readonly quitLeavesUpdate: () => boolean;
  // The update that could not install, while nobody has seen it said: each start says so until
  // the person saw it.
  readonly unnoticed: () => Option.Option<UpdateNotInstalled>;
  // The person saw it said, in the strip's label of a shown window or behind its "?": later
  // starts keep quiet about this failure.
  readonly markNoticed: Effect.Effect<void>;
}

// What quitting the app does to an update (main.ts, before-quit): a ready update installs first,
// a quit while an install waits joins that install, and anything else quits. While the Device
// helper cannot be reached nothing could install, so the quit goes through.
export const quitDecision = (
  phase: UpdateState["phase"],
  deviceReachable = true,
  leftForPerson = false,
): "install" | "wait" | "quit" =>
  !deviceReachable
    ? "quit"
    : phase === "ready"
      ? leftForPerson
        ? "quit"
        : "install"
      : phase === "installing"
        ? "wait"
        : "quit";

// macOS's Authorization Services errors (-60005 denied, -60006 cancelled…): the install needed an
// administrator, which on a Mac means an app in a folder the person cannot write.
const AUTHORIZATION = /OSStatus error -600\d\d/u;

const NotInstalledFile = Schema.Struct({
  version: Schema.String,
  reason: Schema.Literals(["administrator", "failed"]),
  noticed: Schema.Boolean,
});
const decodeNotInstalled = Schema.decodeUnknownOption(Schema.fromJsonString(NotInstalledFile));

// electron-updater's UpdateInfo, of which the updater reads only the version.
const decodeVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }));

const describe = (value: unknown): string =>
  value instanceof Error ? value.message : "electron-updater reported an error";

// The state a failed check or an updater error leaves: no release when the channel's feed
// confirms it has none (ReleaseFeed), a failure otherwise, network and feed failures among them.
export const failureState = (hasRelease: Option.Option<boolean>, problem: string): UpdateState =>
  Option.isSome(hasRelease) && !hasRelease.value
    ? { phase: "no-release" }
    : { phase: "failed", problem };

// A missed idle notification only prompts another request. A lost helper cannot grant a
// hold. The prepared Mac path can still finish cleanup without installing in that case.
const holdComputer = Effect.fn("Updates.holdComputer")(function* (
  activity: DeviceActivityShape,
  stopOnLoss: boolean,
) {
  while (true) {
    if (stopOnLoss && !(yield* activity.reachable)) return false;
    if (yield* activity.holdForUpdate) return true;
    yield* activity.idleChanges.pipe(
      Stream.filter((idle) => idle),
      Stream.runHead,
      Effect.flatMap((idle) => (Option.isSome(idle) ? Effect.void : Effect.never)),
      Effect.timeoutOrElse({ duration: IDLE_RECHECK, orElse: () => Effect.void }),
    );
  }
});

export const make = Effect.fn("Updates.make")(function* (options: UpdatesOptions) {
  const updater = yield* ElectronUpdater;
  const fileSystem = yield* FileSystem.FileSystem;
  const activity = yield* DeviceActivity;
  const settings = settingsFrom(
    options.channelLocked
      ? Option.none()
      : yield* fileSystem.readFileString(options.settingsPath).pipe(Effect.option),
    options.appVersion,
  );
  const disabled =
    options.disabled === true ||
    (options.channelLocked === true && !hasReleaseVersionShape(options.appVersion));
  const off: Option.Option<UpdatesOffReason> = options.packaged
    ? options.unsupported
    : Option.some("unpackaged");
  const inactive = Option.isSome(off) || disabled;
  // The update a quit could not install. A start that already runs it, or a newer build, forgets it.
  const notInstalledPath = options.notInstalledPath;
  let memory =
    notInstalledPath === undefined
      ? Option.none<typeof NotInstalledFile.Type>()
      : decodeNotInstalled(
          Option.getOrUndefined(
            yield* fileSystem.readFileString(notInstalledPath).pipe(Effect.option),
          ),
        );
  if (
    notInstalledPath !== undefined &&
    Option.isSome(memory) &&
    runsAtLeast(options.appVersion, memory.value.version)
  ) {
    memory = Option.none();
    yield* fileSystem.remove(notInstalledPath, { force: true }).pipe(Effect.ignore);
  }
  let latest: UpdatesStatus = {
    channel: settings.channel,
    ...(options.installAtStart === undefined ? {} : { installsAtStart: true as const }),
    state: Option.match(off, {
      onNone: (): UpdateState => (disabled ? { phase: "no-release" } : { phase: "idle" }),
      onSome: (reason): UpdateState => ({ phase: "off", reason }),
    }),
    ...Option.match(memory, {
      onNone: () => ({}),
      onSome: ({ version, reason }) => ({ notInstalled: { version, reason } }),
    }),
  };
  const status = yield* SubscriptionRef.make(latest);
  const setStatus = (next: UpdatesStatus) =>
    Effect.suspend(() => {
      latest = next;
      return SubscriptionRef.set(status, next);
    });
  const setState = (state: UpdateState) => setStatus({ ...latest, state });

  const saveMemory = (file: typeof NotInstalledFile.Type) =>
    notInstalledPath === undefined
      ? Effect.void
      : fileSystem
          .writeFileString(notInstalledPath, JSON.stringify(file))
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("the update that did not install could not be noted", error),
            ),
          );
  // A quit or a Restart could not install `version`: the next quits leave it alone.
  const remember = (version: string, error: unknown) =>
    Effect.suspend(() => {
      const reason = AUTHORIZATION.test(describe(error)) ? "administrator" : "failed";
      const file = { version, reason, noticed: false } as const;
      memory = Option.some(file);
      latest = { ...latest, notInstalled: { version, reason } };
      return saveMemory(file).pipe(
        Effect.andThen(Effect.logWarning("update not installed", { version, reason })),
      );
    });
  const leftForPerson = () =>
    latest.state.phase === "ready" && latest.notInstalled?.version === latest.state.version;

  const offered = (version: string) =>
    isOffered({ running: options.appVersion, offered: version, channel: latest.channel });

  const setUpdaterChannel = (channel: UpdateChannel) => applyChannel(updater, channel);

  // A failed check: no release when the channel's feed confirms it has none, a failure otherwise.
  // The failure shows at once; the feed's answer turns it into no release only while that same
  // failure is still the status: a newer state or another channel since then discards the answer.
  const failed = (problem: string) =>
    Effect.suspend(() => {
      const failure: UpdatesStatus = { ...latest, state: { phase: "failed", problem } };
      return setStatus(failure).pipe(
        Effect.andThen(options.channelHasRelease?.(failure.channel) ?? Effect.succeedNone),
        Effect.flatMap((hasRelease) =>
          latest === failure ? setState(failureState(hasRelease, problem)) : Effect.void,
        ),
      );
    });

  // A replacement may already be ready while the original handoff still owns the
  // updater's untagged error events, including through helper recovery.
  const hasPreparedAttempt = () => Option.getOrUndefined(attempt)?.expected !== undefined;
  const check = Effect.suspend(() => {
    if (inactive || hasPreparedAttempt()) return Effect.void;
    const phase = latest.state.phase;
    if (phase !== "ready" && phase !== "idle" && phase !== "failed" && phase !== "no-release")
      return Effect.void;

    const look = Effect.suspend(() => {
      if (latest.state.phase !== phase || hasPreparedAttempt()) return Effect.void;
      if (mac?.check) {
        const previous = mac.current();
        const ready = previous && mac.isPrepared(previous) ? previous : undefined;
        // The session owns both requests. Even an interrupted cache lookup can displace
        // the previous preparation. Reconcile before releasing the transition permit.
        const request = mac.check(ready?.version);
        return (
          phase === "ready"
            ? request
            : setState({ phase: "checking" }).pipe(Effect.andThen(request))
        ).pipe(
          Effect.onExit((exit) => {
            const next = Exit.isSuccess(exit) ? Option.getOrElse(exit.value, () => ready) : ready;
            if (next && mac.isPrepared(next) && offered(next.version)) {
              if (latest.state.phase === "ready" && latest.state.version === next.version)
                return Effect.void;
              return setState({ phase: "ready", version: next.version });
            }
            return Exit.isSuccess(exit) && Option.isNone(exit.value)
              ? setState({ phase: "idle" })
              : setState({ phase: "failed", problem: "electron-updater failed to check" });
          }),
          Effect.ignore,
        );
      }
      const request =
        phase === "ready"
          ? updater.checkForUpdates
          : setState({ phase: "checking" }).pipe(Effect.andThen(updater.checkForUpdates));
      return request.pipe(
        Effect.catch((error) => {
          const nowReady = latest.state.phase === "ready";
          return phase === "ready" || (mac && nowReady)
            ? Effect.logWarning("no newer update than the ready one could be found", error.message)
            : failed(error.message);
        }),
      );
    });
    // With an injected preparation even the initial check can announce a ready
    // object before its promise settles. Keep its turn until the answer arrives.
    return mac || phase === "ready" ? Semaphore.withPermit(transitions, look) : look;
  }).pipe(Effect.withSpan("Updates.check"));

  const onAvailable = (info: unknown) =>
    Effect.suspend(() => {
      const version = decodeVersion(info);
      const ready = latest.state;
      // A late answer of a look while ready never touches an install under way.
      if (hasPreparedAttempt() || ready.phase === "installing" || ready.phase === "restarting")
        return Effect.void;
      // While an update is ready, only a newer one of the channel replaces it.
      if (
        ready.phase === "ready" &&
        (Option.isNone(version) ||
          !isOffered({
            running: ready.version,
            offered: version.value.version,
            channel: latest.channel,
          }))
      ) {
        return Effect.void;
      }
      if (Option.isNone(version) || !offered(version.value.version)) {
        return Effect.logInfo(
          "ignoring an update outside the channel or below the running build",
        ).pipe(Effect.andThen(setState({ phase: "idle" })));
      }
      return setState({ phase: "downloading", version: version.value.version }).pipe(
        Effect.andThen(updater.downloadUpdate),
        Effect.catch((error) => setState({ phase: "failed", problem: error.message })),
      );
    });

  // The downloaded version, a hint for the next start to ask electron-updater for it
  // (StartInstall.READY_FILE).
  const noteReady = (version: string) =>
    options.installAtStart === undefined
      ? Effect.void
      : fileSystem
          .writeFileString(options.installAtStart.readyPath, encodeReady({ version }))
          .pipe(Effect.ignore);
  const onDownloaded = (info: unknown) =>
    Effect.suspend(() => {
      const version = decodeVersion(info);
      if (Option.isNone(version) || !offered(version.value.version))
        return setState({ phase: "idle" });
      return noteReady(version.value.version).pipe(
        Effect.andThen(setState({ phase: "ready", version: version.value.version })),
        Effect.andThen(
          Effect.logInfo("update ready").pipe(
            Effect.annotateLogs({ version: version.value.version }),
          ),
        ),
      );
    });

  // One install at a time: every call while it runs waits for the same attempt, so a second quit or
  // a closed window never ends the app before the install is safe or has failed. Starting an
  // install and changing the channel take turns (transitions), so neither overwrites the other.
  const transitions = Semaphore.makeUnsafe(1);
  const mac = inactive || options.installAtStart ? undefined : updater.macPreparation;
  let attempt: Option.Option<{
    readonly done: Deferred.Deferred<boolean>;
    readonly handoff?: Extract<UpdateState, { phase: "restarting" }>;
    readonly recovering?: "owner" | "event";
    readonly expected: Preparation | undefined;
  }> = Option.none();

  // A displaced selection is not an installation failure. Preserve a replacement
  // already published by the session, even if its version number did not change.
  const displaced = Effect.suspend(() => {
    if (latest.state.phase !== "installing") return Effect.void;
    const next = mac?.current();
    return next && mac?.isPrepared(next) && offered(next.version)
      ? setState({ phase: "ready", version: next.version })
      : setState({ phase: "idle" });
  });
  // Releasing the device or saving the failure can outlast the failed preparation.
  // Publish its record without replacing a newly announced, still usable selection.
  const installFailed = (expected: Preparation | undefined, problem: string) =>
    Effect.suspend(() => {
      if (expected && mac && latest.state.phase === "ready") {
        const next = mac.current();
        if (
          next &&
          next !== expected &&
          next.version === latest.state.version &&
          mac.isPrepared(next)
        ) {
          return setStatus(latest);
        }
      }
      return setState({ phase: "failed", problem });
    });
  // An error event can arrive after the attempt already returned true. Keep its slot
  // through recovery, but never let a new gesture inherit that earlier success.
  const recoverInstall = Effect.fn("Updates.recoverInstall")((
    expected: Preparation | undefined,
    failure: Effect.Effect<void>,
    source: "owner" | "event",
  ) => {
    const recover = failure.pipe(Effect.andThen(options.restartHelpers));
    if (!expected) return recover;
    const owner = Option.getOrUndefined(attempt);
    if (owner?.expected !== expected || owner.recovering) return Effect.void;
    attempt = Option.some({ ...owner, recovering: source });
    // The owner settles its own waiters and releases its slot in installWith.
    if (source === "owner") return recover;
    return recover.pipe(
      // The event can beat the owner's device release, even on interruption.
      Effect.andThen(Effect.exit(Deferred.await(owner.done))),
      Effect.andThen(
        Effect.sync(() => {
          attempt = Option.none();
        }),
      ),
    );
  });
  // A quiet install notes its versions; a failed one removes the note again.
  const quietMarkerPath = options.quietMarkerPath;
  const writeQuietMarker = (version: string) =>
    quietMarkerPath === undefined
      ? Effect.void
      : fileSystem.writeFileString(
          quietMarkerPath,
          encodeMarker({ from: options.appVersion, to: version }),
        );
  const removeQuietMarker =
    quietMarkerPath === undefined
      ? Effect.void
      : fileSystem.remove(quietMarkerPath, { force: true }).pipe(Effect.ignore);
  // A quit installs and the app stays closed; only the window's Restart and a quiet install start
  // the new version. A quiet install asks for the computer once instead of waiting for it.
  const runInstall = (
    version: string,
    relaunch: boolean,
    stillQuiet: Option.Option<Effect.Effect<boolean>>,
    expected: Preparation | undefined,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (Option.isSome(stillQuiet)) {
          if (!(yield* activity.holdForUpdate)) return yield* new AgentWorking();
          yield* writeQuietMarker(version);
          if (!(yield* stillQuiet.value)) return yield* new QuietEnded();
        } else if (!(yield* holdComputer(activity, expected !== undefined))) {
          return yield* Effect.as(displaced, false);
        }
        if (expected && !mac?.isPrepared(expected)) return yield* Effect.as(displaced, false);
        yield* options.stopHelpers;
        if (!(yield* activity.confirmStopped)) return yield* new DeviceNotStopped();
        const handoff = Effect.gen(function* () {
          yield* updater.install({ isSilent: true, isForceRunAfter: relaunch });
          const restarting = { phase: "restarting", version } as const;
          // A download can replace the visible status before this handoff reports an error.
          if (expected && Option.isSome(attempt) && attempt.value.expected === expected) {
            attempt = Option.some({ ...attempt.value, handoff: restarting });
          }
          yield* setState(restarting);
          yield* updater.quitForUpdate({ relaunch });
        });
        if (!expected || !mac) return yield* Effect.as(handoff, true);
        // Only the session can claim the original object, at the point of use.
        return yield* Effect.as(mac.usePrepared(expected, handoff), true);
      }),
    ).pipe(
      // A quiet install that found an agent at work changed nothing: the update stays ready.
      Effect.catchTags({
        AgentWorking: () =>
          setState({ phase: "ready", version }).pipe(
            Effect.andThen(Effect.logInfo("updates: a quiet install waits, an agent works")),
            Effect.as(false),
          ),
        QuietEnded: () =>
          removeQuietMarker.pipe(
            Effect.andThen(setState({ phase: "ready", version })),
            Effect.andThen(Effect.logInfo("updates: a quiet install stops, the app is in use")),
            Effect.as(false),
          ),
      }),
      // After a failed install, the helpers come back (on a quit, the app just ends).
      Effect.catch((error) => {
        if (
          error._tag === "BetaUpdateCheckError" ||
          (error._tag === "DeviceNotStopped" && expected && !mac?.isPrepared(expected))
        ) {
          return recoverInstall(expected, displaced, "owner").pipe(Effect.as(false));
        }
        const failure = (Option.isSome(stillQuiet) ? removeQuietMarker : Effect.void).pipe(
          Effect.andThen(
            error._tag === "DeviceNotStopped" ? Effect.void : remember(version, error),
          ),
          Effect.andThen(installFailed(expected, error.message)),
        );
        return recoverInstall(expected, failure, "owner").pipe(Effect.as(false));
      }),
    );
  // Squirrel.Mac prepares a Mac's install only after quitForUpdate, and may ask for an
  // administrator first; an error then is the install failing, with the helpers already stopped.
  const onError = (error: unknown) =>
    Effect.suspend(() => {
      const owner = Option.getOrUndefined(attempt);
      if (owner?.recovering) return Effect.void;
      const state = owner?.handoff ?? latest.state;
      // An updater's error while an update is ready (a look for a newer one) leaves it ready.
      if (state.phase === "ready" || state.phase === "installing") {
        return Effect.logWarning("the updater failed while an update is ready", describe(error));
      }
      if (state.phase !== "restarting") return failed(describe(error));
      const expected = owner?.expected;
      if (!expected) attempt = Option.none();
      return recoverInstall(
        expected,
        remember(state.version, error).pipe(
          Effect.andThen(installFailed(expected, describe(error))),
        ),
        "event",
      );
    });
  type InstallStep =
    | { readonly kind: "join"; readonly done: Deferred.Deferred<boolean> }
    | { readonly kind: "none" }
    | {
        readonly kind: "start";
        readonly version: string;
      };
  const beginInstall = (expected: Preparation | undefined, done: Deferred.Deferred<boolean>) =>
    Semaphore.withPermit(
      transitions,
      Effect.suspend((): Effect.Effect<InstallStep> => {
        if (Option.isSome(attempt)) {
          if (attempt.value.recovering || (expected && expected !== attempt.value.expected))
            return Effect.succeed({ kind: "none" });
          return Effect.succeed({ kind: "join", done: attempt.value.done });
        }
        const state = latest.state;
        if (state.phase !== "ready") return Effect.succeed({ kind: "none" });
        if (expected && (expected.version !== state.version || !mac?.isPrepared(expected))) {
          return Effect.succeed({ kind: "none" });
        }
        attempt = Option.some({ done, expected });
        return setState({ phase: "installing", version: state.version }).pipe(
          Effect.as<InstallStep>({ kind: "start", version: state.version }),
        );
      }),
    );
  // A call that joins an install already under way keeps that install's relaunch.
  const installWith = (
    relaunch: boolean,
    stillQuiet: Option.Option<Effect.Effect<boolean>> = Option.none(),
    expected?: Preparation,
  ) =>
    Effect.suspend(() => {
      // Only this execution can publish this Deferred. A waiter leaving never settles its owner.
      const done = Deferred.makeUnsafe<boolean>();
      return beginInstall(expected, done).pipe(
        Effect.flatMap((step) => {
          if (step.kind === "join") return Deferred.await(step.done);
          if (step.kind === "none") return Effect.succeed(false);
          return runInstall(step.version, relaunch, stillQuiet, expected);
        }),
        // Register cleanup before publishing the attempt. A prepared owner's interruption
        // is not permission to quit while work is active. Keep that slot spent.
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (!expected && Exit.isFailure(exit)) return Effect.void;
            if (
              Exit.isSuccess(exit) &&
              !exit.value &&
              Option.isSome(attempt) &&
              attempt.value.recovering !== "event" &&
              attempt.value.done === done
            ) {
              attempt = Option.none();
            }
            return Deferred.done(done, exit);
          }),
        ),
      );
    }).pipe(Effect.withSpan("Updates.install"));
  const install = installWith(true);
  const installQuietly = (stillQuiet: Effect.Effect<boolean>) =>
    installWith(true, Option.some(stillQuiet));
  // A quiet install that did not apply is remembered once, like an install that failed.
  const quietNotApplied = options.quietNotApplied;
  if (
    quietNotApplied !== undefined &&
    !runsAtLeast(options.appVersion, quietNotApplied) &&
    !(Option.isSome(memory) && memory.value.version === quietNotApplied)
  ) {
    yield* remember(quietNotApplied, new Error("a quiet install did not apply"));
    yield* setStatus(latest);
  }

  const setChannel = Effect.fn("Updates.setChannel")(function* (channel: UpdateChannel) {
    if (options.channelLocked) return yield* new UpdateChannelLocked();
    // The whole change takes its turn with starting an install (transitions).
    const changed = yield* Semaphore.withPermit(
      transitions,
      Effect.gen(function* () {
        if (channel === latest.channel) return false;
        const phase = latest.state.phase;
        if (phase === "installing" || phase === "restarting") {
          return yield* new UpdateChannelBusy({ phase });
        }
        yield* fileSystem
          .writeFileString(options.settingsPath, encodeSettings({ channel }))
          .pipe(
            Effect.mapError(
              (cause) => new UpdateSettingsError({ path: options.settingsPath, cause }),
            ),
          );
        // The version noted for the next start was of the other channel.
        if (options.installAtStart !== undefined) {
          yield* fileSystem
            .remove(options.installAtStart.readyPath, { force: true })
            .pipe(Effect.ignore);
        }
        const state: UpdateState = latest.state.phase === "off" ? latest.state : { phase: "idle" };
        yield* setStatus({ ...latest, channel, state });
        if (state.phase === "off") return false;
        yield* setUpdaterChannel(channel);
        return true;
      }),
    );
    if (changed) yield* check;
  });

  if (!inactive) {
    const services = yield* Effect.context<never>();
    const run = (effect: Effect.Effect<void>) => {
      Effect.runForkWith(services)(effect);
    };
    // The updater downloads and installs only on its own steps below.
    yield* updater.setAutoDownload(false);
    yield* updater.setAutoInstallOnAppQuit(false);
    yield* setUpdaterChannel(latest.channel);
    if (!mac?.check) {
      yield* updater.on("update-available", (info) => run(onAvailable(info)));
      // A look for a newer update than the ready one finds none: the ready one stays.
      yield* updater.on("update-not-available", () => {
        const phase = latest.state.phase;
        run(
          phase === "ready" || phase === "installing" || phase === "restarting"
            ? Effect.void
            : setState({ phase: "idle" }),
        );
      });
      yield* updater.on("update-downloaded", (info) => run(onDownloaded(info)));
    }
    yield* updater.on("error", (error) => {
      // Session checks report failures through their result. Keep the original
      // handoff's error listener for failures after the request returned.
      if (!mac?.check || Option.getOrUndefined(attempt)?.handoff) run(onError(error));
    });
    yield* Effect.sleep(FIRST_CHECK).pipe(
      Effect.andThen(check.pipe(Effect.repeat(Schedule.spaced(CHECK_EVERY)))),
      Effect.forkScoped,
    );
  }

  const updates: Updates = {
    current: () => latest,
    changes: SubscriptionRef.changes(status),
    check,
    setChannel,
    install,
    installQuietly,
    leftForPerson,
    quitLeavesUpdate: () =>
      latest.state.phase === "ready" && (options.installAtStart !== undefined || leftForPerson()),
    unnoticed: () =>
      Option.isNone(memory) || memory.value.noticed
        ? Option.none()
        : Option.some({ version: memory.value.version, reason: memory.value.reason }),
    markNoticed: Effect.suspend(() => {
      if (Option.isNone(memory) || memory.value.noticed) return Effect.void;
      const file = { version: memory.value.version, reason: memory.value.reason, noticed: true };
      memory = Option.some(file);
      return saveMemory(file);
    }),
    // An install already under way stopped the helpers itself, so the quit joins it.
    installOnQuit: Effect.suspend(() =>
      options.installAtStart !== undefined && Option.isNone(attempt)
        ? Effect.logInfo("the app quits; a ready update installs at its next start").pipe(
            Effect.as(false),
          )
        : Option.isSome(attempt)
          ? installWith(false)
          : leftForPerson()
            ? Effect.logInfo("the app quits without the update that did not install before").pipe(
                Effect.as(false),
              )
            : activity.reachable.pipe(
                Effect.flatMap((reachable) =>
                  reachable
                    ? installWith(false)
                    : Effect.logWarning(
                        "the app quits without installing the update: the Device helper cannot be reached",
                      ).pipe(Effect.as(false)),
                ),
              ),
    ),
  };
  if (!mac) return updates;
  // Read once at the caller's gesture, before dispatch, reachability or transitions.
  const selected = (relaunch: boolean): Effect.Effect<boolean> => {
    if (Option.isSome(attempt)) {
      const { recovering, handoff, done } = attempt.value;
      // A gesture on a replacement must never inherit the previous handoff's result.
      if (recovering === "event" || ((recovering || handoff) && latest.state.phase === "ready")) {
        return Effect.succeed(false);
      }
      return Deferred.await(done);
    }
    const state = latest.state;
    if (state.phase !== "ready" || (!relaunch && leftForPerson())) return Effect.succeed(false);
    const expected = mac.current();
    if (!expected || expected.version !== state.version || !mac.isPrepared(expected)) {
      return Effect.succeed(false);
    }
    const request = installWith(relaunch, Option.none(), expected);
    return relaunch
      ? request
      : activity.reachable.pipe(
          Effect.flatMap((reachable) => (reachable ? request : Effect.succeed(false))),
        );
  };
  return {
    ...updates,
    holdForQuit: holdComputer(activity, true),
    get install() {
      // The menu and IPC use this same getter. Neither can replace a pending quit.
      if (options.isQuitting?.()) return Effect.succeed(false);
      return selected(true);
    },
    get installOnQuit() {
      return selected(false);
    },
  };
});
