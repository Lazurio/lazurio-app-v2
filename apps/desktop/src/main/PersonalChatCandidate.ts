import { controlServerSuffix } from "./TailnetDirectory.ts";

// Internal facts before projection, not a wire format. Only an explicitly requested,
// issuer-confirmed extension on a direct read can produce "negotiated". Neither v1
// nor a saved routing configuration establishes the provenance below.
interface Attempt {
  readonly session: symbol;
  readonly attempt: symbol;
}
type Read<T> =
  | { readonly status: "v1" | "unsolicited" | "pending" | "failed" | "redirect" }
  | (Attempt & { readonly status: "negotiated"; readonly value: T });

type Row =
  | { readonly record: "invalid" | "absent"; readonly id?: string }
  | {
      readonly record: "valid";
      readonly id: string;
      readonly source: "personal-owner" | "assignment" | "display-only";
      readonly kind?: "personal" | "work" | "team";
      readonly state: "active" | "prepared" | "retired";
      readonly apps: ReadonlyArray<string>;
      readonly baseHost: string;
      readonly origin?: string;
      readonly tailnet?: string;
    };

// A personal suffix must be attributed by the issuer to this exact target on
// its containing network. Global uniqueness beyond the read is the issuer's job.
type Domain =
  | { readonly source: "organization" | "other"; readonly suffix: string }
  | {
      readonly source: "personal-owner";
      readonly suffix: string;
      readonly id: string;
      readonly origin: string;
    };

interface Network {
  readonly tailnet: string;
  readonly controlUrl: string;
  readonly source: "organization" | "personal";
  readonly memberships: ReadonlyArray<{
    readonly source: "membership" | "unverified";
    readonly id: string;
  }>;
  // Incomplete zones supply no explicit domains, even if a fallback could route.
  readonly domains?: ReadonlyArray<Domain> | null;
}

interface RunningRoute {
  readonly tailnet: string;
  readonly controlUrl: string;
  readonly state: "running" | "unavailable";
  readonly source: "explicit" | "fallback";
  readonly domains: ReadonlyArray<string>;
}

export interface CandidateInput {
  readonly current: Attempt | undefined;
  readonly target: {
    readonly id: string;
    readonly origin: string;
    readonly source: "direct" | "redirect";
  };
  readonly directory: Read<{
    readonly environments: ReadonlyArray<Row>;
    readonly personal: ReadonlyArray<Row>;
  }>;
  readonly networks: Read<ReadonlyArray<Network>>;
  readonly running: ReadonlyArray<RunningRoute>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const personalHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.lazurio\.io$/u;

const overlaps = (host: string, suffix: string) => {
  const name = suffix.toLowerCase().replace(/^\.+|\.+$/gu, "");
  return host === name || host.endsWith(`.${name}`) || name.endsWith(`.${host}`);
};

// Include potential fallback zones in collision checks, never as positive evidence.
const fallbackCollision = (host: string, network: Pick<Network, "tailnet" | "controlUrl">) => {
  const suffix = controlServerSuffix(network.controlUrl);
  return (
    overlaps(host, `${network.tailnet}.lazurio.io`) ||
    (suffix !== undefined && overlaps(host, suffix))
  );
};

// No cached result, address or grant. Re-evaluate for each new attempt.
export const personalChatCandidate = ({
  current,
  target,
  directory,
  networks,
  running,
}: CandidateInput) => {
  if (!current || directory.status !== "negotiated" || networks.status !== "negotiated")
    return "incomplete-read";
  if (
    [directory, networks].some(
      (read) => read.session !== current.session || read.attempt !== current.attempt,
    )
  )
    return "stale-read";

  const { id, origin } = target;
  const { environments, personal } = directory.value;
  const rows = [...environments, ...personal];
  // Invalid and inactive rows still compete for the same identity.
  if (!uuid.test(id) || rows.filter((row) => row.id === id).length !== 1) return "ambiguous-id";
  const row = personal.find((entry) => entry.id === id);
  if (
    row?.record !== "valid" ||
    row.source !== "personal-owner" ||
    row.kind !== "personal" ||
    row.state !== "active" ||
    !row.apps.includes("t3code") ||
    !row.tailnet ||
    target.source !== "direct" ||
    row.origin !== origin ||
    !personalHost.test(row.baseHost) ||
    row.baseHost === "personal.lazurio.io" ||
    origin !== `https://t3code.${row.baseHost}` ||
    rows.some(
      (other) =>
        other !== row &&
        other.record === "valid" &&
        (other.origin === origin || other.baseHost === row.baseHost),
    )
  )
    return "unconfirmed-target";

  const { baseHost, tailnet } = row;
  const matches = networks.value.filter((network) => network.tailnet === tailnet);
  const [network] = matches;
  if (
    matches.length !== 1 ||
    network?.source !== "organization" ||
    !network.controlUrl ||
    !network.domains?.some((domain) => domain.source === "organization")
  )
    return "unconfirmed-route";
  if (!network.memberships.some((entry) => entry.source === "membership" && uuid.test(entry.id)))
    return "no-membership";

  const routes = networks.value.flatMap((entry) =>
    (entry.domains ?? [])
      .filter(
        (domain) =>
          overlaps(baseHost, domain.suffix) ||
          (domain.source === "personal-owner" && (domain.id === id || domain.origin === origin)),
      )
      .map((domain) => ({ entry, domain })),
  );
  const [route] = routes;
  if (
    routes.length !== 1 ||
    route?.entry !== network ||
    route.domain.source !== "personal-owner" ||
    route.domain.suffix !== baseHost ||
    route.domain.id !== id ||
    route.domain.origin !== origin ||
    networks.value.some((entry) => fallbackCollision(baseHost, entry))
  )
    return "unconfirmed-route";

  // The saved list may already have changed while a restart is pending.
  const active = running.filter((entry) => entry.tailnet === tailnet);
  const [live] = active;
  if (
    active.length !== 1 ||
    live?.state !== "running" ||
    live.source !== "explicit" ||
    live.controlUrl !== network.controlUrl ||
    !live.domains.includes(baseHost) ||
    running.some((entry) => fallbackCollision(baseHost, entry)) ||
    running.flatMap((entry) => entry.domains).filter((suffix) => overlaps(baseHost, suffix))
      .length !== 1
  )
    return "not-running";

  return "candidate-for-owner-verification";
};
