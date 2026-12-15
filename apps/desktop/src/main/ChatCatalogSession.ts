import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { EnvironmentSwitcher, SwitcherEnvironment } from "./EnvironmentSwitcher.ts";
import { type EnvironmentAccess, makeCatalog } from "./NativeChatCatalog.ts";
import type { PanelSessions } from "./PanelSessions.ts";
import * as ShellNames from "./ShellNames.ts";
import type { UnifiedWindowControls } from "./UnifiedWindow.ts";

// The relay and the window live longer than one sign-in. They must always consult the same
// current catalog, even if an Environment's id and origin are reassigned without changing.
export const make = Effect.fn("ChatCatalogSession.make")(function* (
  sessionId: Effect.Effect<Option.Option<string>>,
  initialFixtures: ReadonlyArray<unknown> = [],
  clearPanel: () => void = () => undefined,
) {
  let owner = Option.getOrUndefined(yield* sessionId);
  let latest = 0;
  // Device names are stored by origin only. They cannot establish whose label it is.
  let current = makeCatalog(initialFixtures);
  // Keep a host-only identity for each uninterrupted advertisement. Check every
  // replacement, even when two reads complete before the switcher sees either one.
  type Target = {
    environmentId: string;
    chatOrigin: string;
    panelOrigin: string | undefined;
    access: EnvironmentAccess;
    key: symbol;
  };
  let panelAvailable = true;
  const targets = new Map<string, Target>();
  const targetFor = (environmentId: string) => {
    const known = targets.get(environmentId);
    if (known) return known;
    const chat = current.resolveTarget(environmentId);
    const access = current.accessOfEnvironment(environmentId);
    if (Option.isNone(chat) || Option.isNone(access)) return undefined;
    const target = {
      environmentId,
      chatOrigin: chat.value.chatOrigin,
      panelOrigin: Option.getOrUndefined(current.launchpadOf(environmentId)),
      access: access.value,
      key: Symbol(),
    };
    targets.set(environmentId, target);
    return target;
  };
  let panel: Target | undefined;
  const dropPanel = () => {
    if (!panel) return;
    panel = undefined;
    clearPanel();
  };
  const bindPanel = (environmentId: string) => {
    const target = targetFor(environmentId);
    // A row identity alone never authorizes an Apps opening.
    if (!panelAvailable || target?.panelOrigin === undefined) return Option.none();
    // Two openings for the same target are still distinct requests.
    const request = { ...target };
    panel = request;
    return Option.some({
      environmentId,
      origin: target.panelOrigin,
      access: target.access,
      valid: () => panel === request,
    });
  };
  const switcherEnvironments = (): ReadonlyArray<SwitcherEnvironment> =>
    current.listAvailable().flatMap((choice) =>
      Option.toArray(
        Option.map(current.kindOf(choice.environmentId), (kind) => ({
          ...choice,
          kind,
          access: Option.getOrElse(
            current.accessOfEnvironment(choice.environmentId),
            () => "service" as const,
          ),
          targetKey: targetFor(choice.environmentId)?.key,
        })),
      ),
    );
  const named = new Set<string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const replace = (views: ReadonlyArray<unknown>) => {
    current = makeCatalog(views);
    // Choices made while the directory was unavailable cannot carry over to recovery.
    if (!panelAvailable) targets.clear();
    panelAvailable = true;
    for (const [id, target] of targets) {
      if (
        Option.getOrUndefined(current.resolveTarget(id))?.chatOrigin !== target.chatOrigin ||
        Option.getOrUndefined(current.launchpadOf(id)) !== target.panelOrigin ||
        !Option.contains(current.accessOfEnvironment(id), target.access)
      ) {
        targets.delete(id);
      }
    }
    if (panel && targets.get(panel.environmentId)?.key !== panel.key) dropPanel();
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
    const views = yield* source.pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          // An unavailable directory cannot confirm Apps. Leave Chat and its draft alone.
          if (request !== latest) return;
          panelAvailable = false;
          targets.clear();
          dropPanel();
        }),
      ),
    );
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
    bindPanel,
    switcherEnvironments,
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

// Close the old page before resetting the selection. A selection change alone would
// reopen a visible panel on the next Environment.
export const forgetChatAccount = Effect.fn("ChatCatalogSession.forgetChatAccount")(function* (
  windowControls: Option.Option<Pick<UnifiedWindowControls, "clearChatAccount">>,
  environmentSwitcher: Option.Option<EnvironmentSwitcher>,
) {
  if (Option.isSome(windowControls)) windowControls.value.clearChatAccount();
  if (Option.isSome(environmentSwitcher)) yield* environmentSwitcher.value.reset;
});

export const panelPage = Effect.fn("ChatCatalogSession.panelPage")(function* (
  catalog: ChatCatalogSession,
  environmentSwitcher: Option.Option<EnvironmentSwitcher>,
  panelSessions: Option.Option<PanelSessions>,
) {
  if (Option.isNone(panelSessions) || Option.isNone(environmentSwitcher)) return Option.none();
  const id = yield* environmentSwitcher.value.panelEnvironment;
  const target = Option.flatMap(id, catalog.bindPanel);
  if (Option.isNone(target)) return Option.none();
  const { environmentId, access, origin, valid } = target.value;
  const session = yield* panelSessions.value.sessionFor({ environmentId, access });
  if (!valid()) return Option.none();
  return Option.some({ session, address: `${origin}/`, firstTarget: "environment" as const });
});
