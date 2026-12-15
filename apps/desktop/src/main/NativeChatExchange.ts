// @effect-diagnostics-next-line nodeBuiltinImport:off - Synchronous SHA-256 inside the main-process attempt check.
import * as NodeCrypto from "node:crypto";

import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const confirmation = "x-lazurio-native-chat-confirmation";
const digest = (text: string) => NodeCrypto.hash("sha256", text, "base64url");
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const hostedId = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
export const isHostedId = (id: unknown): id is string =>
  typeof id === "string" && hostedId.test(id);
const sha256 = /^[\w-]{42}[AEIMQUYcgkosw048]$/u;
const Grant = Schema.Literals(["assignee", "service", "team-member"]);
const decodeAuthorization = Schema.decodeUnknownOption(
  Schema.Struct({
    version: Schema.Literal(1),
    pairingAttemptHash: Schema.String,
    hosting: Schema.NonEmptyString,
    origin: Schema.String,
    subject: Schema.String,
    organization: Schema.NullOr(Schema.String),
    grant: Grant,
    authorization_duration_continuity: Schema.Literals([
      "proven",
      "unverified_github_only",
      "unverified_legacy_personal",
      "unverified_legacy_issuer",
    ]),
    authorization_duration: Schema.NullOr(Schema.String),
  }),
  { onExcessProperty: "error" },
);

// A fresh immutable object for each request. The main process retains the exact
// object only while the sign-in, directory selection, key and attempt are current.
// The origin and allowed grant come from the trusted selection. The hash is
// H(the original pairing proof's jti), never the jti of the exchange proof.
const Selection = Schema.Struct({
  authSessionId: Schema.String,
  environmentId: Schema.String,
  subject: Schema.String,
  organization: Schema.NullOr(Schema.String),
  grant: Grant,
  origin: Schema.String,
});
export type PairingSelection = typeof Selection.Type;
const decodeSelection = Schema.decodeUnknownOption(Selection);
export const pairingSelection = (input: unknown) => {
  const decoded = decodeSelection(input);
  if (Option.isNone(decoded)) return undefined;
  const host = decoded.value;
  const org = host.organization;
  if (
    !host.authSessionId.trim() ||
    !uuid.test(host.environmentId) ||
    !uuid.test(host.subject) ||
    (org !== null && !uuid.test(org) && !/^[1-9][0-9]{0,19}$/u.test(org))
  )
    return undefined;
  return host;
};

interface PairingBinding extends PairingSelection {
  readonly pairingAttemptHash: string;
  readonly jkt: string;
}

interface HostAttempt extends PairingBinding {
  readonly operation: "native-v1" | "ordinary" | "refresh" | "legacy";
  readonly startedAtMs: number;
  readonly previous: {
    readonly installationId: string;
    readonly sessionExpiresAtMs: number;
  } | null;
}

// Internal snapshots, not a wire format. The caller owns TLS, validated gateway
// v1 pairing (including canonical UTC to epoch milliseconds), DPoP grant
// decoding and the same-origin descriptor read. Only a native code exchange
// sent by POST /oauth/token with the retained key can be marked native-v1.
export interface ExchangeInput {
  readonly host: HostAttempt;
  readonly current: HostAttempt | undefined;
  readonly pairing: {
    readonly authorization: unknown;
    readonly credential: Redacted.Redacted<string>;
    readonly expiresAtMs: number;
    readonly leaseExpiresAtMs: number;
    readonly sessionExpiresAtMs: number;
  };
  readonly response: {
    readonly status: number;
    readonly rawHeaders: unknown;
    readonly tokenType: string;
    readonly accessToken: Redacted.Redacted<string>;
    readonly expiresIn: number;
  };
  readonly installationId: string;
  readonly nowMs: number;
}

const isRawHeaders = Schema.is(Schema.Array(Schema.String));
export const singleConfirmation = (fields: unknown) => {
  if (!isRawHeaders(fields) || fields.length % 2 !== 0) return undefined;
  let found: readonly [string, string] | undefined;
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i]?.toLowerCase() !== confirmation) continue;
    if (found !== undefined) return undefined;
    const name = fields[i];
    const value = fields[i + 1];
    if (!name || !value?.startsWith("v2.") || !sha256.test(value.slice(3))) return undefined;
    found = [name, value];
  }
  return found;
};

const secretHash = Option.liftThrowable((value: Redacted.Redacted<string>) => {
  // A concurrent sign-out can already have wiped the value.
  const text = Redacted.value(value);
  return text.isWellFormed() && /\S/u.test(text) ? digest(text) : undefined;
});

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

// The same gateway decision must match both at pairing and at exchange.
export const matchingAuthorization = (host: PairingBinding, input: unknown) => {
  if (!sha256.test(host.jkt) || !sha256.test(host.pairingAttemptHash)) return undefined;
  const decoded = decodeAuthorization(input);
  if (Option.isNone(decoded)) return undefined;
  const a = decoded.value;
  const {
    organization,
    grant,
    authorization_duration: duration,
    authorization_duration_continuity: continuity,
  } = a;
  if (
    a.pairingAttemptHash !== host.pairingAttemptHash ||
    a.origin !== host.origin ||
    a.subject !== host.subject ||
    organization !== host.organization ||
    grant !== host.grant ||
    !a.hosting.trim() ||
    !a.hosting.isWellFormed()
  )
    return undefined;
  if (continuity === "proven") {
    if (
      !duration?.startsWith("v1:") ||
      !sha256.test(duration.slice(3)) ||
      (organization === null ? grant !== "assignee" : !uuid.test(organization))
    )
      return undefined;
  } else if (
    duration !== null ||
    (continuity === "unverified_legacy_personal" &&
      (organization !== null || grant !== "assignee")) ||
    (continuity === "unverified_github_only" && grant !== "team-member")
  )
    return undefined;

  return a;
};

// Correlation only. The server enforces consumption before C and elects the
// winner. A match proves neither current access nor continuity for local work.
export const matchesNativeChatExchange = ({
  host,
  current,
  pairing,
  response,
  installationId,
  nowMs,
}: ExchangeInput): boolean => {
  if (
    !host ||
    host !== current ||
    host.operation !== "native-v1" ||
    !pairingSelection(host) ||
    !isHostedId(installationId) ||
    response.status !== 200 ||
    response.tokenType !== "DPoP"
  )
    return false;
  const received = singleConfirmation(response.rawHeaders);
  if (received === undefined) return false;

  const a = matchingAuthorization(host, pairing.authorization);
  if (a === undefined) return false;
  const {
    organization,
    grant,
    authorization_duration: duration,
    authorization_duration_continuity: continuity,
  } = a;

  const { expiresAtMs: c, leaseExpiresAtMs: l, sessionExpiresAtMs: s } = pairing;
  const { startedAtMs: start, previous } = host;
  const e = response.expiresIn;
  const tokenEnd = start + 1000 * e;
  // C limits redemption, not delivery after a successful exchange. Never
  // restart E at receipt or extend the original session on renewal.
  if (
    ![start, nowMs, c, l, s, e, tokenEnd].every(positive) ||
    start >= c ||
    c > l ||
    l > s ||
    nowMs < start ||
    nowMs >= Math.min(l, s, tokenEnd) ||
    (previous !== null &&
      (previous?.installationId !== installationId ||
        !positive(previous.sessionExpiresAtMs) ||
        nowMs >= previous.sessionExpiresAtMs))
  )
    return false;

  const code = Option.getOrUndefined(secretHash(pairing.credential));
  const token = Option.getOrUndefined(secretHash(response.accessToken));
  if (code === undefined || token === undefined) return false;
  const fields = [
    "lazurio.native-chat.exchange.v2",
    host.pairingAttemptHash,
    host.jkt,
    a.hosting,
    host.origin,
    host.subject,
    organization,
    grant,
    continuity,
    duration,
    c,
    l,
    s,
    code,
    token,
    e,
    installationId,
  ];
  return received[1] === "v2." + digest(JSON.stringify(fields));
};
