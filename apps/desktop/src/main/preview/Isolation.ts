import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// This checks a trace, never authorizes a launch. Electron can act on its arguments before
// application JavaScript runs. Neither a flag nor a report supplied by that process is proof.
const name = "Lazurio App (Beta Electron)";
const identifier = "io.lazurio.app.beta.electron";
const Observation = Schema.Struct({
  source: Schema.Literal("verified-entry"),
  args: Schema.Tuple([]),
  environment: Schema.Record(Schema.String, Schema.Unknown),
  bundleId: Schema.Literal(identifier),
  bundleName: Schema.Literal(name),
  productName: Schema.Literal(name),
  signature: Schema.Literal("verified"),
  team: Schema.String,
  nestedTeams: Schema.Array(Schema.String),
  hardenedRuntime: Schema.Literal(true),
  libraryValidation: Schema.Literal(true),
  sandbox: Schema.Literal(true),
  networkEntitlements: Schema.Tuple([]),
  networkAttempts: Schema.Tuple([]),
  launchedHelpers: Schema.Tuple([]),
  foreignKeychainAccess: Schema.Tuple([]),
  alternateEntrypoints: Schema.Tuple([]),
  redirectedPaths: Schema.Tuple([]),
  nestedSandboxed: Schema.Literal(true),
  fusesMatch: Schema.Literal(true),
  ownerOnly: Schema.Literal(true),
  container: Schema.String,
  canonicalProfile: Schema.String,
  session: Schema.String,
  cache: Schema.String,
  logs: Schema.String,
  crashes: Schema.String,
  lockDirectory: Schema.String,
  keychainService: Schema.Literal(name + " Safe Storage"),
  keychainAccount: Schema.Literal(name),
  sequence: Schema.Tuple([
    Schema.Literal("validate"),
    Schema.Literal("select-profile"),
    Schema.Literal("electron"),
    Schema.Literal("verify-paths"),
    Schema.Literal("lock"),
    Schema.Literal("window"),
  ]),
});
export type StartObservation = typeof Observation.Type;
const decode = Schema.decodeUnknownOption(Observation);

// Pin these independently of the observed process. A matching suffix or a consistent but
// unexpected signer across all nested executables is insufficient.
interface ExpectedBuild {
  readonly container: string;
  readonly team: string;
  readonly nestedCount: number;
}
export const assessStart = (value: unknown, expected: ExpectedBuild): "isolated" | "refused" => {
  const observation = decode(value, { onExcessProperty: "error" });
  if (Option.isNone(observation)) return "refused";
  const evidence = observation.value;
  const { container, team, nestedTeams } = evidence;
  if (
    Object.keys(evidence.environment).length !== 0 ||
    container !== expected.container ||
    team !== expected.team ||
    nestedTeams.length !== expected.nestedCount ||
    team.trim() === "" ||
    nestedTeams.length === 0 ||
    nestedTeams.some((nested) => nested !== team) ||
    !container.startsWith("/") ||
    !container.endsWith(`/Containers/${identifier}/Data`) ||
    container
      .slice(1)
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    return "refused";
  }
  const profile = container + "/Profile";
  return evidence.canonicalProfile === profile &&
    evidence.lockDirectory === profile &&
    evidence.session === profile + "/Session" &&
    evidence.cache === profile + "/Cache" &&
    evidence.logs === profile + "/Logs" &&
    evidence.crashes === profile + "/Crashes"
    ? "isolated"
    : "refused";
};
