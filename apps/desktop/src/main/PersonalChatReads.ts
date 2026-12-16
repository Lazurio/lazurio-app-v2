import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DirectoryView, directoryRow } from "./AppEnvironmentDirectory.ts";
import type { CandidateInput } from "./PersonalChatCandidate.ts";
import { addressRefusalOf } from "./TailnetDirectory.ts";

// Only body comes from JSON. The host captures the verified session and attempt at
// dispatch, separately for each request. Never stamp replies with the current attempt.
interface Reply {
  readonly started: NonNullable<CandidateInput["current"]>;
  readonly requested: boolean;
  readonly redirected: boolean;
  readonly status: number | "failed" | "pending";
  readonly body: unknown;
}
type Reads = Pick<CandidateInput, "directory" | "networks">;
type Directory = Extract<Reads["directory"], { status: "negotiated" }>["value"];
type Networks = Extract<Reads["networks"], { status: "negotiated" }>["value"];

const strict = { onExcessProperty: "error" } as const;
const legacyPersonal = Schema.optionalKey(Schema.Literal("v1"));
const { id, apps, state } = DirectoryView.fields;
const label = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u));
const zone = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.lazurio\.io$/u),
);
const baseHost = zone.check(Schema.makeFilter((host) => host !== "personal.lazurio.io"));
const owner = Schema.Struct({
  id,
  baseHost,
  apps,
  state,
  kind: Schema.Literal("personal"),
  source: Schema.Literal("personal-owner"),
  network: label,
  pairingOrigin: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter((view) =>
    view.state === "active" && view.apps.includes("t3code")
      ? view.pairingOrigin === `https://t3code.${view.baseHost}`
      : view.pairingOrigin === undefined,
  ),
);
const personalRow = Schema.Union([
  Schema.Struct({ record: Schema.Literal("valid"), environment: owner }),
  directoryRow({}).check(
    Schema.makeFilter(
      (row) => row.record !== "valid" || row.environment.baseHost.endsWith(".personal.lazurio.io"),
    ),
  ),
]);
const decodeDirectory = Schema.decodeUnknownOption(
  Schema.Struct({
    schema: Schema.Literal("lazurio.environment-directory.v1"),
    legacyPersonal,
    environments: Schema.Array(directoryRow({ organizationId: id })),
    personal: Schema.optionalKey(
      Schema.Array(personalRow).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    ),
  }),
  strict,
);

const rowOf = (
  row: typeof personalRow.Type,
  source: "assignment" | "display-only",
): Directory["personal"][number] => {
  if (row.record === "absent") return { record: row.record };
  if (row.record === "invalid") return { record: row.record, ...row.environment };
  const view = row.environment;
  if (!("source" in view)) return { record: "valid", source, ...view };
  const { network, pairingOrigin, ...fields } = view;
  return {
    record: "valid",
    ...fields,
    tailnet: network,
    ...(pairingOrigin === undefined ? {} : { origin: pairingOrigin }),
  };
};

const route = Schema.Struct({ id, baseHost, pairingOrigin: Schema.String }).check(
  Schema.makeFilter((entry) => entry.pairingOrigin === `https://t3code.${entry.baseHost}`),
);
const address = { tailnet: label, controlUrl: Schema.String };
const sorted = (items: readonly string[]) => items.every((item, i) => (items[i - 1] ?? "") < item);
const network = Schema.Struct({
  ...address,
  organizations: Schema.Array(Schema.Struct({ id })).check(Schema.isMaxLength(8)),
  domains: Schema.optionalKey(
    Schema.Array(zone).check(Schema.isMaxLength(10), Schema.makeFilter(sorted)),
  ),
  legacyPersonalRoutes: Schema.optionalKey(
    Schema.Array(route).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  ),
});
const NetworksBody = Schema.Struct({
  schema: Schema.Literal("lazurio.network-directory.v1"),
  legacyPersonal,
  networks: Schema.Array(network),
  personalNetworks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ ...address, domains: Schema.optionalKey(Schema.Array(Schema.String)) }),
    ),
  ),
});
const decodeNetworks = Schema.decodeUnknownOption(NetworksBody, strict);

const unique = (values: readonly string[]) => new Set(values).size === values.length;
const networkFacts = (body: typeof NetworksBody.Type): Networks | undefined => {
  const { networks, personalNetworks = [] } = body;
  const all = [...networks, ...personalNetworks];
  if (
    !unique(all.map((n) => n.tailnet)) ||
    !unique(all.map((n) => n.controlUrl)) ||
    all.some((n) => addressRefusalOf(n) !== undefined)
  )
    return;
  const routes = networks.flatMap((n) => n.legacyPersonalRoutes ?? []);
  if (!unique(routes.map((r) => r.id)) || !unique(routes.map((r) => r.baseHost))) return;
  const result: Networks[number][] = [];
  for (const {
    tailnet,
    controlUrl,
    organizations,
    domains,
    legacyPersonalRoutes: claims = [],
  } of networks) {
    if (!unique(organizations.map((o) => o.id)) || !sorted(claims.map((r) => r.baseHost))) return;
    if (
      claims.length > 0 &&
      (!domains ||
        !organizations.length ||
        controlUrl !== `https://headscale.${tailnet}.lazurio.io` ||
        claims.some((r) => !domains.includes(r.baseHost)))
    )
      return;
    // A network with no remaining members cannot establish its own route.
    // Its visible suffixes still count when checking for collisions elsewhere.
    if (
      organizations.length &&
      domains?.length &&
      domains.length !== organizations.length + claims.length
    )
      return;
    const byHost = new Map(claims.map((r) => [r.baseHost, r]));
    result.push({
      tailnet,
      controlUrl,
      source: "organization",
      memberships: organizations.map((o) => ({ source: "membership", id: o.id })),
      ...(domains && {
        domains: domains.map((suffix) => {
          const claim = byHost.get(suffix);
          return claim
            ? {
                source: "personal-owner" as const,
                suffix,
                id: claim.id,
                origin: claim.pairingOrigin,
              }
            : { source: "organization" as const, suffix };
        }),
      }),
    });
  }
  for (const { tailnet, controlUrl, domains } of personalNetworks) {
    result.push({
      tailnet,
      controlUrl,
      source: "personal",
      memberships: [],
      ...(domains && { domains: domains.map((suffix) => ({ source: "other" as const, suffix })) }),
    });
  }
  return result;
};

// Detect unrequested fields even in a partial extension. Only the closed
// schemas above can turn a response into facts.
const hasExtension = (body: unknown) => {
  if (typeof body !== "object" || body === null) return false;
  if ("legacyPersonal" in body) return true;
  const rows = "personal" in body ? body.personal : undefined;
  const networks = "networks" in body ? body.networks : undefined;
  return (
    (Array.isArray(rows) &&
      rows.some((row: unknown) => {
        if (typeof row !== "object" || row === null || !("environment" in row)) return false;
        const view = row.environment;
        return (
          typeof view === "object" &&
          view !== null &&
          ("source" in view || "network" in view || "pairingOrigin" in view)
        );
      })) ||
    (Array.isArray(networks) &&
      networks.some(
        (n: unknown) => typeof n === "object" && n !== null && "legacyPersonalRoutes" in n,
      ))
  );
};

const read = <T>(
  reply: Reply,
  parse: (body: unknown) => { confirmed: boolean; value: T } | undefined,
) => {
  const { status, body, started, requested, redirected } = reply;
  if (redirected || (typeof status === "number" && status >= 300 && status < 400))
    return { status: "redirect" } as const;
  if (status === "pending") return { status } as const;
  if (status !== 200) return { status: "failed" } as const;
  if (!requested && hasExtension(body)) return { status: "unsolicited" } as const;
  const parsed = parse(body);
  if (!parsed) return { status: "failed" } as const;
  if (!parsed.confirmed) return { status: hasExtension(body) ? "failed" : "v1" } as const;
  return {
    status: "negotiated",
    session: started.session,
    attempt: started.attempt,
    value: parsed.value,
  } as const;
};

// Check every claimed route, even when only one target will be selected. A row
// without a route is expected after the last membership on its network ends.
const backed = (directory: Directory, networks: Networks) => {
  const rows = [...directory.environments, ...directory.personal];
  return networks.every(
    (n) =>
      n.domains?.every((d) => {
        if (d.source !== "personal-owner") return true;
        const matches = rows.filter(
          (row) => row.id === d.id || (row.record === "valid" && row.baseHost === d.suffix),
        );
        const [row] = matches;
        return (
          matches.length === 1 &&
          row?.record === "valid" &&
          row.source === "personal-owner" &&
          row.id === d.id &&
          row.baseHost === d.suffix &&
          row.origin === d.origin &&
          row.tailnet === n.tailnet
        );
      }) ?? true,
  );
};

export const personalChatReads = (catalog: Reply, routing: Reply): Reads => {
  const directory = read(catalog, (body) => {
    const data = Option.getOrUndefined(decodeDirectory(body));
    if (!data) return;
    const personal = (data.personal ?? []).map((row) => rowOf(row, "display-only"));
    return {
      confirmed: data.legacyPersonal === "v1",
      value: { environments: data.environments.map((row) => rowOf(row, "assignment")), personal },
    };
  });
  const networks = read(routing, (body) => {
    const data = Option.getOrUndefined(decodeNetworks(body));
    if (!data) return;
    const value = networkFacts(data);
    if (!value) return;
    return {
      confirmed: data.legacyPersonal === "v1",
      value,
    };
  });
  // Keep a complete network response independently observable during a catalog
  // outage. The caller must still check its session and attempt before use.
  if (
    directory.status === "negotiated" &&
    networks.status === "negotiated" &&
    directory.session === networks.session &&
    directory.attempt === networks.attempt &&
    !backed(directory.value, networks.value)
  ) {
    return { directory, networks: { status: "failed" } };
  }
  return { directory, networks };
};
