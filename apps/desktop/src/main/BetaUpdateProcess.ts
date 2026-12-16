import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { autoUpdater, MacUpdater } from "electron-updater";

import { acceptsBetaUpdateConfig, type BetaUpdateHost } from "./BetaUpdatePolicy.ts";
import { makeBetaUpdateSession } from "./BetaUpdateSession.ts";
import { ElectronUpdater, ElectronUpdaterError, layer } from "./ElectronUpdater.ts";
import * as Handoff from "./MacUpdateHandoff.ts";
import * as Updates from "./Updates.ts";

// The process must reserve the updater and both webRequest slots exclusively before entry.
// Reconnecting invalidates the current check. It never constructs a second service.
let claimed = false;

// Removing our own callback is idempotent. Allow one more removal if a
// synchronous exception left it installed. Never retry a request.
const removeListener = (remove: () => void) => {
  try {
    remove();
  } catch {
    remove();
  }
};

// A setter can throw after registering the callback. Roll it back on either path.
const register = (attach: () => void, detach: () => void) => {
  const release = Effect.sync(detach).pipe(
    Effect.catchCause(() => Effect.logWarning("Could not release an update listener")),
  );
  return Effect.acquireRelease(
    Effect.try({
      try: attach,
      catch: (cause) => new ElectronUpdaterError({ operation: "check", cause }),
    }).pipe(Effect.onError(() => release)),
    () => release,
  );
};

export const make = Effect.fn("BetaUpdateProcess.make")(function* (
  options: Updates.UpdatesOptions,
  input: {
    readonly identity: unknown;
    readonly host: BetaUpdateHost;
    readonly config: unknown;
    readonly native: Parameters<typeof Handoff.layerForProcess>[0];
    readonly replyLimit: () => AbortSignal;
    readonly connection: {
      readonly onChange: (listener: () => void) => void;
      readonly offChange: (listener: () => void) => void;
    };
  },
) {
  const ordinary = yield* ElectronUpdater.pipe(Effect.provide(layer));
  const mac = autoUpdater;
  if (
    claimed ||
    !(mac instanceof MacUpdater) ||
    !options.packaged ||
    options.disabled ||
    !options.channelLocked ||
    options.installAtStart ||
    Option.isSome(options.unsupported) ||
    input.host.running !== options.appVersion ||
    input.host.source.channel !== "nightly" ||
    !acceptsBetaUpdateConfig(input.identity, input.host, input.config)
  ) {
    return yield* new ElectronUpdaterError({ operation: "check", cause: "unavailable" });
  }
  claimed = true;
  const owner = yield* Scope.fork(yield* Effect.scope, "sequential");
  if (owner.state._tag === "Closed") {
    return yield* new ElectronUpdaterError({ operation: "check", cause: "closed" });
  }
  // Scope.close marks the owner Closed before running its finalizers. Neither the
  // abort signal nor listener removal is a synchronous indication of ownership.
  const ownerOpen = () => owner.state._tag !== "Closed";
  const session = makeBetaUpdateSession(mac, input.identity, input.host, input.config, ownerOpen);
  const requireOwner = () => {
    if (!ownerOpen()) throw new Error("Update owner closed");
  };
  const open = Effect.gen(function* () {
    const web = mac.netSession.webRequest;
    const previous = mac.disableDifferentialDownload;
    yield* register(
      () => {
        requireOwner();
        input.connection.onChange(session.connectionChanged);
      },
      () => removeListener(() => input.connection.offChange(session.connectionChanged)),
    );
    yield* register(
      () => {
        requireOwner();
        web.onBeforeRequest((d, done) => done(session.beforeRequest(d)));
        requireOwner();
        web.onHeadersReceived((d, done) => done(session.headersReceived(d)));
        requireOwner();
        mac.disableDifferentialDownload = true;
      },
      () =>
        session.retire(() => {
          try {
            removeListener(() => web.onHeadersReceived(null));
          } finally {
            try {
              removeListener(() => web.onBeforeRequest(null));
            } finally {
              mac.disableDifferentialDownload = previous;
            }
          }
        }),
    );

    const ending = yield* Effect.abortSignal;
    const native = input.native;
    // Keep the handoff's listener ordering and single reservation. Check again
    // inside each synchronous action, including the continuation of an earlier reply.
    const handoff = Handoff.layerForProcess(
      {
        on: native.on.bind(native),
        off: native.off.bind(native),
        prependListener: native.prependListener.bind(native),
        checkForUpdates: () => {
          requireOwner();
          native.checkForUpdates();
        },
      },
      {
        on: mac.on.bind(mac),
        off: mac.off.bind(mac),
        prependListener: mac.prependListener.bind(mac),
        get autoDownload() {
          return mac.autoDownload;
        },
        get autoInstallOnAppQuit() {
          return mac.autoInstallOnAppQuit;
        },
        set autoRunAppAfterInstall(value: boolean) {
          requireOwner();
          mac.autoRunAppAfterInstall = value;
        },
        quitAndInstall: () => {
          requireOwner();
          mac.quitAndInstall();
        },
      },
      () => {
        requireOwner();
        // The handoff has reserved its single attempt. Even a failed or silent
        // request must not let a later check prepare another stop of the helpers.
        session.retire();
        return AbortSignal.any([ending, input.replyLimit()]);
      },
    );
    // History I/O can resume after closure. Keep each check and write in one tick.
    const setting =
      <K extends keyof MacUpdater>(key: K) =>
      (value: MacUpdater[K]) =>
        Effect.sync(() => {
          if (ownerOpen()) mac[key] = value;
        });
    // This guards admission. A host effect that waits before acting must also
    // check ownership at its own synchronous point of action.
    const whileOpen = (effect: Effect.Effect<void>) =>
      Effect.suspend(() => (ownerOpen() ? effect : Effect.void));
    // A history read can return between Closed and interruption. Defer the
    // request itself so a stale continuation never calls the file service.
    const history = <A, E>(request: () => Effect.Effect<A, E>) =>
      Effect.suspend(() => (ownerOpen() ? request() : Effect.interrupt));
    const updates = yield* Updates.make({
      ...options,
      stopHelpers: whileOpen(options.stopHelpers),
      restartHelpers: whileOpen(options.restartHelpers),
    }).pipe(
      Effect.updateService(FileSystem.FileSystem, (fs) => ({
        ...fs,
        readFileString: (...args) => history(() => fs.readFileString(...args)),
        remove: (...args) => history(() => fs.remove(...args)),
        // An issued write may finish. Its late result must not announce a failure.
        writeFileString: (...args) =>
          history(() => fs.writeFileString(...args)).pipe(
            Effect.onExit(() => (ownerOpen() ? Effect.void : Effect.interrupt)),
          ),
      })),
      Effect.provideService(ElectronUpdater, {
        ...ordinary,
        setAutoDownload: setting("autoDownload"),
        setAutoInstallOnAppQuit: setting("autoInstallOnAppQuit"),
        setChannel: setting("channel"),
        setAllowPrerelease: setting("allowPrerelease"),
        setAllowDowngrade: setting("allowDowngrade"),
        setFullChangelog: setting("fullChangelog"),
        on: (event, listener) =>
          Effect.suspend(() =>
            ownerOpen()
              ? ordinary.on(event, (value) => {
                  if (ownerOpen()) listener(value);
                })
              : Effect.void,
          ),
        macPreparation: session,
        quitForUpdate: (request) =>
          Handoff.MacUpdateHandoff.pipe(
            Effect.flatMap((service) => service.start(request)),
            Effect.provide(handoff),
            Effect.mapError((cause) => new ElectronUpdaterError({ operation: "install", cause })),
          ),
      }),
      // Providing a scope alone does not interrupt a suspended history read.
      // Let the owner stop startup before it can resume and configure the singleton.
      Effect.forkScoped,
      Effect.flatMap(Fiber.join),
    );
    // The owner can also end between startup completing and the caller resuming.
    if (owner.state._tag === "Closed") {
      return yield* new ElectronUpdaterError({ operation: "check", cause: "closed" });
    }
    // Quiet installs are a Windows path without a selected preparation. Preserve
    // the live install getters on this object.
    const { unnoticed } = updates;
    return Object.assign(updates, {
      check: whileOpen(updates.check),
      changes: updates.changes.pipe(Stream.takeWhile(ownerOpen)),
      unnoticed: () => (ownerOpen() ? unnoticed() : Option.none()),
      markNoticed: whileOpen(updates.markNoticed),
      installQuietly: () => Effect.succeed(false),
    });
  });
  return yield* open.pipe(
    Scope.provide(owner),
    Effect.onError((cause) => Scope.close(owner, Exit.failCause(cause))),
  );
});
