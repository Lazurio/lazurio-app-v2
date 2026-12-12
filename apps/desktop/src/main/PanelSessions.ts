import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

// The right panel's sessions (v2-boundary.md §2.1, decision 0248): a person's own Environment keeps
// its Launchpad, Vault, MausBot and Modules in one persistent partition of its sign-in; any other,
// or one whose access is unknown, gets an in-memory partition per opening. Each takes the remote
// views' hardening and tailnet routing, and its views get no preload.

// Only with this flag the app makes the panel's sessions; the window shows the panel later (round 6).
export const RIGHT_PANEL_FLAG_ENV = "LAZURIO_APP_RIGHT_PANEL";

// Electron keeps a `persist:<name>` partition in `<userData>/Partitions/<name>`.
const PANEL = "lazurio-panel-";
const MEMORY = "lazurio-panel-memory-";

export interface PanelEnvironment {
  // The identity from Lazurio Auth's record (NativeChatCatalog), never from an address.
  readonly environmentId: string;
  // The catalog's entry: `own` for `access: assignee`, `service` for someone else's, `unknown`
  // while Auth does not say (HumanAndMachine-ai/Auth#291), which the panel treats as `service`.
  readonly access: "own" | "service" | "unknown";
}

export interface PanelSessionsOptions {
  readonly fromPartition: (partition: string) => Electron.Session;
  // Hardening.hardenSession: permissions, devices and screen refused as for the remote views.
  readonly harden: (session: Electron.Session) => Effect.Effect<void>;
  // Tailnets.routeSession: the remote views' PAC script and proxy credentials.
  readonly route: (session: Electron.Session) => Effect.Effect<void>;
  // The current sign-in's key (signInKeyOf), none while signed out.
  readonly signInKey: Effect.Effect<Option.Option<string>>;
  // `<userData>/Partitions`.
  readonly partitionsDirectory: string;
}

export interface PanelSessions {
  readonly sessionFor: (environment: PanelEnvironment) => Effect.Effect<Electron.Session>;
  // At a sign-out: everything of the panel's sessions goes, storage, cache, HTTP credentials and
  // the folders of the persistent ones; a folder still locked (Windows) goes at the next start.
  readonly clearAll: Effect.Effect<void>;
}

// An identity as it may stand in a partition's name: Auth's lowercase UUID, nothing else.
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

// A sign-in's key in a partition's name: the first 16 hexadecimal digits of the SHA-256 of
// AuthClient's session id, which is new for each sign-in, so no partition outlives its account.
export const signInKeyOf = (sessionId: string): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(sessionId))).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
    ),
  );

// A panel view's options: never a preload, so its page reaches nothing of the app's own.
export const panelViewOptions = (
  session: Electron.Session,
): Electron.WebContentsViewConstructorOptions => ({
  webPreferences: {
    session,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: false,
  },
});

// Removes the persistent panel partitions of every other sign-in, before any of them loads: a
// session that ended without the app's sign-out (a refused refresh) leaves no cookies behind. A
// folder that stays is logged; no later sign-in reaches it, its name keeps the old key.
const removeOtherSignIns = Effect.fn("PanelSessions.removeOtherSignIns")(function* (
  directory: string,
  key: Option.Option<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Electron makes the folder with the first persistent partition.
  const names = yield* fileSystem.readDirectory(directory).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
    Effect.catch((error) =>
      Effect.logWarning("The panel's partitions could not be read", {
        reason: error.reason._tag,
      }).pipe(Effect.as([])),
    ),
  );
  const keep = Option.map(key, (value) => `${PANEL}${value}-`);
  for (const name of names) {
    if (!name.startsWith(PANEL) || name.startsWith(MEMORY)) continue;
    if (Option.isSome(keep) && name.startsWith(keep.value)) continue;
    yield* fileSystem.remove(path.join(directory, name), { recursive: true, force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("A panel partition's folder could not be removed", {
          reason: error.reason._tag,
        }),
      ),
    );
  }
});

// The app's sign-out, after which the panel's sessions are cleared also when it failed: Device's
// stops may go unconfirmed after Auth's session already ended.
export const signOutClearing = <E>(
  signOut: Effect.Effect<void, E>,
  panelSessions: Option.Option<PanelSessions>,
): Effect.Effect<void, E> =>
  Option.match(panelSessions, {
    onNone: () => signOut,
    onSome: (panel) => signOut.pipe(Effect.ensuring(panel.clearAll)),
  });

export const make = Effect.fn("PanelSessions.make")(function* (options: PanelSessionsOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* removeOtherSignIns(options.partitionsDirectory, yield* options.signInKey);
  // A persistent session, by partition, while it is prepared and after: a second opening waits for
  // the first's preparation, and one that failed is dropped so the next opening prepares again.
  const persistent = new Map<string, Deferred.Deferred<Electron.Session>>();
  const made = new Set<Electron.Session>();
  let opened = 0;

  // A new session takes the remote views' hardening and routing, and declines downloads until
  // the panel has a place to show them (round 6). Electron gives the same session for a name
  // again, also after a sign-out cleared it, so each is prepared once.
  const prepared = new WeakSet<Electron.Session>();
  const prepare = (session: Electron.Session) =>
    prepared.has(session)
      ? Effect.succeed(session)
      : options.harden(session).pipe(
          Effect.andThen(options.route(session)),
          Effect.andThen(
            Effect.sync(() => {
              session.on("will-download", (event) => event.preventDefault());
              prepared.add(session);
            }),
          ),
          Effect.as(session),
        );

  const inMemory = (environmentId: string) =>
    Effect.suspend(() => {
      opened += 1;
      const session = options.fromPartition(`${MEMORY}${environmentId}-${opened}`);
      made.add(session);
      return prepare(session);
    });

  const panelSessions: PanelSessions = {
    sessionFor: Effect.fn("PanelSessions.sessionFor")(function* (environment: PanelEnvironment) {
      if (!ID.test(environment.environmentId)) {
        return yield* Effect.die("a panel session needs Lazurio Auth's Environment id");
      }
      const key = yield* options.signInKey;
      if (environment.access !== "own" || Option.isNone(key)) {
        return yield* inMemory(environment.environmentId);
      }
      const partition = `persist:${PANEL}${key.value}-${environment.environmentId}`;
      const known = persistent.get(partition);
      if (known !== undefined) return yield* Deferred.await(known);
      const ready = Deferred.makeUnsafe<Electron.Session>();
      persistent.set(partition, ready);
      const session = options.fromPartition(partition);
      made.add(session);
      return yield* prepare(session).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (Exit.isFailure(exit) && persistent.get(partition) === ready) {
              persistent.delete(partition);
            }
            return Deferred.done(ready, exit);
          }),
        ),
      );
    }),
    // First the sessions this run opened, through Electron (one it does not clear is logged), then
    // every persistent panel partition's folder, as a start without a sign-in removes them. On
    // Windows an open session's folder may be locked: it is logged, stays out of every later
    // sign-in's reach, and goes at the next start.
    clearAll: Effect.suspend(() =>
      Effect.forEach(
        [...made],
        (session) =>
          Effect.tryPromise({
            try: () =>
              Promise.all([
                session.clearStorageData(),
                session.clearCache(),
                session.clearAuthCache(),
              ]),
            catch: () => "not-cleared" as const,
          }).pipe(Effect.catch(() => Effect.logWarning("A panel session could not be cleared"))),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(
      Effect.andThen(
        Effect.sync(() => {
          persistent.clear();
          made.clear();
        }),
      ),
      Effect.andThen(removeOtherSignIns(options.partitionsDirectory, Option.none())),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  };
  return panelSessions;
});
