import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  environmentName,
  namedEnvironment,
  type EnvironmentNames,
} from "../shared/environmentName.ts";

import type { EnvironmentChatTarget } from "./NativeChatTransport.ts";

interface NativeChatEnvironmentChoice {
  readonly environmentId: string;
  readonly name: string;
  readonly organization?: string;
}

// The Environments Native Chat may reach, only as Lazurio Auth's directory describes them
// (v2-boundary.md §2.3): a record's view (`lazurio.environment-record.v1`) gives the identity `id`
// and the Chat's origin `https://t3code.<baseHost>` (Auth's rule 0146) while it is `active` and
// lists `t3code`. No address the app saw, a visited Launchpad or a tailnet's domain, adds one.

// The record's view as the person's read answers it (revision 2): only the fields the app uses.
const EnvironmentViewSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["work", "team", "services", "automated", "personal"]),
  baseHost: Schema.String,
  apps: Schema.Array(Schema.String),
  state: Schema.Literals(["prepared", "active", "retired"]),
  // Read as it comes: the person's read gives none (Auth#291), a later one may (accessOf).
  access: Schema.optional(Schema.Unknown),
});
type EnvironmentView = typeof EnvironmentViewSchema.Type;
export type EnvironmentKind = EnvironmentView["kind"];
const decodeEnvironmentView = Schema.decodeUnknownOption(EnvironmentViewSchema);

// Auth's forms: a lowercase UUID, a label, `<slug>.<zone>.lazurio.io` (a personal one in the zone
// `personal`), and 1 to 16 sorted, unique app slugs.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const LABEL = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const CHAT_APP = "t3code";
const NAMES_APP = "launchpad";

const isBaseHost = (host: string, kind: EnvironmentView["kind"]): boolean => {
  const labels = host.split(".");
  if (labels.length !== 4 || labels[2] !== "lazurio" || labels[3] !== "io") return false;
  const [slug = "", zone = ""] = labels;
  if (!LABEL.test(slug) || !LABEL.test(zone)) return false;
  return (zone === "personal") === (kind === "personal");
};

const isAppList = (apps: ReadonlyArray<string>): boolean =>
  apps.length >= 1 &&
  apps.length <= 16 &&
  apps.every((app, index) => LABEL.test(app) && (index === 0 || (apps[index - 1] ?? "") < app));

interface CatalogEntry {
  readonly environmentId: string;
  readonly kind: EnvironmentKind;
  readonly access: EnvironmentAccess;
  readonly chatOrigin: string;
  // Only an advertised Launchpad can supply the panel page or human names.
  readonly launchpadOrigin?: string;
  readonly name: string;
  readonly organization?: string;
}

// Whose the Environment is (the coordinator's decision of 2026-12-10): the person's read lists only
// their own and says nothing of it, so a record without `access` is `own`; one that says it is as
// it says, `assignee` the person's own, and anything else someone else's, `service`.
export type EnvironmentAccess = "own" | "service";
const accessOf = (access: unknown): EnvironmentAccess =>
  access === undefined || access === "assignee" ? "own" : "service";

// An Environment Native Chat may reach: an `active` record that lists `t3code`, in Auth's forms.
// Anything else, a record Auth marked `invalid` too, gives none.
export const chatTargetOf = (
  view: unknown,
): Option.Option<{
  readonly environmentId: string;
  readonly kind: EnvironmentKind;
  readonly access: EnvironmentAccess;
  readonly chatOrigin: string;
  readonly launchpadOrigin?: string;
}> =>
  Option.flatMap(decodeEnvironmentView(view), (record) =>
    record.state === "active" &&
    UUID.test(record.id) &&
    isBaseHost(record.baseHost, record.kind) &&
    isAppList(record.apps) &&
    record.apps.includes(CHAT_APP)
      ? Option.some({
          environmentId: record.id,
          kind: record.kind,
          access: accessOf(record.access),
          chatOrigin: `https://${CHAT_APP}.${record.baseHost}`,
          ...(record.apps.includes(NAMES_APP)
            ? { launchpadOrigin: `https://${NAMES_APP}.${record.baseHost}` }
            : {}),
        })
      : Option.none(),
  );

// Where the catalog's records come from. Lazurio Auth has no read of the Environment catalog for
// the app's own client yet (HumanAndMachine-ai/Auth#291), so the one source answers none.
export interface EnvironmentSource {
  readonly views: () => ReadonlyArray<unknown>;
}

export const noEnvironments: EnvironmentSource = { views: () => [] };

export interface NativeChatCatalog {
  readonly listAvailable: () => ReadonlyArray<NativeChatEnvironmentChoice>;
  readonly resolveTarget: (environmentId: string) => Option.Option<EnvironmentChatTarget>;
  readonly labelOf: (environmentId: string) => {
    readonly name: string;
    readonly organization?: string;
  };
  // The kind of the record, for the Environment switcher (EnvironmentSwitcher.ts).
  readonly kindOf: (environmentId: string) => Option.Option<EnvironmentKind>;
  // Whose the Environment is (accessOf), for the switcher, the right panel and the 0248 frame.
  readonly accessOfEnvironment: (environmentId: string) => Option.Option<EnvironmentAccess>;
  // The unified window's panel can open only a Launchpad listed by this Environment.
  readonly launchpadOf: (environmentId: string) => Option.Option<string>;
  // The Launchpad origin of a known Environment, whose human names the app may read.
  readonly knowsLaunchpad: (launchpadOrigin: string) => boolean;
  readonly updateNames: (launchpadOrigin: string, names: EnvironmentNames) => void;
  // Calls the listener after names changed (updateNames); the result stops it.
  readonly onNamesChanged: (listener: () => void) => () => void;
}

const labelFor = (
  launchpadOrigin: string,
  names: EnvironmentNames = {},
): { readonly name: string; readonly organization?: string } => {
  const resolved = namedEnvironment(launchpadOrigin, names);
  return resolved.organization === null
    ? { name: resolved.name }
    : { name: resolved.name, organization: resolved.organization };
};

// The ids of all the source's views, valid or not: an `id` that comes twice in any form is no
// Environment the app may trust, as Auth answers such a read with an error, so none of it lists.
const IdOnlySchema = Schema.Struct({ id: Schema.String });
const decodeIdOnly = Schema.decodeUnknownOption(IdOnlySchema);

// The catalog of the source's records.
export const makeCatalog = (
  views: ReadonlyArray<unknown>,
  namesOf: (launchpadOrigin: string) => EnvironmentNames | undefined = () => undefined,
): NativeChatCatalog => {
  const counts = new Map<string, number>();
  for (const view of views) {
    for (const { id } of Option.toArray(decodeIdOnly(view))) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  const entries = new Map<string, CatalogEntry>();
  const namesListeners = new Set<() => void>();
  for (const view of views) {
    for (const target of Option.toArray(chatTargetOf(view))) {
      if (counts.get(target.environmentId) !== 1) continue;
      entries.set(target.environmentId, {
        ...target,
        ...(target.launchpadOrigin === undefined
          ? { name: environmentName(target.chatOrigin, CHAT_APP).name }
          : labelFor(target.launchpadOrigin, namesOf(target.launchpadOrigin))),
      });
    }
  }
  const byLaunchpad = (launchpadOrigin: string) =>
    [...entries.values()].find((entry) => entry.launchpadOrigin === launchpadOrigin);

  return {
    listAvailable: () =>
      [...entries.values()].map((entry): NativeChatEnvironmentChoice =>
        entry.organization === undefined
          ? { environmentId: entry.environmentId, name: entry.name }
          : {
              environmentId: entry.environmentId,
              name: entry.name,
              organization: entry.organization,
            },
      ),
    resolveTarget: (environmentId) => {
      const entry = entries.get(environmentId);
      return entry === undefined
        ? Option.none()
        : Option.some({ environmentId: entry.environmentId, chatOrigin: entry.chatOrigin });
    },
    labelOf: (environmentId) => {
      const entry = entries.get(environmentId);
      if (entry === undefined) return { name: environmentId };
      return entry.organization === undefined
        ? { name: entry.name }
        : { name: entry.name, organization: entry.organization };
    },
    kindOf: (environmentId) =>
      Option.map(Option.fromUndefinedOr(entries.get(environmentId)), (entry) => entry.kind),
    accessOfEnvironment: (environmentId) =>
      Option.map(Option.fromUndefinedOr(entries.get(environmentId)), (entry) => entry.access),
    launchpadOf: (environmentId) =>
      Option.fromUndefinedOr(entries.get(environmentId)?.launchpadOrigin),
    knowsLaunchpad: (launchpadOrigin) => byLaunchpad(launchpadOrigin) !== undefined,
    updateNames: (launchpadOrigin, names) => {
      const entry = byLaunchpad(launchpadOrigin);
      if (entry === undefined) return;
      entries.set(entry.environmentId, { ...entry, ...labelFor(launchpadOrigin, names) });
      for (const listener of namesListeners) listener();
    },
    onNamesChanged: (listener) => {
      namesListeners.add(listener);
      return () => {
        namesListeners.delete(listener);
      };
    },
  };
};
