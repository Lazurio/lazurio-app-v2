import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeCatalog } from "./NativeChatCatalog.ts";
import * as ShellNames from "./ShellNames.ts";

// The relay and the window live longer than one sign-in. They must always consult the same
// current catalog, even if an Environment's id and origin are reassigned without changing.
export const make = Effect.fn("ChatCatalogSession.make")(function* (
  sessionId: Effect.Effect<Option.Option<string>>,
  initialFixtures: ReadonlyArray<unknown> = [],
) {
  let owner = Option.getOrUndefined(yield* sessionId);
  let latest = 0;
  // Device names are stored by origin only. They cannot establish whose label it is.
  let current = makeCatalog(initialFixtures);
  const named = new Set<string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const replace = (views: ReadonlyArray<unknown>) => {
    current = makeCatalog(views);
    named.clear();
    changed();
  };
  const clear = (next: string | undefined) => {
    owner = next;
    latest += 1;
    replace([]);
  };
  const sync = Effect.map(sessionId, (id) => {
    const next = Option.getOrUndefined(id);
    if (next === owner) return false;
    clear(next);
    return true;
  });
  const read = Effect.fn("ChatCatalogSession.read")(function* <E>(
    source: Effect.Effect<ReadonlyArray<unknown>, E>,
  ) {
    const started = owner;
    if (started === undefined || !Option.contains(yield* sessionId, started)) return false;
    const request = ++latest;
    const views = yield* source;
    const now = yield* sessionId;
    if (request !== latest || !Option.contains(now, started)) return false;
    replace(views);
    return true;
  });
  const readNames = Effect.fn("ChatCatalogSession.readNames")(function* (
    origin: string,
    fetch: ShellNames.ShellFetch,
  ) {
    const catalog = current;
    const request = latest;
    if (!catalog.knowsLaunchpad(origin) || named.has(origin)) return false;
    named.add(origin);
    const names = yield* ShellNames.read(origin, fetch);
    const now = Option.getOrUndefined(yield* sessionId);
    if (now !== owner || request !== latest || current !== catalog || Option.isNone(names))
      return false;
    catalog.updateNames(origin, names.value);
    changed();
    return true;
  });
  return {
    sync,
    signOut: () => clear(undefined),
    read,
    readNames,
    current: () => current,
    listAvailable: () => current.listAvailable(),
    resolveTarget: (id: string) => current.resolveTarget(id),
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

export type ChatCatalogSession = Effect.Success<ReturnType<typeof make>>;
