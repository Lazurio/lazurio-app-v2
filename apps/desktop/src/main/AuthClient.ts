// @effect-diagnostics-next-line nodeBuiltinImport:off - RFC 8252's loopback listener, closed after one request.
import * as NodeHttp from "node:http";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { Locale } from "../ui/messages.ts";
import { classifyDirectory } from "./AppEnvironmentDirectory.ts";
import { LAZURIO_AUTH_ISSUER } from "./Navigation.ts";
import { NO_KEYSTORE, type Keystore } from "./NodeKeys.ts";
import { SIGN_IN_PAGE_HEADERS, signInPage, type SignInOutcome } from "./SignInPage.ts";

// The app's own sign-in with Lazurio Auth: the public client `lazurio-app`, Authorization Code
// with PKCE S256 in the system's browser and a one-time loopback return (RFC 8252). The refresh
// token stays in the main process, sealed by the system's keystore (ADR 0003); the access token
// lives in memory only. Neither ever leaves this module, and neither reaches a log or an error.

export const CLIENT_ID = "lazurio-app";
// The optional scope whose access token Lazurio Auth takes for an Environment's hand-over.
export const DEVICE_ENTRY_SCOPE = "lazurio-device-entry";
// The optional scope whose access token Lazurio Auth takes for the person's network directory
// (Auth, docs/network-directory-read.md).
export const NETWORK_DIRECTORY_SCOPE = "lazurio-network-directory";
// The optional scope whose access token Lazurio Auth issues for native Chat pairing with an
// Environment's Launchpad. Requested only when nativeChatEnabled is true; kept in main process.
export const NATIVE_CHAT_PAIRING_SCOPE = "lazurio-native-chat-pairing";
const ENVIRONMENT_DIRECTORY_SCOPE = "lazurio-environment-directory";
const NETWORK_DIRECTORY_SCHEMA = "lazurio.network-directory.v1";

const DEFAULT_SIGN_IN_TIMEOUT = Duration.minutes(5);
// How far the computer's clock may differ from Lazurio Auth's for an ID token's times.
const CLOCK_SKEW_SECONDS = 60;
const REVOCATION_WITHIN = Duration.seconds(5);
// How often a revocation that found no answer is tried again while the app runs.
export const REVOKE_AGAIN_EVERY = Duration.seconds(15);
// How often cold-start account verification retries while Lazurio Auth is unreachable.
export const VERIFY_ACCOUNT_AGAIN_EVERY = Duration.seconds(15);
const HAND_OVER_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export type AuthState = "signedOut" | "signedIn";

// Verified (issuer, sub) owner of the active sign-in session, held strictly in the main process.
export interface VerifiedAccount {
  readonly issuer: string;
  readonly subject: string;
}

// Chat owner verification state: "signed-out", "needs-sign-in" (legacy session without `sub`),
// "unverified" (cold-start session awaiting live Auth check), or "verified" (confirmed live).
type ChatAccountStatus = "signed-out" | "needs-sign-in" | "unverified" | "verified";

export interface ChatAccountSnapshot {
  readonly status: ChatAccountStatus;
  readonly account: Option.Option<VerifiedAccount>;
  readonly sessionId: Option.Option<string>;
}

export class InvalidIssuerError extends Schema.TaggedError<InvalidIssuerError>()(
  "InvalidIssuerError",
  { problem: Schema.String },
) {
  override get message(): string {
    return `sign-in issuer: ${this.problem}`;
  }
}

export class SignInError extends Schema.TaggedError<SignInError>()("SignInError", {
  // in-progress: another sign-in runs; cancelled: a sign-out ended it; timed-out: the whole
  // sign-in took too long; the others: the browser, the return or the tokens failed.
  reason: Schema.Literals([
    "in-progress",
    "cancelled",
    "browser",
    "loopback",
    "timed-out",
    "denied",
    "state-mismatch",
    "invalid-callback",
    "token-refused",
    "invalid-tokens",
    "invalid-id-token",
    "nonce-mismatch",
  ]),
}) {
  override get message(): string {
    return `sign-in: ${this.reason}`;
  }
}

// Lazurio Auth did not answer as it should: no connection, a server error or an answer that is no
// discovery document or token response. A session stays as it was.
export class AuthUnreachableError extends Schema.TaggedError<AuthUnreachableError>()(
  "AuthUnreachableError",
  {
    operation: Schema.Literals(["discovery", "sign-in", "refresh", "hand-over", "networks"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `Lazurio Auth unreachable for ${this.operation}${status}`;
  }
}

// No session: never signed in, signed out, or Lazurio Auth refused the refresh token because the
// person's session there ended. A new sign-in is needed.
export class SignedOutError extends Schema.TaggedError<SignedOutError>()("SignedOutError", {}) {
  override get message(): string {
    return "signed out of Lazurio Auth";
  }
}

// The local sign-out had a storage or revocation failure.
export class SignOutError extends Schema.TaggedError<SignOutError>()("SignOutError", {
  // session-not-removed: the file stays against the person's will. revocation-not-saved: the
  // token could not wait sealed for a later revocation, and Auth did not revoke it at once either.
  reason: Schema.Literals(["session-not-removed", "revocation-not-saved"]),
}) {
  override get message(): string {
    return this.reason === "revocation-not-saved"
      ? "sign-out: signed out here, but Lazurio Auth did not revoke the token and it could not be kept to try again"
      : "sign-out: the sealed session could not be removed from this device";
  }
}

// The codes of the route's `{"error": "<code>"}` (Auth, docs/device-channel-entry.md).
const HandOverRefusalCode = Schema.Literals([
  "invalid_request",
  "unauthorized",
  "not_found",
  "forbidden",
  "agent_entry_not_member",
  "environment_state_conflict",
  "application_record_inconsistent",
]);

export class HandOverError extends Schema.TaggedError<HandOverError>()("HandOverError", {
  // invalid-origin: no `https://<host>` origin; scope-not-granted: no token with the scope
  // lazurio-device-entry and its one audience; then Auth's 404, 403, 409, 503 and a second 401.
  reason: Schema.Literals([
    "invalid-origin",
    "scope-not-granted",
    "unknown-environment",
    "not-permitted",
    "not-member",
    "environment-state-conflict",
    "unavailable",
    "unauthorized",
    "unexpected",
  ]),
  status: Schema.optional(Schema.Number),
  // Auth's own code of a refusal, for a more precise reason to show.
  code: Schema.optional(HandOverRefusalCode),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    const code = this.code === undefined ? "" : `, ${this.code}`;
    return `device hand-over: ${this.reason}${status}${code}`;
  }
}

export class NetworkDirectoryError extends Schema.TaggedError<NetworkDirectoryError>()(
  "NetworkDirectoryError",
  {
    // scope-not-granted: no token with the scope lazurio-network-directory and its one audience;
    // then Auth's 401, its two 503s and any other answer.
    reason: Schema.Literals([
      "scope-not-granted",
      "unauthorized",
      "unavailable",
      "inconsistent",
      "unexpected",
    ]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `network directory: ${this.reason}${status}`;
  }
}

export class NativeChatPairingAuthError extends Schema.TaggedError<NativeChatPairingAuthError>()(
  "NativeChatPairingAuthError",
  {
    // scope-not-granted: feature flag off, session lacks lazurio-native-chat-pairing, issuer
    // rejected the scope, or refreshed token lacks the exact single scope and single audience.
    reason: Schema.Literals(["scope-not-granted", "unauthorized", "unavailable", "unexpected"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `native chat pairing auth: ${this.reason}${status}`;
  }
}

// One network of the person's directory as Auth answers it: its name, its control server and,
// when Auth knows them all, the DNS suffixes of the person's Organizations it serves, or, for a
// personal network, of the person's own Personal Environments in it.
export interface DirectoryNetwork {
  readonly tailnet: string;
  readonly controlUrl: string;
  readonly domains?: ReadonlyArray<string>;
  // A personal network (`personalNetworks`): routed only by its own domains, never by its control
  // server's suffix.
  readonly personal?: true;
}

// A one-time hand-over for one Environment. Only the Device helper's channel may read it.
export interface HandOver {
  readonly handOver: Redacted.Redacted<string>;
  readonly expiresIn: Duration.Duration;
}

export interface AuthClientOptions {
  // Tests only: another issuer, `https://<host>` and the realm's path without a trailing slash,
  // or a loopback one over plain HTTP. The app always uses LAZURIO_AUTH_ISSUER (docs/adr/0008).
  readonly issuer?: string;
  readonly keystore: Keystore;
  // Where the sealed session lives, in the app's userData.
  readonly sessionPath: string;
  // The existing one-shot restart warning also applies before session restoration.
  readonly unrevokedOnRestart?: boolean;
  // Development builds only: Linux without a keystore seals with Chromium's fixed password.
  // Otherwise a session without a keystore lives in memory only.
  readonly allowWithoutKeystore: boolean;
  // Opens the address in the system's browser (shell.openExternal), never in a view of the app.
  readonly openBrowser: (address: string) => Effect.Effect<void, SignInError>;
  // A sign-in for another browser (signInElsewhere) hands its address here and opens nothing.
  readonly offerAddress?: (address: string) => Effect.Effect<void>;
  // The language of the page the browser shows after the return.
  readonly locale: Locale;
  // Optional scopes a sign-in asks for besides `openid`; by default lazurio-device-entry and
  // lazurio-network-directory (plus lazurio-native-chat-pairing only when nativeChatEnabled is true).
  readonly scopes?: ReadonlyArray<string>;
  // Off by default: when true, sign-in also requests lazurio-native-chat-pairing and
  // nativeChatPairingToken may refresh single-scope pairing tokens.
  readonly nativeChatEnabled?: boolean;
  readonly signInTimeout?: Duration.Input;
  // Tests only: how long a sign-out waits for Lazurio Auth's answer to its revocation.
  readonly revocationWithin?: Duration.Input;
}

export interface AuthClientShape {
  readonly state: Effect.Effect<AuthState>;
  // Opaque identifier of the active sign-in session (changes on every new sign-in; none while
  // signed out). Binds persisted Native Chat credentials across restarts.
  readonly sessionId: Effect.Effect<Option.Option<string>>;
  // Verified (issuer, sub) owner of the active session; none while signed out, on a legacy
  // session without `sub`, or after cold start until `verifyAccount` confirms it live with Auth.
  readonly account: Effect.Effect<Option.Option<VerifiedAccount>>;
  // Current Chat account verification snapshot and every change (including session replacement).
  readonly chatAccount: Effect.Effect<ChatAccountSnapshot>;
  readonly chatAccountChanges: Stream.Stream<ChatAccountSnapshot>;
  // Live verification after cold start (refresh with `openid`): confirms the session still holds
  // at Lazurio Auth and that returned claims match `(issuer, sub)`. Fails with SignedOutError on
  // refusal or claim mismatch, AuthUnreachableError while offline/unreachable; returns none on a
  // legacy session without `sub` or if the session changed while waiting.
  readonly verifyAccount: Effect.Effect<
    Option.Option<VerifiedAccount>,
    SignedOutError | AuthUnreachableError
  >;
  // The signed-in person's name from the sign-in's ID token (`name`, else `preferred_username`),
  // when it carried one; none when signed out.
  readonly accountName: Effect.Effect<Option.Option<string>>;
  // After a sign-in of another account than the last one on this computer: that account's name
  // (empty when its ID token named none), for the strip's label; none otherwise and once signed out.
  readonly otherAccount: Effect.Effect<Option.Option<string>>;
  // The person closed that notice: it stays closed, also after a restart, until the next sign-in.
  readonly dismissOtherAccount: Effect.Effect<void>;
  // The current state, then every change.
  readonly changes: Stream.Stream<AuthState>;
  // One at a time, within its time limit; a sign-out or an interruption cancels it.
  readonly signIn: Effect.Effect<void, SignInError | AuthUnreachableError>;
  // As signIn, for a browser elsewhere, as on another computer: the address is only offered
  // (offerAddress), no browser here opens, and Lazurio Auth asks to sign in (prompt=login), so
  // no existing session of a browser here or there signs the app in by itself.
  readonly signInElsewhere: Effect.Effect<void, SignInError | AuthUnreachableError>;
  // Finishes a sign-in elsewhere with the address the other browser ended on: this computer's
  // return address with its code, which that browser could not open. Any other address fails.
  readonly finishElsewhere: (address: string) => Effect.Effect<void, SignInError>;
  // Ends the session in the app at once, without waiting for a call to Lazurio Auth, then revokes
  // it there. Reports a failure if the sealed session could not be removed.
  readonly signOut: Effect.Effect<void, SignOutError>;
  // Sends again what earlier sign-outs could not revoke; the app repeats it (REVOKE_AGAIN_EVERY).
  readonly revokeLeftOver: Effect.Effect<void>;
  // The last sign-out's token was neither revoked nor kept to try again; a sign-in clears it.
  readonly signOutUnrevoked: Effect.Effect<boolean>;
  readonly signOutLocalProblem: Effect.Effect<Option.Option<"blocked" | "unsaved">>;
  // Whether this run still tries to revoke it: its token waits in memory for revokeLeftOver.
  readonly signOutRetries: Effect.Effect<boolean>;
  // `origin` is `https://<the host of the Environment's Launchpad>`.
  readonly handOver: (
    origin: string,
  ) => Effect.Effect<HandOver, HandOverError | SignedOutError | AuthUnreachableError>;
  // The networks the person may try to join, from Lazurio Auth's network directory. A hint, never
  // a grant: Headscale and the Organization's approvals decide.
  readonly networks: Effect.Effect<
    ReadonlyArray<DirectoryNetwork>,
    NetworkDirectoryError | SignedOutError | AuthUnreachableError
  >;
  // Main-process diagnostics only. Requires an explicit scope and a verified session.
  readonly environmentDirectory: (
    sessionId: string,
  ) => Effect.Effect<ReturnType<typeof classifyDirectory>>;
  // Refreshes a single-scope, single-audience access token for native Chat pairing, kept strictly
  // in the main process. Fails with scope-not-granted without signing out when disabled or absent.
  readonly nativeChatPairingToken: Effect.Effect<
    Redacted.Redacted<string>,
    NativeChatPairingAuthError | SignedOutError | AuthUnreachableError
  >;
}

export class AuthClient extends Context.Service<AuthClient, AuthClientShape>()(
  "@lazurio/app-desktop/main/AuthClient",
) {}

const Discovery = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  revocation_endpoint: Schema.optional(Schema.String),
});
const decodeDiscovery = Schema.decodeUnknownOption(Discovery);

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.Number,
  refresh_token: Schema.optional(Schema.String),
  id_token: Schema.optional(Schema.String),
  scope: Schema.optional(Schema.String),
});
type TokenResponse = typeof TokenResponse.Type;
const decodeTokenResponse = Schema.decodeUnknownOption(TokenResponse);
// Only for disposing of a rotation when the rest of the response cannot be trusted.
const decodeRotation = Schema.decodeUnknownOption(Schema.Struct({ refresh_token: Schema.String }));
const decodeTokenError = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const IdTokenClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  azp: Schema.optional(Schema.String),
  nonce: Schema.optional(Schema.String),
  exp: Schema.Number,
  iat: Schema.Number,
  name: Schema.optional(Schema.String),
  preferred_username: Schema.optional(Schema.String),
  sub: Schema.optional(Schema.String),
});
const decodeIdTokenClaims = Schema.decodeUnknownOption(Schema.fromJsonString(IdTokenClaims));

const NetworkDirectoryResponse = Schema.Struct({
  schema: Schema.Literal(NETWORK_DIRECTORY_SCHEMA),
  networks: Schema.Array(
    Schema.Struct({
      tailnet: Schema.String,
      controlUrl: Schema.String,
      organizations: Schema.Array(Schema.Struct({ id: Schema.String })),
      domains: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  // The personal networks where the person has a Personal Environment (task-2026-11-28-701): no
  // Organization, and the base hosts of those Environments as their suffixes.
  personalNetworks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        tailnet: Schema.String,
        controlUrl: Schema.String,
        domains: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
});
const decodeNetworkDirectoryResponse = Schema.decodeUnknownOption(NetworkDirectoryResponse);
const decodeNetworkDirectoryRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ error: Schema.String }),
);

const HandOverResponse = Schema.Struct({ handOver: Schema.String, expiresIn: Schema.Number });
const decodeHandOverResponse = Schema.decodeUnknownOption(HandOverResponse);
const decodeHandOverRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ error: HandOverRefusalCode }),
);

// An access token's audiences and identity claims, read only to check what Lazurio Auth answered;
// the token is verified by Auth, which takes it.
const AccessTokenClaims = Schema.Struct({
  azp: Schema.optional(Schema.Unknown),
  iat: Schema.optional(Schema.Unknown),
  exp: Schema.optional(Schema.Unknown),
  iss: Schema.optional(Schema.String),
  sub: Schema.optional(Schema.String),
  aud: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  scope: Schema.optional(Schema.String),
});
const decodeAccessTokenClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(AccessTokenClaims),
);

const SessionRecord = Schema.Struct({
  issuer: Schema.String,
  clientId: Schema.String,
  refreshToken: Schema.String,
  scope: Schema.String,
  // Opaque sign-in session identifier; legacy sealed records without one get one on open.
  sessionId: Schema.optional(Schema.String),
  // Verified OIDC subject from the sign-in's ID token; legacy sealed records before it have none.
  sub: Schema.optional(Schema.String),
  // The person's name for the window, sealed with the session; sessions before it have none.
  name: Schema.optional(Schema.String),
  // The sign-in was of another account than the one before, so a restart still says so.
  otherAccount: Schema.optional(Schema.Boolean),
});
const encodeSessionRecord = Schema.encodeOption(Schema.fromJsonString(SessionRecord));
const decodeSessionRecord = Schema.decodeUnknownOption(Schema.fromJsonString(SessionRecord));

// The refresh tokens of sign-outs whose revocation found no answer yet, sealed like the session.
const RevocationsRecord = Schema.Struct({
  issuer: Schema.String,
  clientId: Schema.String,
  refreshTokens: Schema.Array(Schema.String),
});
const encodeRevocations = Schema.encodeOption(Schema.fromJsonString(RevocationsRecord));
const decodeRevocations = Schema.decodeUnknownOption(Schema.fromJsonString(RevocationsRecord));

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

const issuerOf = (address: string): Result.Result<string, InvalidIssuerError> => {
  const invalid = (problem: string) => Result.fail(new InvalidIssuerError({ problem }));
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return invalid("not an address");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return invalid("credentials, a query or a fragment");
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  ) {
    return invalid("not HTTPS");
  }
  return Result.succeed(`${url.origin}${url.pathname.replace(/\/+$/u, "")}`);
};

// An Environment's origin exactly: `https://<host>` with no credentials, path or trailing slash.
const isEnvironmentOrigin = (origin: string): boolean => {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.username === "" && url.origin === origin;
  } catch {
    return false;
  }
};

const randomToken = (): string => Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));

const s256 = (verifier: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest))),
  );

const scopesOf = (scope: string): ReadonlySet<string> =>
  new Set(scope.split(" ").filter((part) => part !== ""));

// The ID token's claims, read without checking its signature: it comes straight from the token
// endpoint over TLS in answer to this sign-in's code and verifier (OIDC Core 3.1.3.7), and the
// app uses it only to match the nonce, never as proof towards anyone else.
const idTokenClaims = (idToken: string) => {
  const payload = idToken.split(".")[1] ?? "";
  return Result.match(Base64Url.decodeString(payload), {
    onFailure: () => Option.none(),
    onSuccess: decodeIdTokenClaims,
  });
};

interface Endpoints {
  readonly authorization: string;
  readonly token: string;
  readonly revocation: string | undefined;
}

// OIDC Core §14 / §12.2: `sub` is compared by exact code points without trimming; only empty or
// whitespace-only values are rejected as invalid.
const exactSubject = (raw: string | undefined): string | undefined =>
  raw !== undefined && raw.length > 0 && raw.trim().length > 0 ? raw : undefined;

interface Session {
  readonly refreshToken: Redacted.Redacted<string>;
  readonly scope: string;
  readonly sessionId: string;
  readonly subject?: string;
  readonly verified: boolean;
  readonly name?: string;
  readonly otherAccount?: true;
}

const SIGNED_OUT_CHAT_ACCOUNT: ChatAccountSnapshot = {
  status: "signed-out",
  account: Option.none(),
  sessionId: Option.none(),
};

// The return to the loopback address, and its answer, which only the first call sends.
interface LoopbackReturn {
  readonly url: URL;
  readonly respond: (outcome: SignInOutcome) => Effect.Effect<void>;
}

const respondOnce = (response: NodeHttp.ServerResponse, locale: Locale) => {
  let sent = false;
  return (outcome: SignInOutcome) =>
    Effect.callback<void>((resume) => {
      if (sent || response.writableEnded) return resume(Effect.void);
      sent = true;
      response.writeHead(outcome === "signed-in" ? 200 : 400, SIGN_IN_PAGE_HEADERS);
      response.end(signInPage(locale, outcome), () => resume(Effect.void));
    });
};

// A listener on 127.0.0.1 at a port the system picks, for as long as the scope lives. It takes
// the first GET of the return path and answers every other request with 404. Closing it answers a
// return still waiting, then drops every connection.
const loopback = Effect.fn("AuthClient.loopback")(function* (returnPath: string, locale: Locale) {
  const returned = yield* Deferred.make<LoopbackReturn>();
  let pending: Option.Option<LoopbackReturn> = Option.none();
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, SignInError>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (request.method !== "GET" || url.pathname !== returnPath || Option.isSome(pending)) {
          response.writeHead(404, { "cache-control": "no-store" });
          response.end();
          return;
        }
        const taken: LoopbackReturn = { url, respond: respondOnce(response, locale) };
        pending = Option.some(taken);
        Deferred.doneUnsafe(returned, Effect.succeed(taken));
      });
      server.once("error", () => resume(Effect.fail(new SignInError({ reason: "loopback" }))));
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () =>
        resume(Effect.succeed(server)),
      );
    }),
    (server) =>
      Effect.gen(function* () {
        if (Option.isSome(pending)) yield* pending.value.respond("failed");
        yield* Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
          server.closeAllConnections();
        });
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new SignInError({ reason: "loopback" });
  }
  // The return address a person brought from a browser on another computer, whose own loopback it
  // reached instead: taken as if it came here, once, and only on the return path.
  const take = (url: URL): boolean => {
    if (url.pathname !== returnPath || Option.isSome(pending)) return false;
    const taken: LoopbackReturn = { url, respond: () => Effect.void };
    pending = Option.some(taken);
    Deferred.doneUnsafe(returned, Effect.succeed(taken));
    return true;
  };
  return { port: address.port, returned: Deferred.await(returned), take };
});

export const layer = (options: AuthClientOptions) =>
  Layer.effect(
    AuthClient,
    Effect.gen(function* () {
      const issuer = yield* Effect.fromResult(issuerOf(options.issuer ?? LAZURIO_AUTH_ISSUER));
      const http = yield* HttpClient.HttpClient;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const nativeChatEnabled = options.nativeChatEnabled === true;
      const defaultScopes = nativeChatEnabled
        ? [DEVICE_ENTRY_SCOPE, NETWORK_DIRECTORY_SCOPE, NATIVE_CHAT_PAIRING_SCOPE]
        : [DEVICE_ENTRY_SCOPE, NETWORK_DIRECTORY_SCOPE];
      const requestedScopes = options.scopes ?? defaultScopes;
      const revocationWithin = Duration.fromInputUnsafe(
        options.revocationWithin ?? REVOCATION_WITHIN,
      );
      const signInTimeout = Duration.fromInputUnsafe(
        options.signInTimeout ?? DEFAULT_SIGN_IN_TIMEOUT,
      );
      const issuerOrigin = new URL(issuer).origin;

      // A session survives a restart only where the system's keystore seals it (ADR 0003).
      const backend = options.keystore.backend();
      const persists =
        options.keystore.available() &&
        (backend === undefined || !NO_KEYSTORE.has(backend) || options.allowWithoutKeystore);
      if (!persists) {
        yield* Effect.logWarning("auth: no keystore, so a session lasts only while the app runs");
      }

      // Lazurio Auth sees no trace headers, and no span records a request of this module.
      const send = (request: HttpClientRequest.HttpClientRequest) =>
        http.execute(request).pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      const jsonOf = (response: HttpClientResponse.HttpClientResponse) =>
        response.json.pipe(Effect.orElseSucceed(() => null));

      let endpoints: Option.Option<Endpoints> = Option.none();
      const discover = Effect.fn("AuthClient.discover")(function* () {
        if (Option.isSome(endpoints)) return endpoints.value;
        const unreachable = (status?: number) =>
          new AuthUnreachableError({ operation: "discovery", status });
        const response = yield* send(
          HttpClientRequest.get(`${issuer}/.well-known/openid-configuration`),
        ).pipe(Effect.mapError(() => unreachable()));
        if (response.status !== 200) return yield* unreachable(response.status);
        const document = decodeDiscovery(yield* jsonOf(response));
        // Every endpoint must be the issuer's own (OIDC Discovery 4.3).
        const sameOrigin = (address: string | undefined) => {
          try {
            return address === undefined || new URL(address).origin === issuerOrigin;
          } catch {
            return false;
          }
        };
        if (
          Option.isNone(document) ||
          document.value.issuer !== issuer ||
          !sameOrigin(document.value.authorization_endpoint) ||
          !sameOrigin(document.value.token_endpoint) ||
          !sameOrigin(document.value.revocation_endpoint)
        ) {
          return yield* unreachable(200);
        }
        const found: Endpoints = {
          authorization: document.value.authorization_endpoint,
          token: document.value.token_endpoint,
          revocation: document.value.revocation_endpoint,
        };
        endpoints = Option.some(found);
        return found;
      });

      const state = yield* SubscriptionRef.make<AuthState>("signedOut");
      const chatAccountRef =
        yield* SubscriptionRef.make<ChatAccountSnapshot>(SIGNED_OUT_CHAT_ACCOUNT);
      let session: Option.Option<Session> = Option.none();
      const chatAccountSnapshotOf = (current: Option.Option<Session>): ChatAccountSnapshot => {
        if (Option.isNone(current)) return SIGNED_OUT_CHAT_ACCOUNT;
        const { subject, verified, sessionId } = current.value;
        if (subject === undefined) {
          return {
            status: "needs-sign-in",
            account: Option.none(),
            sessionId: Option.some(sessionId),
          };
        }
        if (!verified) {
          return {
            status: "unverified",
            account: Option.none(),
            sessionId: Option.some(sessionId),
          };
        }
        return {
          status: "verified",
          account: Option.some({ issuer, subject }),
          sessionId: Option.some(sessionId),
        };
      };
      // Refreshes one at a time, so a rotated refresh token is never used twice.
      const lock = yield* Semaphore.make(1);
      // The session's and the revocations' files and memory change one at a time. Never held over
      // a call to Lazurio Auth, so a sign-out ends the session at once, whatever Auth does.
      const files = yield* Semaphore.make(1);
      // Revocations one at a time, so no token is sent twice at once.
      const revoking = yield* Semaphore.make(1);
      const revocationsPath = path.join(path.dirname(options.sessionPath), "revocations.sealed");
      // A mark, with no token in it, that a sign-out stayed unrevoked: the next start, after a
      // restart or a quit, says so again until a sign-in. Written even without a keystore.
      const unrevokedMarkPath = path.join(path.dirname(options.sessionPath), "sign-out-unrevoked");
      // The refresh tokens of sign-outs that Lazurio Auth has not answered yet.
      let unrevoked: ReadonlyArray<string> = [];
      // The token of the last sign-out that was neither revoked nor kept, until a later attempt
      // in this run revokes it or a sign-in starts anew.
      let unrevokedAtSignOut: Option.Option<string> = Option.none();
      // An earlier run left an anonymous warning on disk or in the restart arguments.
      let unrevokedEarlier = false;
      // A warning is not an account identifier. A remaining file cannot be used or
      // discarded on that evidence alone, even if a remote revocation succeeds.
      let localProblem: "blocked" | "unsaved" | undefined;
      const markUnrevoked = (marked: boolean) =>
        (marked
          ? fileSystem
              .makeDirectory(path.dirname(unrevokedMarkPath), { recursive: true })
              .pipe(Effect.andThen(fileSystem.writeFileString(unrevokedMarkPath, "")))
          : fileSystem.remove(unrevokedMarkPath, { force: true })
        ).pipe(
          Effect.as(true),
          Effect.catch(() =>
            Effect.logError("auth: the mark of an unrevoked sign-out could not be changed").pipe(
              Effect.as(false),
            ),
          ),
        );

      const writeSealed = Effect.fn("AuthClient.writeSealed")(function* (
        file: string,
        text: Option.Option<string>,
      ) {
        if (Option.isNone(text)) return yield* Effect.fail("not encoded");
        const sealed = yield* Effect.try({
          try: () => options.keystore.seal(text.value),
          catch: () => "not sealed",
        });
        const next = `${file}.new`;
        yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
        yield* fileSystem.remove(next, { force: true });
        yield* fileSystem.writeFile(next, sealed, { mode: 0o600 });
        yield* fileSystem.rename(next, file);
      });
      const openSealed = (file: string) =>
        fileSystem
          .readFile(file)
          .pipe(
            Effect.flatMap((sealed) =>
              Effect.try({ try: () => options.keystore.open(sealed), catch: () => "not opened" }),
            ),
          );

      // A queued token also rules out restoring that exact session. Keep this evidence on disk
      // even after Auth answers, until removal or a successful replacement of the session file.
      let retained: ReadonlyArray<string> = [];
      let savedSession: Pick<Session, "sessionId" | "refreshToken"> | undefined;
      const saveSession = Effect.fn("AuthClient.saveSession")(
        function* (saved: Session) {
          if (!persists) return;
          yield* writeSealed(
            options.sessionPath,
            encodeSessionRecord({
              issuer,
              clientId: CLIENT_ID,
              refreshToken: Redacted.value(saved.refreshToken),
              scope: saved.scope,
              sessionId: saved.sessionId,
              ...(saved.subject === undefined ? {} : { sub: saved.subject }),
              ...(saved.name === undefined ? {} : { name: saved.name }),
              ...(saved.otherAccount === true ? { otherAccount: true } : {}),
            }),
          );
          savedSession = { sessionId: saved.sessionId, refreshToken: saved.refreshToken };
          retained = [];
          // A fresh in-memory sign-in may first persist on a later rotation.
          if (localProblem !== undefined || unrevokedEarlier || Option.isSome(unrevokedAtSignOut)) {
            localProblem = undefined;
            yield* markUnrevoked(false);
          }
        },
        Effect.catch(() =>
          Effect.logWarning(
            "auth: the session could not be saved, so it lasts only while the app runs",
          ),
        ),
      );

      // Whether no sealed session is left on disk.
      const removeSession = fileSystem.remove(options.sessionPath, { force: true }).pipe(
        Effect.map(() => {
          savedSession = undefined;
          retained = [];
          return true;
        }),
        Effect.catch(() =>
          Effect.logWarning("auth: the sealed session could not be removed").pipe(Effect.as(false)),
        ),
      );

      const openSession = Effect.gen(function* () {
        if (!persists) return Option.none<Session>();
        const exists = yield* fileSystem
          .exists(options.sessionPath)
          .pipe(Effect.orElseSucceed(() => true));
        if (!exists) {
          localProblem = undefined;
          return Option.none<Session>();
        }
        // Only a queued revocation can justify inspecting this file for cleanup.
        if (localProblem !== undefined && unrevoked.length === 0) return Option.none<Session>();
        const opened = yield* openSealed(options.sessionPath).pipe(
          Effect.map(decodeSessionRecord),
          Effect.orElseSucceed(() => Option.none<typeof SessionRecord.Type>()),
        );
        if (
          Option.isNone(opened) ||
          opened.value.issuer !== issuer ||
          opened.value.clientId !== CLIENT_ID
        ) {
          // A temporary read failure cannot prove that none of the queued tokens match.
          retained = unrevoked;
          yield* Effect.logWarning(
            "auth: the sealed session does not open, so the app is signed out",
          );
          return Option.none<Session>();
        }
        // Before even migrating a legacy record, and before publishing any signed-in state.
        if (unrevoked.includes(opened.value.refreshToken)) {
          retained = [opened.value.refreshToken];
          if (yield* removeSession) localProblem = undefined;
          return Option.none<Session>();
        }
        if (localProblem !== undefined) return Option.none<Session>();
        const existingSessionId = opened.value.sessionId?.trim();
        const restoredSessionId =
          existingSessionId !== undefined && existingSessionId.length > 0
            ? existingSessionId
            : randomToken();
        const restoredSubject = exactSubject(opened.value.sub);
        // A disk record alone never proves live access: cold start stays unverified until Auth answers.
        const restored: Session = {
          refreshToken: Redacted.make(opened.value.refreshToken),
          scope: opened.value.scope,
          sessionId: restoredSessionId,
          ...(restoredSubject === undefined ? {} : { subject: restoredSubject }),
          verified: false,
          ...(opened.value.name === undefined ? {} : { name: opened.value.name }),
          ...(opened.value.otherAccount === true ? { otherAccount: true as const } : {}),
        };
        savedSession = { sessionId: restoredSessionId, refreshToken: restored.refreshToken };
        if (restoredSessionId !== opened.value.sessionId) {
          yield* saveSession(restored);
        }
        return Option.some<Session>(restored);
      });

      // Callers hold `files`. Without a keystore the tokens wait in memory only.
      // Whether the list is on disk as it is in memory (or needs no disk, without a keystore).
      const saveRevocations = Effect.fn("AuthClient.saveRevocations")(
        function* () {
          // Without a keystore the list lives in memory only: not kept for a later start.
          if (!persists || !revocationsReadable) return false;
          const refreshTokens = [...new Set([...unrevoked, ...retained])];
          if (refreshTokens.length === 0) {
            yield* fileSystem.remove(revocationsPath, { force: true });
            return true;
          }
          yield* writeSealed(
            revocationsPath,
            encodeRevocations({ issuer, clientId: CLIENT_ID, refreshTokens }),
          );
          return true;
        },
        Effect.catch(() =>
          Effect.logWarning("auth: the revocations left over could not be saved").pipe(
            Effect.as(false),
          ),
        ),
      );
      const leaveToRevoke = (token: string) => {
        unrevoked = [...unrevoked, token];
        return saveRevocations();
      };
      const revocationsReadable = yield* Effect.gen(function* () {
        if (!persists) return false;
        const exists = yield* fileSystem
          .exists(revocationsPath)
          .pipe(Effect.orElseSucceed(() => true));
        if (!exists) return true;
        const opened = yield* openSealed(revocationsPath).pipe(
          Effect.map(decodeRevocations),
          Effect.orElseSucceed(() => Option.none<typeof RevocationsRecord.Type>()),
        );
        if (
          Option.isSome(opened) &&
          opened.value.issuer === issuer &&
          opened.value.clientId === CLIENT_ID
        ) {
          unrevoked = opened.value.refreshTokens;
          return true;
        }
        // Never restore through, or overwrite, a queue we could not inspect.
        yield* Effect.logWarning("auth: cannot read pending revocations, so the app is signed out");
        return false;
      });

      // The last account signed in on this computer, kept only as a fingerprint of its subject at
      // this issuer, and kept at a sign-out: a sign-in of another account says so (otherAccount).
      const lastAccountPath = path.join(path.dirname(options.sessionPath), "last-account");
      const noteAccount = Effect.fn("AuthClient.noteAccount")(function* (
        subject: string | undefined,
      ) {
        if (subject === undefined || subject === "") return false;
        const fingerprint = yield* s256(`${issuer}\n${subject}`);
        const last = yield* fileSystem
          .readFileString(lastAccountPath)
          .pipe(Effect.option, Effect.map(Option.map((text) => text.trim())));
        yield* fileSystem.makeDirectory(path.dirname(lastAccountPath), { recursive: true }).pipe(
          Effect.andThen(fileSystem.writeFileString(lastAccountPath, fingerprint)),
          Effect.catch(() => Effect.logWarning("auth: the last account could not be noted")),
        );
        return Option.isSome(last) && last.value !== "" && last.value !== fingerprint;
      });

      // Ends the session in memory and on disk. Callers hold `files`.
      const endSession = Effect.gen(function* () {
        const ended = session;
        session = Option.none();
        // A second sign-out, or one for a memory-only replacement, must not
        // remove an unrelated file withheld on the strength of a warning.
        const removed = localProblem === undefined && (yield* removeSession);
        if (Option.isSome(ended)) {
          yield* SubscriptionRef.set(chatAccountRef, SIGNED_OUT_CHAT_ACCOUNT);
          yield* SubscriptionRef.set(state, "signedOut");
        }
        return { ended, removed };
      });

      // A refresh for an access token of exactly `scope`, which only narrows what the sign-in
      // granted (RFC 6749 §6). The token serves one call and is never kept: every purpose asks
      // for its own. A rotated refresh token is kept and sealed. Callers hold the lock.
      const refresh = Effect.fn("AuthClient.refresh")(function* (current: Session, scope: string) {
        const unreachable = (status?: number) =>
          new AuthUnreachableError({ operation: "refresh", status });
        const found = yield* discover().pipe(Effect.mapError(() => unreachable()));
        const response = yield* send(
          HttpClientRequest.post(found.token).pipe(
            HttpClientRequest.bodyUrlParams({
              grant_type: "refresh_token",
              refresh_token: Redacted.value(current.refreshToken),
              client_id: CLIENT_ID,
              scope,
            }),
          ),
        ).pipe(Effect.mapError(() => unreachable()));
        // The session may have ended, or another begun, while Lazurio Auth answered.
        const stillCurrent = () =>
          Option.isSome(session) && session.value.sessionId === current.sessionId;
        const refused = files.withPermits(1)(
          Effect.gen(function* () {
            if (!stillCurrent()) return;
            yield* Effect.logWarning("auth: Lazurio Auth refused the refresh token, so signed out");
            yield* endSession;
          }),
        );
        if (response.status === 400) {
          const tokenError = decodeTokenError(yield* jsonOf(response));
          if (Option.isSome(tokenError) && tokenError.value.error === "invalid_scope") {
            // Issuer rejected only the requested optional scope; preserve the active Auth session.
            return Option.none();
          }
          yield* refused;
          return yield* new SignedOutError();
        }
        if (response.status === 401) {
          yield* refused;
          return yield* new SignedOutError();
        }
        if (response.status !== 200) return yield* unreachable(response.status);
        const directory = scope === ENVIRONMENT_DIRECTORY_SCOPE;
        const body = yield* jsonOf(response);
        const tokens = Option.filter(
          decodeTokenResponse(body),
          (token) => token.token_type.toLowerCase() === "bearer",
        );
        if (!directory && Option.isNone(tokens)) return yield* unreachable(200);
        const claims = Option.flatMap(tokens, (token) =>
          decodeAccessTokenClaims(
            Result.getOrElse(
              Base64Url.decodeString(token.access_token.split(".")[1] ?? ""),
              () => "",
            ),
          ),
        );
        const owner = Option.getOrUndefined(claims);
        const rotated = Option.isSome(tokens)
          ? tokens.value.refresh_token
          : Option.getOrUndefined(decodeRotation(body))?.refresh_token;
        // A successful refresh may have spent the old credential even when its
        // access token is unusable. Settle the rotation before rejecting the read.
        const stillSignedIn = yield* files.withPermits(1)(
          Effect.gen(function* () {
            if (!stillCurrent()) {
              // Never revoke the replacement's own credential on a late answer.
              if (
                rotated !== undefined &&
                (!directory ||
                  Option.isNone(session) ||
                  rotated !== Redacted.value(session.value.refreshToken))
              ) {
                yield* leaveToRevoke(rotated);
              }
              return false;
            }
            if (
              directory &&
              (owner?.iss !== issuer || owner.sub !== current.subject || owner.azp !== CLIENT_ID)
            ) {
              // No trusted owner. The returned credential is only for the existing
              // revocation queue. Its HTTP work runs outside both locks.
              yield* Effect.uninterruptible(
                leaveToRevoke(rotated ?? Redacted.value(current.refreshToken)).pipe(
                  Effect.andThen(endSession),
                ),
              );
              return false;
            }
            if (rotated !== undefined && Option.isSome(session)) {
              const next: Session = { ...session.value, refreshToken: Redacted.make(rotated) };
              session = Option.some(next);
              yield* saveSession(next);
            }
            return true;
          }),
        );
        if (!stillSignedIn || Option.isNone(tokens)) return yield* new SignedOutError();
        if (directory) {
          // Auth bounds both age and lifetime. A bad time bars this GET, but
          // does not invalidate a rotation from the same verified owner.
          const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const iat = owner?.iat;
          const exp = owner?.exp;
          if (
            typeof iat !== "number" ||
            !Number.isSafeInteger(iat) ||
            iat > now ||
            now - iat > 300 ||
            typeof exp !== "number" ||
            !Number.isSafeInteger(exp) ||
            exp <= now ||
            exp <= iat ||
            exp - iat > 300
          )
            return yield* unreachable(200);
        }
        const audience = Option.map(claims, ({ aud }) =>
          aud === undefined ? [] : typeof aud === "string" ? [aud] : aud,
        );
        const jwtScope = Option.flatMap(claims, ({ scope: claimScope }) =>
          Option.fromNullishOr(claimScope),
        );
        const accessTokenIss = Option.getOrUndefined(
          Option.flatMap(claims, ({ iss }) => Option.fromNullishOr(iss)),
        );
        const accessTokenSub = Option.getOrUndefined(
          Option.flatMap(claims, ({ sub }) => Option.fromNullishOr(sub)),
        );
        yield* Effect.logDebug("auth: scoped access token refreshed");
        return Option.some({
          token: Redacted.make(tokens.value.access_token),
          idToken: tokens.value.id_token,
          scope: tokens.value.scope,
          jwtScope,
          audiences: Option.getOrElse(audience, () => []),
          accessTokenIss,
          accessTokenSub,
        });
      });

      // A token for one call of one read: exactly the read's scope and its one audience, which
      // the read's audience shares its name with. Whether the scope is exactly that one (each
      // read's check 2) is Auth's to judge; the pinned Keycloak 26.7.3 answers exactly it, and an
      // older one that kept openid gets Auth's 401. None when Auth granted something else.
      const scopedToken = (scope: string) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (Option.isNone(session)) return yield* new SignedOutError();
            const refreshed = yield* refresh(session.value, scope);
            if (Option.isNone(refreshed)) return Option.none<Redacted.Redacted<string>>();
            const scoped = refreshed.value;
            return scopesOf(scoped.scope ?? "").has(scope) &&
              scoped.audiences.length === 1 &&
              scoped.audiences[0] === scope
              ? Option.some(scoped.token)
              : Option.none<Redacted.Redacted<string>>();
          }),
        );
      const deviceEntryToken = scopedToken(DEVICE_ENTRY_SCOPE).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.catchTags({
          NoSuchElementError: () => Effect.fail(new HandOverError({ reason: "scope-not-granted" })),
        }),
      );
      const networkDirectoryToken = scopedToken(NETWORK_DIRECTORY_SCOPE).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.catchTags({
          NoSuchElementError: () =>
            Effect.fail(new NetworkDirectoryError({ reason: "scope-not-granted" })),
        }),
      );

      const exchange = Effect.fn("AuthClient.exchange")(function* (
        found: Endpoints,
        code: string,
        redirectUri: string,
        verifier: string,
        nonce: string,
      ) {
        const response = yield* send(
          HttpClientRequest.post(found.token).pipe(
            HttpClientRequest.bodyUrlParams({
              grant_type: "authorization_code",
              code,
              redirect_uri: redirectUri,
              client_id: CLIENT_ID,
              code_verifier: verifier,
            }),
          ),
        ).pipe(Effect.mapError(() => new AuthUnreachableError({ operation: "sign-in" })));
        if (response.status === 400 || response.status === 401) {
          return yield* new SignInError({ reason: "token-refused" });
        }
        if (response.status !== 200) {
          return yield* new AuthUnreachableError({ operation: "sign-in", status: response.status });
        }
        const tokens = decodeTokenResponse(yield* jsonOf(response));
        if (
          Option.isNone(tokens) ||
          tokens.value.refresh_token === undefined ||
          tokens.value.token_type.toLowerCase() !== "bearer"
        ) {
          return yield* new SignInError({ reason: "invalid-tokens" });
        }
        // OIDC Core 3.1.3.7: the sign-in counts only with this sign-in's ID token.
        const invalidIdToken = new SignInError({ reason: "invalid-id-token" });
        if (tokens.value.id_token === undefined) return yield* invalidIdToken;
        const claims = idTokenClaims(tokens.value.id_token);
        if (Option.isNone(claims)) return yield* invalidIdToken;
        const { iss, aud, azp, exp, iat } = claims.value;
        const audiences = typeof aud === "string" ? [aud] : aud;
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        if (
          iss !== issuer ||
          !audiences.includes(CLIENT_ID) ||
          ((audiences.length > 1 || azp !== undefined) && azp !== CLIENT_ID) ||
          exp + CLOCK_SKEW_SECONDS <= now ||
          iat - CLOCK_SKEW_SECONDS > now
        ) {
          return yield* invalidIdToken;
        }
        if (claims.value.nonce !== nonce) {
          return yield* new SignInError({ reason: "nonce-mismatch" });
        }
        const name = claims.value.name ?? claims.value.preferred_username;
        return {
          tokens: tokens.value,
          refreshToken: tokens.value.refresh_token,
          name,
          subject: claims.value.sub,
        };
      });

      let signingIn = false;
      // The return a sign-in elsewhere waits for, which the person may bring by hand.
      let awaitingElsewhere: Option.Option<{
        readonly redirectUri: string;
        readonly state: string;
        readonly take: (url: URL) => boolean;
      }> = Option.none();
      // Each sign-out starts a new generation; a sign-in commits only in the one it began in.
      let generation = 0;
      let cancelSignIn: Option.Option<Deferred.Deferred<void>> = Option.none();

      const attempt = Effect.fn("AuthClient.attempt")(function* (
        started: number,
        elsewhere: boolean,
      ) {
        const found = yield* discover();
        const verifier = randomToken();
        const expectedState = randomToken();
        const nonce = randomToken();
        const returnPath = `/callback/${randomToken()}`;
        const listener = yield* loopback(returnPath, options.locale);
        const redirectUri = `http://127.0.0.1:${listener.port}${returnPath}`;

        const authorize = new URL(found.authorization);
        for (const [name, value] of Object.entries({
          response_type: "code",
          client_id: CLIENT_ID,
          redirect_uri: redirectUri,
          scope: ["openid", ...requestedScopes].join(" "),
          state: expectedState,
          nonce,
          code_challenge: yield* s256(verifier),
          code_challenge_method: "S256",
        })) {
          authorize.searchParams.set(name, value);
        }
        if (elsewhere) {
          awaitingElsewhere = Option.some({
            redirectUri,
            state: expectedState,
            take: listener.take,
          });
          authorize.searchParams.set("prompt", "login");
          yield* (options.offerAddress ?? (() => Effect.void))(authorize.toString());
        } else {
          yield* options.openBrowser(authorize.toString());
        }

        const back = yield* listener.returned;
        const query = back.url.searchParams;
        if (query.get("state") !== expectedState) {
          return yield* new SignInError({ reason: "state-mismatch" });
        }
        // RFC 9207: a return that names an issuer must name this one.
        if (query.has("iss") && query.get("iss") !== issuer) {
          return yield* new SignInError({ reason: "invalid-callback" });
        }
        if (query.has("error")) return yield* new SignInError({ reason: "denied" });
        const code = query.get("code");
        if (code === null || code === "") {
          return yield* new SignInError({ reason: "invalid-callback" });
        }

        const { tokens, refreshToken, name, subject } = yield* exchange(
          found,
          code,
          redirectUri,
          verifier,
          nonce,
        );
        // The sign-in's own access token is not kept: each call asks for a token of its scope.
        const verifiedSubject = exactSubject(subject);
        const signedIn: Session = {
          refreshToken: Redacted.make(refreshToken),
          scope: tokens.scope ?? ["openid", ...requestedScopes].join(" "),
          sessionId: randomToken(),
          ...(verifiedSubject === undefined ? {} : { subject: verifiedSubject }),
          verified: verifiedSubject !== undefined,
          ...(name === undefined || name.trim() === "" ? {} : { name: name.trim() }),
        };
        // A sign-out since the start wins, whenever it came.
        yield* files.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (generation !== started) return yield* new SignInError({ reason: "cancelled" });
              const next: Session = (yield* noteAccount(verifiedSubject))
                ? { ...signedIn, otherAccount: true }
                : signedIn;
              session = Option.some(next);
              yield* saveSession(next);
              unrevokedAtSignOut = Option.none();
              unrevokedEarlier = false;
              yield* SubscriptionRef.set(chatAccountRef, chatAccountSnapshotOf(session));
              yield* SubscriptionRef.set(state, "signedIn");
            }),
          ),
        );
        yield* back.respond("signed-in");
        yield* Effect.logInfo("auth: signed in");
      }, Effect.scoped);

      // The time limit holds for the whole sign-in, from discovery through the code's exchange,
      // and a sign-out ends it at once; either way its loopback address closes.
      const signIn = Effect.fn("AuthClient.signIn")(
        function* (elsewhere: boolean) {
          const started = generation;
          const cancelled = yield* Deferred.make<void>();
          cancelSignIn = Option.some(cancelled);
          yield* attempt(started, elsewhere).pipe(
            Effect.timeoutOrElse({
              duration: signInTimeout,
              orElse: () => Effect.fail(new SignInError({ reason: "timed-out" })),
            }),
            Effect.raceFirst(
              Deferred.await(cancelled).pipe(
                Effect.andThen(Effect.fail(new SignInError({ reason: "cancelled" }))),
              ),
            ),
          );
        },
        Effect.ensuring(
          Effect.sync(() => {
            cancelSignIn = Option.none();
            awaitingElsewhere = Option.none();
          }),
        ),
      );

      // Lazurio Auth detaches the app's client from the person's session (RFC 7009, 200). Another
      // refusal stays one; a missing answer, 429 or 5xx is tried again (revokeLeftOver).
      const revokeOne = Effect.fn("AuthClient.revokeOne")(
        function* (token: string) {
          const found = yield* discover();
          if (found.revocation === undefined) return "no revocation endpoint";
          const response = yield* send(
            HttpClientRequest.post(found.revocation).pipe(
              HttpClientRequest.bodyUrlParams({
                token,
                token_type_hint: "refresh_token",
                client_id: CLIENT_ID,
              }),
            ),
          );
          return response.status === 200 ? "revoked" : `status ${response.status}`;
        },
        Effect.timeoutOption(revocationWithin),
        Effect.map(Option.getOrElse(() => "no answer")),
        Effect.orElseSucceed(() => "unreachable"),
      );
      const tryAgain = (outcome: string) =>
        outcome === "no answer" ||
        outcome === "unreachable" ||
        outcome === "status 429" ||
        outcome.startsWith("status 5");
      // Sends every token left, each within its limit; the answered ones leave the list.
      const revokeNow = Effect.fn("AuthClient.revokeNow")(function* () {
        const outcomes = yield* Effect.forEach(
          unrevoked,
          (token) => revokeOne(token).pipe(Effect.map((outcome) => [token, outcome] as const)),
          { concurrency: "unbounded" },
        );
        const answered = new Set(
          outcomes.filter(([, outcome]) => !tryAgain(outcome)).map(([token]) => token),
        );
        if (answered.size > 0) {
          yield* files.withPermits(1)(
            Effect.gen(function* () {
              unrevoked = unrevoked.filter((token) => !answered.has(token));
              yield* saveRevocations();
              const pending = Option.getOrUndefined(unrevokedAtSignOut);
              if (
                pending !== undefined &&
                outcomes.some(([token, outcome]) => token === pending && outcome === "revoked")
              ) {
                unrevokedAtSignOut = Option.none();
                if (localProblem === undefined) yield* markUnrevoked(false);
              }
            }),
          );
        }
        return new Map(outcomes);
      }, revoking.withPermits(1));

      const marked = yield* fileSystem.exists(unrevokedMarkPath).pipe(Effect.option);
      unrevokedEarlier = !Option.contains(marked, false) || options.unrevokedOnRestart === true;
      if (unrevokedEarlier) localProblem = Option.contains(marked, true) ? "blocked" : "unsaved";
      // One sign-in at a time, here or elsewhere.
      const oneSignIn = (elsewhere: boolean) =>
        Effect.suspend(() => {
          if (signingIn) return Effect.fail(new SignInError({ reason: "in-progress" }));
          signingIn = true;
          return signIn(elsewhere).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                signingIn = false;
              }),
            ),
          );
        });

      const opened = revocationsReadable ? yield* openSession : Option.none<Session>();
      if (Option.isSome(opened)) {
        session = opened;
        yield* SubscriptionRef.set(chatAccountRef, chatAccountSnapshotOf(session));
        yield* SubscriptionRef.set(state, "signedIn");
      }

      const handOverWith = Effect.fn("AuthClient.handOverWith")(function* (
        origin: string,
        token: Redacted.Redacted<string>,
      ) {
        const response = yield* send(
          HttpClientRequest.post(`${issuer}/lazurio-agent-entry/device-hand-over`).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.bodyJsonUnsafe({ origin }),
          ),
        ).pipe(Effect.mapError(() => new AuthUnreachableError({ operation: "hand-over" })));
        return response;
      });

      return AuthClient.of({
        state: SubscriptionRef.get(state),
        sessionId: Effect.sync(() => Option.map(session, (current) => current.sessionId)),
        account: Effect.map(SubscriptionRef.get(chatAccountRef), (snapshot) => snapshot.account),
        chatAccount: SubscriptionRef.get(chatAccountRef),
        chatAccountChanges: SubscriptionRef.changes(chatAccountRef),
        verifyAccount: lock
          .withPermits(1)(
            Effect.gen(function* () {
              const startedGeneration = generation;
              const current = session;
              if (Option.isNone(current)) return yield* new SignedOutError();
              const expectedSubject = current.value.subject;
              if (expectedSubject === undefined) return Option.none<VerifiedAccount>();
              if (current.value.verified) {
                return Option.some<VerifiedAccount>({ issuer, subject: expectedSubject });
              }
              const refreshed = yield* refresh(current.value, "openid");
              if (Option.isNone(refreshed)) {
                return yield* new AuthUnreachableError({ operation: "refresh", status: 400 });
              }
              const returned = refreshed.value;
              let claimCheck: "match" | "mismatch" | "missing" = "missing";
              if (returned.idToken !== undefined) {
                const claims = idTokenClaims(returned.idToken);
                if (Option.isSome(claims)) {
                  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
                  const audiences =
                    typeof claims.value.aud === "string" ? [claims.value.aud] : claims.value.aud;
                  const validId =
                    claims.value.iss === issuer &&
                    audiences.includes(CLIENT_ID) &&
                    (audiences.length > 1 || claims.value.azp !== undefined
                      ? claims.value.azp === CLIENT_ID
                      : true) &&
                    claims.value.exp + CLOCK_SKEW_SECONDS > now &&
                    claims.value.iat - CLOCK_SKEW_SECONDS <= now;
                  claimCheck =
                    validId && exactSubject(claims.value.sub) === expectedSubject
                      ? "match"
                      : "mismatch";
                } else {
                  claimCheck = "mismatch";
                }
              } else if (
                returned.accessTokenIss !== undefined ||
                returned.accessTokenSub !== undefined
              ) {
                claimCheck =
                  returned.accessTokenIss === issuer &&
                  exactSubject(returned.accessTokenSub) === expectedSubject
                    ? "match"
                    : "mismatch";
              }
              if (claimCheck === "missing") {
                return yield* new AuthUnreachableError({ operation: "refresh", status: 200 });
              }
              if (claimCheck === "mismatch") {
                yield* files.withPermits(1)(
                  Effect.gen(function* () {
                    if (
                      generation === startedGeneration &&
                      Option.isSome(session) &&
                      session.value.sessionId === current.value.sessionId
                    ) {
                      yield* Effect.logWarning(
                        "auth: refreshed account claims did not match sealed session, so signed out",
                      );
                      yield* endSession;
                    }
                  }),
                );
                return yield* new SignedOutError();
              }
              return yield* files.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    generation !== startedGeneration ||
                    Option.isNone(session) ||
                    session.value.sessionId !== current.value.sessionId ||
                    session.value.subject !== expectedSubject
                  ) {
                    return Option.none<VerifiedAccount>();
                  }
                  const verifiedSession: Session = { ...session.value, verified: true };
                  session = Option.some(verifiedSession);
                  yield* SubscriptionRef.set(chatAccountRef, chatAccountSnapshotOf(session));
                  return Option.some<VerifiedAccount>({ issuer, subject: expectedSubject });
                }),
              );
            }),
          )
          .pipe(Effect.withSpan("AuthClient.verifyAccount")),
        dismissOtherAccount: files.withPermits(1)(
          Effect.suspend(() => {
            if (Option.isNone(session) || session.value.otherAccount !== true) return Effect.void;
            const { refreshToken, scope, sessionId, subject, verified, name } = session.value;
            const closed: Session = {
              refreshToken,
              scope,
              sessionId,
              ...(subject === undefined ? {} : { subject }),
              verified,
              ...(name === undefined ? {} : { name }),
            };
            session = Option.some(closed);
            return saveSession(closed);
          }),
        ),
        otherAccount: Effect.sync(() =>
          Option.flatMap(session, (current) =>
            current.otherAccount === true ? Option.some(current.name ?? "") : Option.none(),
          ),
        ),
        accountName: Effect.sync(() =>
          Option.flatMap(session, (current) => Option.fromNullishOr(current.name)),
        ),
        changes: SubscriptionRef.changes(state),
        signIn: oneSignIn(false),
        signInElsewhere: oneSignIn(true),
        finishElsewhere: Effect.fn("AuthClient.finishElsewhere")(function* (address: string) {
          const url = URL.parse(address.trim());
          const waiting = Option.getOrUndefined(awaitingElsewhere);
          if (waiting === undefined) return yield* new SignInError({ reason: "cancelled" });
          const expected = new URL(waiting.redirectUri);
          // An address of another sign-in is refused before it is taken, so this one still waits;
          // the return's own checks (state, iss, PKCE) follow once it is.
          if (
            url === null ||
            url.origin !== expected.origin ||
            url.searchParams.get("state") !== waiting.state ||
            !waiting.take(url)
          ) {
            return yield* new SignInError({ reason: "invalid-callback" });
          }
        }),
        signOut: Effect.gen(function* () {
          const ending = yield* files.withPermits(1)(
            Effect.gen(function* () {
              generation += 1;
              if (Option.isSome(cancelSignIn))
                yield* Deferred.succeed(cancelSignIn.value, undefined);
              // The token waits for its revocation sealed, so a quit now still revokes it later.
              // The sign-out holds even when that cannot be saved: the revocation below is then
              // its only chance, and a failed one is said, not hidden.
              let kept = true;
              if (Option.isSome(session)) {
                const token = Redacted.value(session.value.refreshToken);
                if (savedSession?.sessionId === session.value.sessionId) {
                  // If a rotation failed to persist, the previous token is still restorable.
                  const saved = Redacted.value(savedSession.refreshToken);
                  retained = [saved];
                  if (saved !== token) unrevoked = [...unrevoked, saved];
                }
                kept = yield* leaveToRevoke(token);
              }
              // Record uncertainty before contacting Auth. A remote answer cannot
              // establish that the local file was removed.
              const markedHere = !kept && (yield* markUnrevoked(true));
              const result = yield* endSession;
              if (!kept && Option.isSome(result.ended)) {
                unrevokedAtSignOut = Option.some(Redacted.value(result.ended.value.refreshToken));
                if (!result.removed) localProblem = markedHere ? "blocked" : "unsaved";
              }
              return { ...result, kept };
            }),
          );
          const { ended, removed, kept } = ending;
          let revoked = true;
          if (Option.isSome(ended)) {
            yield* Effect.logInfo("auth: signed out");
            const outcome =
              (yield* revokeNow()).get(Redacted.value(ended.value.refreshToken)) ?? "unreachable";
            if (outcome === "revoked") {
              yield* Effect.logInfo("auth: the sign-out revoked at Lazurio Auth");
            } else {
              yield* Effect.logError("auth: the sign-out was not revoked at Lazurio Auth", {
                outcome,
                ...(tryAgain(outcome) ? { tried: "again later" } : {}),
              });
            }
            revoked = outcome === "revoked";
          }
          if (!removed && Option.isSome(ended))
            return yield* new SignOutError({ reason: "session-not-removed" });
          if (!kept && !revoked) return yield* new SignOutError({ reason: "revocation-not-saved" });
        }).pipe(Effect.withSpan("AuthClient.signOut")),
        signOutUnrevoked: Effect.sync(() => Option.isSome(unrevokedAtSignOut) || unrevokedEarlier),
        signOutLocalProblem: Effect.sync(() =>
          Option.isNone(session) ? Option.fromNullishOr(localProblem) : Option.none(),
        ),
        signOutRetries: Effect.sync(() =>
          Option.match(unrevokedAtSignOut, {
            onNone: () => false,
            onSome: (token) => unrevoked.includes(token),
          }),
        ),
        revokeLeftOver: Effect.gen(function* () {
          if (unrevoked.length === 0) return;
          for (const outcome of (yield* revokeNow()).values()) {
            if (outcome === "revoked") {
              yield* Effect.logInfo("auth: an earlier sign-out revoked at Lazurio Auth");
            } else if (!tryAgain(outcome)) {
              yield* Effect.logError("auth: an earlier sign-out was not revoked", { outcome });
            }
          }
        }).pipe(Effect.withSpan("AuthClient.revokeLeftOver")),
        handOver: Effect.fn("AuthClient.handOver")(function* (origin: string) {
          if (!isEnvironmentOrigin(origin)) {
            return yield* new HandOverError({ reason: "invalid-origin" });
          }
          if (Option.isNone(session)) return yield* new SignedOutError();
          if (!scopesOf(session.value.scope).has(DEVICE_ENTRY_SCOPE)) {
            return yield* new HandOverError({ reason: "scope-not-granted" });
          }
          // A fresh token right before each call, and once more after a 401.
          const ask = deviceEntryToken.pipe(Effect.flatMap((token) => handOverWith(origin, token)));
          let response = yield* ask;
          if (response.status === 401) response = yield* ask;
          const code =
            response.status === 200
              ? undefined
              : Option.getOrUndefined(
                  Option.map(decodeHandOverRefusal(yield* jsonOf(response)), ({ error }) => error),
                );
          const refused = (reason: HandOverError["reason"]) =>
            new HandOverError({ reason, status: response.status, code });
          switch (response.status) {
            case 200:
              break;
            case 401:
              return yield* refused("unauthorized");
            // Auth names a holder who is no active member of the Organization; every other 403
            // is the same `forbidden` on purpose, so the app cannot tell why.
            case 403:
              return yield* refused(
                code === "agent_entry_not_member" ? "not-member" : "not-permitted",
              );
            case 404:
              return yield* refused("unknown-environment");
            case 409:
              return yield* refused("environment-state-conflict");
            case 503:
              return yield* refused("unavailable");
            default:
              return yield* refused("unexpected");
          }
          const answer = decodeHandOverResponse(yield* jsonOf(response));
          if (
            Option.isNone(answer) ||
            !HAND_OVER_PATTERN.test(answer.value.handOver) ||
            !(answer.value.expiresIn > 0)
          ) {
            return yield* refused("unexpected");
          }
          yield* Effect.logInfo("auth: device hand-over issued");
          return {
            handOver: Redacted.make(answer.value.handOver, { label: "handOver" }),
            expiresIn: Duration.seconds(answer.value.expiresIn),
          } satisfies HandOver;
        }),
        // Only a diagnostic for the caller's verified sign-in. A queued read must never
        // adopt a replacement session, even when the new subject is identical.
        environmentDirectory: Effect.fn("AuthClient.environmentDirectory")(function* (
          sessionId: string,
        ) {
          const started = generation;
          const active = () =>
            generation === started &&
            !signingIn &&
            Option.isSome(session) &&
            session.value.sessionId === sessionId &&
            session.value.verified &&
            session.value.subject !== undefined;
          const unauthorized = classifyDirectory(401, null);
          const denied = classifyDirectory(403, null);
          const unavailable = classifyDirectory(503, null);
          if (!active()) return unauthorized;
          if (!requestedScopes.includes(ENVIRONMENT_DIRECTORY_SCOPE)) return denied;

          // Check again at the actual fetch boundary, including after discovery.
          const fetch = yield* FetchHttpClient.Fetch;
          const guardedFetch: typeof globalThis.fetch = (input, init) =>
            active() ? fetch(input, init) : Promise.reject(new Error("session changed"));
          const read = Effect.gen(function* () {
            const refreshed = yield* lock.withPermits(1)(
              Effect.gen(function* () {
                // A sign-out can already be sealing the revocation while its session is
                // still in memory. Sample the latest rotation after that write, never
                // holding the file lock over HTTP.
                const current = yield* files.withPermits(1)(Effect.sync(() => session));
                if (!active() || Option.isNone(current)) return yield* new SignedOutError();
                if (!scopesOf(current.value.scope).has(ENVIRONMENT_DIRECTORY_SCOPE))
                  return Option.none();
                return yield* refresh(current.value, ENVIRONMENT_DIRECTORY_SCOPE);
              }),
            );
            if (!active()) return unauthorized;
            if (Option.isNone(refreshed)) return denied;
            const grant = refreshed.value;
            if (
              grant.scope !== ENVIRONMENT_DIRECTORY_SCOPE ||
              Option.getOrUndefined(grant.jwtScope) !== ENVIRONMENT_DIRECTORY_SCOPE ||
              grant.audiences.length !== 1 ||
              grant.audiences[0] !== ENVIRONMENT_DIRECTORY_SCOPE
            )
              return denied;
            const response = yield* send(
              HttpClientRequest.get(`${issuer}/lazurio-environment-directory/environments`).pipe(
                HttpClientRequest.bearerToken(grant.token),
              ),
            );
            if (!active()) return unauthorized;
            return classifyDirectory(response.status, yield* jsonOf(response));
          });
          const result = yield* read.pipe(
            Effect.provideService(FetchHttpClient.RequestInit, {
              redirect: "error",
              credentials: "omit",
              cache: "no-store",
            }),
            Effect.provideService(FetchHttpClient.Fetch, guardedFetch),
            Effect.orElseSucceed(() => unavailable),
          );
          return active() ? result : unauthorized;
        }),
        networks: Effect.gen(function* () {
          if (Option.isNone(session)) return yield* new SignedOutError();
          if (!scopesOf(session.value.scope).has(NETWORK_DIRECTORY_SCOPE)) {
            return yield* new NetworkDirectoryError({ reason: "scope-not-granted" });
          }
          // One GET with the bearer only: no cookie, no origin and no query (the read's check 1).
          const token = yield* networkDirectoryToken;
          const response = yield* send(
            HttpClientRequest.get(`${issuer}/lazurio-network-directory/networks`).pipe(
              HttpClientRequest.bearerToken(token),
            ),
          ).pipe(Effect.mapError(() => new AuthUnreachableError({ operation: "networks" })));
          const refused = (reason: NetworkDirectoryError["reason"]) =>
            new NetworkDirectoryError({ reason, status: response.status });
          if (response.status === 401) return yield* refused("unauthorized");
          if (response.status === 503) {
            const code = Option.map(
              decodeNetworkDirectoryRefusal(yield* jsonOf(response)),
              ({ error }) => error,
            );
            return yield* refused(
              Option.getOrUndefined(code) === "network_directory_inconsistent"
                ? "inconsistent"
                : "unavailable",
            );
          }
          if (response.status !== 200) return yield* refused("unexpected");
          const answer = decodeNetworkDirectoryResponse(yield* jsonOf(response));
          if (Option.isNone(answer)) return yield* refused("unexpected");
          const personal = answer.value.personalNetworks ?? [];
          yield* Effect.logInfo("auth: network directory read", {
            networks: answer.value.networks.length,
            personalNetworks: personal.length,
          });
          // Organizations' networks and personal ones make one list (NetworkDirectory.follow): a
          // network without zones is routed by its control server's suffix or left out, a name
          // twice or an address outside Lazurio's domains keeps the last complete list.
          return [
            ...answer.value.networks.map(({ tailnet, controlUrl, domains }) =>
              domains === undefined ? { tailnet, controlUrl } : { tailnet, controlUrl, domains },
            ),
            ...personal.map(({ tailnet, controlUrl, domains }) =>
              domains === undefined
                ? { tailnet, controlUrl, personal: true as const }
                : { tailnet, controlUrl, domains, personal: true as const },
            ),
          ];
        }).pipe(Effect.withSpan("AuthClient.networks")),
        nativeChatPairingToken: Effect.gen(function* () {
          if (Option.isNone(session)) return yield* new SignedOutError();
          if (!nativeChatEnabled || !scopesOf(session.value.scope).has(NATIVE_CHAT_PAIRING_SCOPE)) {
            return yield* new NativeChatPairingAuthError({ reason: "scope-not-granted" });
          }
          const token = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (Option.isNone(session)) return yield* new SignedOutError();
              if (!scopesOf(session.value.scope).has(NATIVE_CHAT_PAIRING_SCOPE)) {
                return Option.none<Redacted.Redacted<string>>();
              }
              const refreshed = yield* refresh(session.value, NATIVE_CHAT_PAIRING_SCOPE);
              if (Option.isNone(refreshed)) return Option.none<Redacted.Redacted<string>>();
              const scoped = refreshed.value;
              const grantedScopes = scopesOf(scoped.scope ?? "");
              const jwtScopesOk = Option.match(scoped.jwtScope, {
                onNone: () => true,
                onSome: (claimScope) => {
                  const parsed = scopesOf(claimScope);
                  return parsed.size === 1 && parsed.has(NATIVE_CHAT_PAIRING_SCOPE);
                },
              });
              return grantedScopes.size === 1 &&
                grantedScopes.has(NATIVE_CHAT_PAIRING_SCOPE) &&
                jwtScopesOk &&
                scoped.audiences.length === 1 &&
                scoped.audiences[0] === NATIVE_CHAT_PAIRING_SCOPE
                ? Option.some(
                    Redacted.make(Redacted.value(scoped.token), {
                      label: "nativeChatPairingToken",
                    }),
                  )
                : Option.none<Redacted.Redacted<string>>();
            }),
          );
          if (Option.isNone(token)) {
            return yield* new NativeChatPairingAuthError({ reason: "scope-not-granted" });
          }
          return token.value;
        }).pipe(Effect.withSpan("AuthClient.nativeChatPairingToken")),
      });
    }),
  );
