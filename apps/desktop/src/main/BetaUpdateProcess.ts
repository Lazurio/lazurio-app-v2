import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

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
  const session = makeBetaUpdateSession(mac, input.identity, input.host, input.config);
  const web = mac.netSession.webRequest;
  const owner = yield* Scope.fork(yield* Effect.scope, "sequential");
  if (owner.state._tag === "Closed") {
    return yield* new ElectronUpdaterError({ operation: "check", cause: "closed" });
  }
  const open = Effect.gen(function* () {
    const previous = mac.disableDifferentialDownload;
    yield* register(
      () => input.connection.onChange(session.connectionChanged),
      () => removeListener(() => input.connection.offChange(session.connectionChanged)),
    );
    yield* register(
      () => {
        web.onBeforeRequest((d, done) => done(session.beforeRequest(d)));
        web.onHeadersReceived((d, done) => done(session.headersReceived(d)));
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
    const handoff = Handoff.layerForProcess(input.native, mac, () => {
      // The handoff has reserved its single attempt. Even a failed or silent
      // request must not let a later check prepare another stop of the helpers.
      session.retire();
      return AbortSignal.any([ending, input.replyLimit()]);
    });
    const updates = yield* Updates.make(options).pipe(
      Effect.provideService(ElectronUpdater, {
        ...ordinary,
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
    return Object.assign(updates, { installQuietly: () => Effect.succeed(false) });
  });
  return yield* open.pipe(
    Scope.provide(owner),
    Effect.onError((cause) => Scope.close(owner, Exit.failCause(cause))),
  );
});
