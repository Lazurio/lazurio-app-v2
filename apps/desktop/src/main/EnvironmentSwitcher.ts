import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type { ShellView } from "../shared/bridge.ts";

import type { EnvironmentKind } from "./NativeChatCatalog.ts";

// The Environment switcher's state, without a window yet (round 6): which Environment Chat shows,
// the recent ones, and the jump dialog of Cmd/Ctrl+Shift+E (EnvironmentShortcut.ts) with its search
// and cursor. As prototypes-lazurio's Switcher.tsx lists them: recent ones, then Domů, then each
// Organization's. Who is assigned to an Environment is Auth's to say, so no rows of people yet.

export interface SwitcherEnvironment {
  readonly environmentId: string;
  readonly name: string;
  readonly organization?: string;
  readonly kind: EnvironmentKind;
  // The catalog's `access` (Auth#291): `unknown` until Auth gives it, and never Domů.
  readonly access: "own" | "service" | "unknown";
}

type Dialog =
  | { readonly _tag: "Closed" }
  | { readonly _tag: "Open"; readonly query: string; readonly cursor: number };

export interface SwitcherState {
  readonly current: Option.Option<string>;
  // The Environments chosen last, the latest first.
  readonly recent: ReadonlyArray<string>;
  readonly dialog: Dialog;
}

type SectionTitle =
  | { readonly _tag: "Recent" }
  | { readonly _tag: "Home" }
  // An Environment without an Organization stands under one without a name, last.
  | { readonly _tag: "Organization"; readonly name: Option.Option<string> };

export interface Section {
  readonly title: SectionTitle;
  readonly environments: ReadonlyArray<SwitcherEnvironment>;
}

const RECENT_KEPT = 5;
const RECENT_SHOWN = 3;
const CLOSED: Dialog = { _tag: "Closed" };

export const initial: SwitcherState = { current: Option.none(), recent: [], dialog: CLOSED };

// Domů: the person's own Personal, Work and Team Environments.
const isHome = (environment: SwitcherEnvironment): boolean =>
  environment.access === "own" &&
  (environment.kind === "personal" || environment.kind === "work" || environment.kind === "team");

const KIND_ORDER: ReadonlyArray<EnvironmentKind> = [
  "personal",
  "work",
  "team",
  "automated",
  "services",
];

const byKindAndName = (left: SwitcherEnvironment, right: SwitcherEnvironment): number =>
  KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind) ||
  left.name.localeCompare(right.name);

// A search ignores case and diacritics: "prostredi" finds "Prostředí".
const folded = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase();

const matches = (environment: SwitcherEnvironment, query: string): boolean =>
  folded(`${environment.name} ${environment.organization ?? ""}`).includes(folded(query.trim()));

export const sectionsOf = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
): ReadonlyArray<Section> => {
  const query = state.dialog._tag === "Open" ? state.dialog.query : "";
  const found = environments.filter((environment) => matches(environment, query));
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  // While searching, recent ones would only repeat the matches below.
  const recent =
    query.trim() === ""
      ? state.recent
          .filter((id) => !Option.contains(state.current, id))
          .flatMap((id) => Option.toArray(Option.fromUndefinedOr(byId.get(id))))
          .slice(0, RECENT_SHOWN)
      : [];
  const home = found.filter(isHome).toSorted(byKindAndName);
  const organizations = new Map<string | undefined, Array<SwitcherEnvironment>>();
  for (const environment of found.filter((each) => !isHome(each))) {
    const members = organizations.get(environment.organization) ?? [];
    members.push(environment);
    organizations.set(environment.organization, members);
  }
  const named = [...organizations.keys()]
    .filter((name): name is string => name !== undefined)
    .toSorted((left, right) => left.localeCompare(right));
  const others: ReadonlyArray<Section> = [...named, undefined].flatMap((name) => {
    const members = organizations.get(name);
    return members === undefined
      ? []
      : [
          {
            title: { _tag: "Organization", name: Option.fromUndefinedOr(name) },
            environments: members.toSorted(byKindAndName),
          },
        ];
  });
  return [
    ...(recent.length > 0 ? [{ title: { _tag: "Recent" } as const, environments: recent }] : []),
    ...(home.length > 0 ? [{ title: { _tag: "Home" } as const, environments: home }] : []),
    ...others,
  ];
};

// The rows the cursor goes through, in the sections' order.
export const rowsOf = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
): ReadonlyArray<SwitcherEnvironment> =>
  sectionsOf(environments, state).flatMap((section) => section.environments);

// The shortcut opens the dialog with an empty search, or closes it.
export const toggled = (state: SwitcherState): SwitcherState => ({
  ...state,
  dialog: state.dialog._tag === "Open" ? CLOSED : { _tag: "Open", query: "", cursor: 0 },
});

export const closed = (state: SwitcherState): SwitcherState => ({ ...state, dialog: CLOSED });

export const typed = (state: SwitcherState, query: string): SwitcherState =>
  state.dialog._tag === "Open" ? { ...state, dialog: { _tag: "Open", query, cursor: 0 } } : state;

// The arrows move the cursor, and stop at the first and the last row.
export const moved = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
  by: 1 | -1,
): SwitcherState => {
  if (state.dialog._tag !== "Open") return state;
  const last = rowsOf(environments, state).length - 1;
  const cursor = Math.max(0, Math.min(last, state.dialog.cursor + by));
  return { ...state, dialog: { ...state.dialog, cursor } };
};

// Enter takes the row under the cursor: it becomes the current one and the latest recent one,
// and the dialog closes. With no row there, nothing changes.
export const chosen = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
): { readonly state: SwitcherState; readonly environmentId: Option.Option<string> } => {
  if (state.dialog._tag !== "Open") return { state, environmentId: Option.none() };
  const row = rowsOf(environments, state)[state.dialog.cursor];
  if (row === undefined) return { state, environmentId: Option.none() };
  const id = row.environmentId;
  return {
    state: {
      current: Option.some(id),
      recent: [id, ...state.recent.filter((each) => each !== id)].slice(0, RECENT_KEPT),
      dialog: CLOSED,
    },
    environmentId: Option.some(id),
  };
};

// With Native Chat the right panel follows a choice only once Chat opened it (v2-boundary §4):
// the dialog closes and the row is the latest recent one, but the current one stays.
export const picked = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
): { readonly state: SwitcherState; readonly environmentId: Option.Option<string> } => {
  const choice = chosen(environments, state);
  return {
    state: { ...choice.state, current: state.current },
    environmentId: choice.environmentId,
  };
};

// Chat opened a listed Environment: it becomes the current one, the right panel's.
export const selected = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
  environmentId: string,
): SwitcherState =>
  environments.some((each) => each.environmentId === environmentId)
    ? { ...state, current: Option.some(environmentId) }
    : state;

// The catalog changed: an Environment that left it is neither current nor recent, and the cursor
// stays on a row.
export const withCatalog = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
): SwitcherState => {
  const known = new Set(environments.map((environment) => environment.environmentId));
  const kept: SwitcherState = {
    current: Option.filter(state.current, (id) => known.has(id)),
    recent: state.recent.filter((id) => known.has(id)),
    dialog: state.dialog,
  };
  if (kept.dialog._tag !== "Open") return kept;
  const last = Math.max(0, rowsOf(environments, kept).length - 1);
  return { ...kept, dialog: { ...kept.dialog, cursor: Math.min(kept.dialog.cursor, last) } };
};

// The right panel's Environment: the one chosen, else the catalog's first.
export const panelOf = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
): Option.Option<SwitcherEnvironment> =>
  Option.match(state.current, {
    onNone: () => Option.fromUndefinedOr(environments[0]),
    onSome: (id) => Option.fromUndefinedOr(environments.find((each) => each.environmentId === id)),
  });

// The Environment the 0248 frame and the switcher show: that of the thread open in Chat, where
// the person's work goes, while it is a listed one; else the right panel's (Matěj, 2026-12-11).
export const shownOf = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
  chatActive: Option.Option<string> = Option.none(),
): Option.Option<SwitcherEnvironment> =>
  Option.orElse(
    Option.flatMap(chatActive, (id) =>
      Option.fromUndefinedOr(environments.find((each) => each.environmentId === id)),
    ),
    () => panelOf(environments, state),
  );

// What the top bar draws of the switcher (ShellBridge.ts): names, kinds and the cursor, never an
// Environment's id; the bar chooses by the cursor. Its current one is the frame's (shownOf).
export const switcherViewOf = (
  environments: ReadonlyArray<SwitcherEnvironment>,
  state: SwitcherState,
  chatActive: Option.Option<string> = Option.none(),
): NonNullable<ShellView["switcher"]> => {
  const current = shownOf(environments, state, chatActive);
  const shownId = Option.map(current, (environment) => environment.environmentId);
  const named = (environment: SwitcherEnvironment) =>
    environment.organization === undefined
      ? { name: environment.name }
      : { name: environment.name, organization: environment.organization };
  return {
    open: state.dialog._tag === "Open",
    query: state.dialog._tag === "Open" ? state.dialog.query : "",
    cursor: state.dialog._tag === "Open" ? state.dialog.cursor : 0,
    sections: sectionsOf(environments, state).map((section) => ({
      title:
        section.title._tag === "Organization"
          ? { _tag: "Organization", name: Option.getOrNull(section.title.name) }
          : section.title,
      rows: section.environments.map((environment) => ({
        ...named(environment),
        kind: environment.kind,
        access: environment.access === "service" ? ("service" as const) : ("own" as const),
        current: Option.contains(shownId, environment.environmentId),
      })),
    })),
    current: Option.match(current, { onNone: () => null, onSome: named }),
  };
};

// The switcher of the running app, over the catalog as it is at each step; each change of its
// state is told to `onChange`'s listeners.
export interface EnvironmentSwitcher {
  readonly toggle: Effect.Effect<Dialog["_tag"]>;
  readonly close: Effect.Effect<void>;
  // A different sign-in may be assigned the same id. Never restore the old choice by id.
  readonly reset: Effect.Effect<void>;
  readonly type: (query: string) => Effect.Effect<void>;
  readonly move: (by: 1 | -1) => Effect.Effect<void>;
  // The Environment chosen under the cursor, none where no row is.
  readonly choose: Effect.Effect<Option.Option<string>>;
  // As choose, but the current one stays until select (Native Chat opened it).
  readonly pick: Effect.Effect<Option.Option<string>>;
  readonly select: (environmentId: string) => Effect.Effect<void>;
  readonly state: Effect.Effect<SwitcherState>;
  readonly view: Effect.Effect<NonNullable<ShellView["switcher"]>>;
  readonly onChange: (listener: () => void) => () => void;
  // Tells the listeners that something the view reads changed outside the switcher (Chat's thread).
  readonly refreshed: Effect.Effect<void>;
}

export const make = Effect.fn("EnvironmentSwitcher.make")(function* (
  environments: () => ReadonlyArray<SwitcherEnvironment>,
  // The listed Environment of the thread open in Chat (NativeChatRelay), none without one.
  chatActive: () => Option.Option<string> = () => Option.none(),
) {
  const state = yield* Ref.make(initial);
  const listeners = new Set<() => void>();
  const changed = Effect.sync(() => {
    for (const listener of listeners) listener();
  });
  // A step over the catalog as it is now, then the listeners.
  const step = <A>(
    f: (
      catalog: ReadonlyArray<SwitcherEnvironment>,
      now: SwitcherState,
    ) => readonly [A, SwitcherState],
  ) =>
    Ref.modify(state, (now) => {
      const catalog = environments();
      return f(catalog, withCatalog(catalog, now));
    }).pipe(Effect.tap(() => changed));
  const switcher: EnvironmentSwitcher = {
    toggle: step((_catalog, now) => {
      const next = toggled(now);
      return [next.dialog._tag, next] as const;
    }),
    close: step((_catalog, now) => [undefined, closed(now)] as const),
    reset: Ref.set(state, initial).pipe(Effect.andThen(changed)),
    type: (query) => step((_catalog, now) => [undefined, typed(now, query)] as const),
    move: (by) => step((catalog, now) => [undefined, moved(catalog, now, by)] as const),
    choose: step((catalog, now) => {
      const choice = chosen(catalog, now);
      return [choice.environmentId, choice.state] as const;
    }),
    pick: step((catalog, now) => {
      const choice = picked(catalog, now);
      return [choice.environmentId, choice.state] as const;
    }),
    select: (environmentId) =>
      step((catalog, now) => [undefined, selected(catalog, now, environmentId)] as const),
    state: Effect.map(Ref.get(state), (now) => withCatalog(environments(), now)),
    view: Effect.map(Ref.get(state), (now) => {
      const catalog = environments();
      return switcherViewOf(catalog, withCatalog(catalog, now), chatActive());
    }),
    refreshed: changed,
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return switcher;
});
