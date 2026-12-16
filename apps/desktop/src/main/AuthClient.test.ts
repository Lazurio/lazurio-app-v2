// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  AuthClient,
  AuthUnreachableError,
  CLIENT_ID,
  DEVICE_ENTRY_SCOPE,
  HandOverError,
  layer,
  NATIVE_CHAT_PAIRING_SCOPE,
  NativeChatPairingAuthError,
  NETWORK_DIRECTORY_SCOPE,
  NetworkDirectoryError,
  type InvalidIssuerError,
  SignedOutError,
  SignInError,
  SignOutError,
  type AuthClientOptions,
  type AuthClientShape,
  type HandOver,
} from "./AuthClient.ts";
import { openOrOffer } from "./BrowserOpen.ts";
import * as ChatAccountLifecycle from "./ChatAccountLifecycle.ts";
import { chatPartitionFor } from "./NativeChatView.ts";
import * as ChatCatalogSession from "./ChatCatalogSession.ts";
import type { NativeChatPairingAuth } from "./NativeChatSession.ts";
import { routed, textOf, unroutable } from "./NetworkDirectory.ts";
import type { Keystore } from "./NodeKeys.ts";
import * as TailnetDirectory from "./TailnetDirectory.ts";

const isSignInError = Schema.is(SignInError);
const isSignedOut = Schema.is(SignedOutError);
const isUnreachable = Schema.is(AuthUnreachableError);
const isSignOutError = Schema.is(SignOutError);
const isHandOverError = Schema.is(HandOverError);
const isNetworkDirectoryError = Schema.is(NetworkDirectoryError);
const isNativeChatPairingAuthError = Schema.is(NativeChatPairingAuthError);
// A sign-in's failure as its reason, or the tag of another error.
const signInReason = (error: { readonly _tag: string }): string =>
  isSignInError(error) ? error.reason : error._tag;

// The app's sign-in with Lazurio Auth against a fake Auth on the loopback that follows the
// contract of `lazurio-app` (Authorization Code with PKCE S256, refresh, device-hand-over). The
// system's browser is an HTTP client that follows the redirects a person's browser would.

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

const sha256 = async (text: string): Promise<string> =>
  base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

const unsignedJwt = (claims: Record<string, unknown>): string =>
  [{ alg: "none", typ: "JWT" }, claims]
    .map((part) => base64url(new TextEncoder().encode(JSON.stringify(part))))
    .concat("signature")
    .join(".");

// A token's random part, unique across the tests' runs.
const randomPart = (): string => base64url(crypto.getRandomValues(new Uint8Array(12)));

const HAND_OVER = "h".repeat(21) + "AND-over_" + "x".repeat(13);
const ENVIRONMENT_ORIGIN = "https://launchpad.alice.example-org.lazurio.io";

interface Authorization {
  readonly challenge: string;
  readonly method: string;
  readonly redirectUri: string;
  readonly nonce: string;
  readonly scope: string;
  readonly state: string;
}

interface HandOverRequest {
  readonly method: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: string;
}

interface NetworksRequest {
  readonly method: string;
  readonly authorization: string | undefined;
  readonly cookie: string | undefined;
  readonly origin: string | undefined;
  readonly search: string;
}

interface IssuedToken {
  readonly scope: string;
  readonly audiences: ReadonlyArray<string>;
}

// Codes of the route's refusals, by status, as the contract's table gives them.
const REFUSAL_CODES: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "environment_state_conflict",
  503: "application_record_inconsistent",
};

const directoryScope = "lazurio-environment-directory";

interface FakeAuth {
  readonly directoryRequests: Array<boolean>;
  readonly issuer: string;
  readonly authorizations: Array<Authorization>;
  readonly verifiers: Array<string>;
  readonly grants: Array<string>;
  readonly handOvers: Array<HandOverRequest>;
  readonly networksRequests: Array<NetworksRequest>;
  readonly revoked: Array<string>;
  // Every token, code and verifier the fake gave out or received, for the logs' check.
  readonly secrets: Array<string>;
  // Every access token the fake issued, with what it was issued for.
  readonly accessTokens: Map<string, IssuedToken>;
  // The `scope` of each refresh, or null for a refresh without one.
  readonly refreshScopes: Array<string | null>;
  // Each request's Authorization header and body, wherever it went.
  readonly received: Array<string>;
  settings: {
    directory: (response: NodeHttp.ServerResponse) => void | Promise<void>;
    directoryClaims?: Record<string, unknown>;
    directoryGrant?: Record<string, unknown>;
    refuseAfterGate?: boolean;
    accessTokenSeconds: number;
    // How a refresh treats its `scope`: narrowing to it, as the contract says; keeping openid
    // beside it, as Keycloak 26.6.2 did; adding another audience; or dropping it.
    scopedRefresh: "exact" | "keeps-openid" | "adds-openid" | "two-audiences" | "drops-scope";
    // Refuses this many hand-overs with 401 although their token is right.
    rejectHandOvers: number;
    // The code of a refused hand-over, instead of the table's.
    handOverCode: string | undefined;
    refresh: "ok" | "reject" | "unavailable" | "invalid-scope";
    // The revocation endpoint's status: 200, or another, as when the issuer's edge does not route it.
    revokeStatus: number;
    handOverStatus: number;
    // The network directory's status and body.
    networksStatus: number;
    networksBody: unknown;
    // The state the redirect carries back, when it should differ from the request's.
    returnState: string | undefined;
    idTokenNonce: string | undefined;
    // The person's names the ID token carries, if any.
    idTokenNames: {
      readonly name?: string;
      readonly preferred_username?: string;
      readonly sub?: string;
    };
    // Optional subject override returned on refresh access tokens (for claim-mismatch tests).
    refreshSub: string | undefined;
    // The ID token of a sign-in: a valid one, none, an expired one, one issued later than now,
    // or one whose authorized party is another client.
    idToken: "valid" | "missing" | "expired" | "issued-later" | "other-party";
    denyAuthorization: boolean;
    // The fake's clock in milliseconds, the test's own clock.
    now: () => number;
    // Called when a code reaches the token endpoint; the answer waits for the gate.
    onExchange: () => void;
    exchangeGate: Promise<void> | undefined;
    // Called when a refresh has used its token; its answer waits for the gate.
    onRefresh: () => void;
    refreshGate: Promise<void> | undefined;
    // Called when a revocation arrives; its answer waits for the gate.
    onRevoke: () => void;
    revokeGate: Promise<void> | undefined;
  };
}

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const fakeAuth = Effect.acquireRelease(
  Effect.callback<{ readonly server: NodeHttp.Server; readonly fake: FakeAuth }>((resume) => {
    let counter = 0;
    const next = (kind: string) => `${kind}-SECRET-${++counter}-${randomPart()}`;
    const codes = new Map<string, Authorization>();
    // Each live refresh token with the scope its sign-in granted.
    const refreshTokens = new Map<string, string>();
    // Each refresh token's sign-in, which its rotations keep. As Keycloak 26.7.3 does
    // (TokenRevocationEndpoint.revokeClientSession), revoking one detaches the app's client
    // session, so every token of that sign-in stops working, a rotated one included.
    const signIns = new Map<string, number>();
    const subjects = new Map<string, string>();
    let signInsSoFar = 0;
    const fake: FakeAuth = {
      issuer: "",
      authorizations: [],
      verifiers: [],
      grants: [],
      handOvers: [],
      networksRequests: [],
      directoryRequests: [],
      revoked: [],
      secrets: [],
      accessTokens: new Map(),
      refreshScopes: [],
      received: [],
      settings: {
        directory: (response) =>
          json(response, 200, { schema: "lazurio.environment-directory.v1", environments: [] }),
        accessTokenSeconds: 300,
        scopedRefresh: "exact",
        rejectHandOvers: 0,
        handOverCode: undefined,
        refresh: "ok",
        revokeStatus: 200,
        handOverStatus: 200,
        networksStatus: 200,
        networksBody: { schema: "lazurio.network-directory.v1", networks: [] },
        returnState: undefined,
        idTokenNonce: undefined,
        idTokenNames: {},
        refreshSub: undefined,
        idToken: "valid",
        denyAuthorization: false,
        now: () => 0,
        onExchange: () => {},
        exchangeGate: undefined,
        onRefresh: () => {},
        refreshGate: undefined,
        onRevoke: () => {},
        revokeGate: undefined,
      },
    };
    const idToken = (nonce: string) => {
      const now = Math.floor(fake.settings.now() / 1000);
      const kind = fake.settings.idToken;
      const issuedAt = kind === "expired" ? now - 600 : kind === "issued-later" ? now + 600 : now;
      return unsignedJwt({
        iss: fake.issuer,
        aud: kind === "other-party" ? [CLIENT_ID, "another-client"] : CLIENT_ID,
        ...(kind === "other-party" ? { azp: "another-client" } : {}),
        sub: "person-1",
        nonce: fake.settings.idTokenNonce ?? nonce,
        ...fake.settings.idTokenNames,
        iat: issuedAt,
        exp: issuedAt + 300,
      });
    };
    // `granted` stays with the refresh token; `scope` is this access token's.
    const tokens = (
      granted: string,
      scope: string,
      nonce: string | undefined,
      extraAudience = false,
      signIn = ++signInsSoFar,
      subjectOverride?: string,
    ) => {
      // Each read's scope brings its own audience; the extra one is the other read's.
      const parts = scope.split(" ");
      const extra = parts.includes(NETWORK_DIRECTORY_SCOPE)
        ? DEVICE_ENTRY_SCOPE
        : NETWORK_DIRECTORY_SCOPE;
      const audiences = [
        DEVICE_ENTRY_SCOPE,
        NETWORK_DIRECTORY_SCOPE,
        NATIVE_CHAT_PAIRING_SCOPE,
        directoryScope,
      ].filter((audience) => parts.includes(audience) || (extraAudience && audience === extra));
      const tokenSubject =
        subjectOverride ??
        (nonce === undefined
          ? (fake.settings.refreshSub ?? fake.settings.idTokenNames.sub ?? "person-1")
          : (fake.settings.idTokenNames.sub ?? "person-1"));
      const accessToken = unsignedJwt({
        jti: next("access"),
        iss: fake.issuer,
        azp: CLIENT_ID,
        sub: tokenSubject,
        scope,
        ...(audiences.length === 0
          ? {}
          : { aud: audiences.length === 1 ? audiences[0] : audiences }),
        ...(scope === directoryScope
          ? {
              iat: Math.floor(fake.settings.now() / 1000),
              exp: Math.floor(fake.settings.now() / 1000) + 300,
              ...fake.settings.directoryClaims,
            }
          : {}),
      });
      const refreshToken = next("refresh");
      fake.secrets.push(accessToken, refreshToken);
      fake.accessTokens.set(accessToken, { scope, audiences });
      refreshTokens.set(refreshToken, granted);
      signIns.set(refreshToken, signIn);
      subjects.set(refreshToken, fake.settings.idTokenNames.sub ?? tokenSubject);
      return {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: fake.settings.accessTokenSeconds,
        refresh_token: refreshToken,
        refresh_expires_in: 1800,
        scope,
        ...(nonce === undefined || fake.settings.idToken === "missing"
          ? {}
          : { id_token: idToken(nonce) }),
      };
    };
    const handle = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
      const url = new URL(request.url ?? "/", fake.issuer);
      const path = url.pathname.slice(new URL(fake.issuer).pathname.length);
      const body = request.method === "POST" ? await readBody(request) : "";
      fake.received.push(`${request.headers.authorization ?? ""}\n${url.search}\n${body}`);
      if (request.method === "GET" && path === "/.well-known/openid-configuration") {
        return json(response, 200, {
          issuer: fake.issuer,
          authorization_endpoint: `${fake.issuer}/protocol/auth`,
          token_endpoint: `${fake.issuer}/protocol/token`,
          revocation_endpoint: `${fake.issuer}/protocol/revoke`,
        });
      }
      if (request.method === "GET" && path === "/protocol/auth") {
        const query = url.searchParams;
        const redirectUri = query.get("redirect_uri") ?? "";
        const state = query.get("state") ?? "";
        const authorization: Authorization = {
          challenge: query.get("code_challenge") ?? "",
          method: query.get("code_challenge_method") ?? "",
          redirectUri,
          nonce: query.get("nonce") ?? "",
          scope: query.get("scope") ?? "",
          state,
        };
        fake.authorizations.push(authorization);
        const back = new URL(redirectUri);
        if (fake.settings.denyAuthorization) {
          back.searchParams.set("error", "access_denied");
        } else {
          const code = next("code");
          fake.secrets.push(code);
          codes.set(code, authorization);
          back.searchParams.set("code", code);
        }
        back.searchParams.set("state", fake.settings.returnState ?? state);
        back.searchParams.set("iss", fake.issuer);
        response.writeHead(302, { location: back.toString() });
        return response.end();
      }
      if (request.method === "POST" && path === "/protocol/token") {
        const form = new URLSearchParams(body);
        const grant = form.get("grant_type") ?? "";
        fake.grants.push(grant);
        if (form.get("client_id") !== CLIENT_ID || form.has("client_secret")) {
          return json(response, 401, { error: "invalid_client" });
        }
        if (grant === "authorization_code") {
          fake.settings.onExchange();
          if (fake.settings.exchangeGate !== undefined) await fake.settings.exchangeGate;
          const code = form.get("code") ?? "";
          const verifier = form.get("code_verifier") ?? "";
          fake.verifiers.push(verifier);
          fake.secrets.push(verifier);
          const authorization = codes.get(code);
          codes.delete(code);
          if (
            authorization === undefined ||
            authorization.redirectUri !== form.get("redirect_uri") ||
            authorization.challenge !== (await sha256(verifier))
          ) {
            return json(response, 400, { error: "invalid_grant" });
          }
          return json(
            response,
            200,
            tokens(authorization.scope, authorization.scope, authorization.nonce),
          );
        }
        if (grant === "refresh_token") {
          const presented = form.get("refresh_token") ?? "";
          if (fake.settings.refresh === "unavailable") {
            return json(response, 503, { error: "temporarily_unavailable" });
          }
          const granted = refreshTokens.get(presented);
          if (fake.settings.refresh === "invalid-scope" && granted !== undefined) {
            fake.refreshScopes.push(form.get("scope"));
            return json(response, 400, {
              error: "invalid_scope",
              error_description: "Invalid scopes: lazurio-native-chat-pairing",
            });
          }
          refreshTokens.delete(presented);
          if (fake.settings.refresh === "reject" || granted === undefined) {
            return json(response, 400, {
              error: "invalid_grant",
              error_description: "Session not active",
            });
          }
          const requested = form.get("scope");
          fake.refreshScopes.push(requested);
          // RFC 6749 §6: a refresh only narrows what the sign-in granted.
          const mode = fake.settings.scopedRefresh;
          const narrowed =
            requested === null || mode === "keeps-openid"
              ? granted
              : mode === "adds-openid"
                ? `openid ${requested}`
                : mode === "drops-scope"
                  ? "openid"
                  : requested
                      .split(" ")
                      .filter((part) => granted.split(" ").includes(part))
                      .join(" ");
          // Auth has taken the refresh and rotated its token; only the answer waits for the gate.
          const answer = tokens(
            granted,
            narrowed,
            undefined,
            fake.settings.scopedRefresh === "two-audiences",
            signIns.get(presented),
            fake.settings.refreshSub ?? subjects.get(presented),
          );
          fake.settings.onRefresh();
          if (fake.settings.refreshGate !== undefined) await fake.settings.refreshGate;
          if (fake.settings.refuseAfterGate) return json(response, 401, { error: "invalid_grant" });
          return json(
            response,
            200,
            requested === directoryScope ? { ...answer, ...fake.settings.directoryGrant } : answer,
          );
        }
        return json(response, 400, { error: "unsupported_grant_type" });
      }
      if (request.method === "POST" && path === "/protocol/revoke") {
        fake.settings.onRevoke();
        if (fake.settings.revokeGate !== undefined) await fake.settings.revokeGate;
        if (fake.settings.revokeStatus !== 200) {
          response.writeHead(fake.settings.revokeStatus);
          return response.end();
        }
        const form = new URLSearchParams(body);
        const token = form.get("token") ?? "";
        fake.revoked.push(token);
        const ended = signIns.get(token);
        for (const each of refreshTokens.keys()) {
          if (each === token || (ended !== undefined && signIns.get(each) === ended)) {
            refreshTokens.delete(each);
          }
        }
        response.writeHead(200);
        return response.end();
      }
      if (path === "/lazurio-environment-directory/environments") {
        const issued = fake.accessTokens.get(
          (request.headers.authorization ?? "").replace(/^Bearer /u, ""),
        );
        fake.directoryRequests.push(
          request.method === "GET" &&
            request.headers.authorization?.startsWith("Bearer ") === true &&
            request.headers.cookie === undefined &&
            request.headers.origin === undefined &&
            url.search === "" &&
            request.headers["content-length"] === undefined &&
            request.headers["transfer-encoding"] === undefined &&
            issued?.scope === directoryScope &&
            issued.audiences.length === 1 &&
            issued.audiences[0] === directoryScope,
        );
        return fake.settings.directory(response);
      }
      if (path === "/lazurio-network-directory/networks") {
        const authorization = request.headers.authorization;
        fake.networksRequests.push({
          method: request.method ?? "",
          authorization,
          cookie: request.headers.cookie,
          origin: request.headers.origin,
          search: url.search,
        });
        // Check 2: exactly one audience and exactly the scope lazurio-network-directory.
        const issued = fake.accessTokens.get((authorization ?? "").replace(/^Bearer /u, ""));
        const exact =
          issued !== undefined &&
          issued.scope === NETWORK_DIRECTORY_SCOPE &&
          issued.audiences.length === 1 &&
          issued.audiences[0] === NETWORK_DIRECTORY_SCOPE;
        if (!exact) return json(response, 401, { error: "unauthorized" });
        return json(response, fake.settings.networksStatus, fake.settings.networksBody);
      }
      if (path === "/lazurio-agent-entry/device-hand-over") {
        const authorization = request.headers.authorization;
        fake.handOvers.push({
          method: request.method ?? "",
          authorization,
          contentType: request.headers["content-type"],
          body,
        });
        // Check 2: exactly one audience and exactly the scope lazurio-device-entry.
        const issued = fake.accessTokens.get((authorization ?? "").replace(/^Bearer /u, ""));
        const exact =
          issued !== undefined &&
          issued.scope === DEVICE_ENTRY_SCOPE &&
          issued.audiences.length === 1 &&
          issued.audiences[0] === DEVICE_ENTRY_SCOPE;
        if (!exact || fake.settings.rejectHandOvers > 0) {
          fake.settings.rejectHandOvers = Math.max(0, fake.settings.rejectHandOvers - 1);
          return json(response, 401, { error: "unauthorized" });
        }
        const status = fake.settings.handOverStatus;
        if (status === 200) {
          fake.secrets.push(HAND_OVER);
          return json(response, 200, { handOver: HAND_OVER, expiresIn: 60 });
        }
        const code = fake.settings.handOverCode ?? REFUSAL_CODES[status];
        return json(response, status, code === undefined ? {} : { error: code });
      }
      response.writeHead(404);
      response.end();
    };
    const server = NodeHttp.createServer((request, response) => {
      handle(request, response).catch(() => {
        response.writeHead(500);
        response.end();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      Object.assign(fake, { issuer: `http://127.0.0.1:${port}/auth-test` });
      resume(Effect.succeed({ server, fake }));
    });
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections();
      server.close(() => resume(Effect.void));
    }),
).pipe(Effect.map(({ fake }) => fake));

// A keystore that seals reversibly but not in the clear, so a test sees that the refresh token
// never reaches the disk as it is.
const fakeKeystore = (overrides: Partial<Keystore> = {}): Keystore => ({
  available: () => true,
  backend: () => undefined,
  seal: (text) => new TextEncoder().encode(`sealed:${base64url(new TextEncoder().encode(text))}`),
  open: (sealed) => {
    const text = new TextDecoder().decode(sealed);
    if (!text.startsWith("sealed:")) throw new Error("not sealed here");
    const encoded = text.slice("sealed:".length).replaceAll("-", "+").replaceAll("_", "/");
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  },
  ...overrides,
});

// A person's browser: it follows Lazurio Auth's redirect back to the app's loopback address and
// returns the page shown there.
const browseOutside = async (address: string) => {
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app.
  const authorize = await fetch(address, { redirect: "manual" });
  const callback = authorize.headers.get("location") ?? "";
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app.
  const page = await fetch(callback);
  return { callback, status: page.status, headers: page.headers, text: await page.text() };
};
const browse = (address: string) => Effect.promise(() => browseOutside(address));
// The browser's return once the app may have closed its loopback address.
const browseOrRefused = (address: string) =>
  Effect.promise(() =>
    browseOutside(address).then(
      (page) => page.text,
      () => "refused" as const,
    ),
  );

// Whether anything still listens at the address.
const probe = (address: string): Promise<number | "refused"> =>
  // @effect-diagnostics-next-line globalFetch:off - A probe of the loopback port.
  fetch(address).then(
    (response) => response.status,
    () => "refused" as const,
  );
const answers = (address: string) => Effect.promise(() => probe(address));

interface Harness {
  readonly fake: FakeAuth;
  readonly opened: Queue.Queue<string>;
  readonly sessionPath: string;
  readonly logs: Array<string>;
  readonly client: (
    overrides?: Partial<AuthClientOptions>,
    // The session's file cannot be removed, as on a read-only or failing disk.
    removeFails?: boolean,
    // The list of tokens to revoke cannot be written.
    revocationsWriteFails?: boolean,
  ) => Effect.Effect<AuthClientShape, InvalidIssuerError>;
}

const withHarness = <A, E>(
  test: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fake = yield* fakeAuth;
    const clock = yield* Clock.Clock;
    fake.settings.now = () => clock.currentTimeMillisUnsafe();
    const opened = yield* Queue.unbounded<string>();
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const sessionPath = (yield* Path.Path).join(directory, "auth", "session.sealed");
    const logs: Array<string> = [];
    const capture = Logger.map(Logger.formatJson, (line) => {
      logs.push(line);
    });
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const failingRemove = FileSystem.FileSystem.of({
      ...fileSystem,
      remove: (path, options) =>
        path === sessionPath
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: path,
              }),
            )
          : fileSystem.remove(path, options),
    });
    const failingRevocations = FileSystem.FileSystem.of({
      ...fileSystem,
      writeFile: (path, data, options) =>
        path.includes("revocations.sealed")
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "writeFile",
                pathOrDescriptor: path,
              }),
            )
          : fileSystem.writeFile(path, data, options),
    });
    const client = (
      overrides: Partial<AuthClientOptions> = {},
      removeFails = false,
      revocationsWriteFails = false,
    ) =>
      Effect.service(AuthClient).pipe(
        Effect.provide(
          layer({
            issuer: fake.issuer,
            keystore: fakeKeystore(),
            sessionPath,
            allowWithoutKeystore: false,
            locale: "en",
            openBrowser: (address) => Queue.offer(opened, address).pipe(Effect.asVoid),
            ...overrides,
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fileSystem,
            remove: removeFails ? failingRemove.remove : fileSystem.remove,
            writeFile: revocationsWriteFails ? failingRevocations.writeFile : fileSystem.writeFile,
          }),
        ),
        Effect.provide(context),
        Effect.provide(Logger.layer([capture])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
    return yield* test({ fake, opened, sessionPath, logs, client }).pipe(
      Effect.provide(Logger.layer([capture])),
      Effect.provideService(References.MinimumLogLevel, "All"),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// Signs in as a person would: the app opens the address, the browser follows it back.
const signInThroughBrowser = (client: AuthClientShape, opened: Queue.Queue<string>) =>
  Effect.gen(function* () {
    const signingIn = yield* Effect.forkChild(client.signIn);
    const address = yield* Queue.take(opened);
    const page = yield* browse(address);
    yield* Fiber.join(signingIn);
    return { address, page };
  });

describe("AuthClient.otherAccount", () => {
  it.effect("says once another account than the last one on this computer signed in", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const lastAccount = (yield* Path.Path).join(
          (yield* Path.Path).dirname(sessionPath),
          "last-account",
        );
        const auth = yield* client();
        // The first sign-in on this computer: nothing to compare with.
        fake.settings.idTokenNames = { name: "Bob Novák", sub: "person-1" };
        yield* signInThroughBrowser(auth, opened);
        assert.isTrue(Option.isNone(yield* auth.otherAccount));
        // Only a fingerprint of the account is kept, never its subject.
        const kept = yield* fileSystem.readFileString(lastAccount);
        assert.notInclude(kept, "person-1");
        // The sign-out keeps it; another account's sign-in says so, with its name.
        yield* auth.signOut;
        assert.isTrue(yield* fileSystem.exists(lastAccount));
        fake.settings.idTokenNames = { name: "Alena Dvořáková", sub: "person-2" };
        yield* signInThroughBrowser(auth, opened);
        assert.deepStrictEqual(yield* auth.otherAccount, Option.some("Alena Dvořáková"));
        // A restart keeps saying it, sealed with the session; the next sign-in decides anew.
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedIn");
        assert.deepStrictEqual(yield* later.otherAccount, Option.some("Alena Dvořáková"));
        assert.notInclude(yield* fileSystem.readFileString(sessionPath), "otherAccount");
        // Closed in the bubble, it stays closed after a restart too.
        yield* later.dismissOtherAccount;
        assert.isTrue(Option.isNone(yield* later.otherAccount));
        const closed = yield* client();
        assert.strictEqual(yield* closed.state, "signedIn");
        assert.isTrue(Option.isNone(yield* closed.otherAccount));
        // A sign-out ends it, and the same account again says nothing.
        yield* auth.signOut;
        assert.isTrue(Option.isNone(yield* auth.otherAccount));
        yield* signInThroughBrowser(auth, opened);
        assert.isTrue(Option.isNone(yield* auth.otherAccount));
      }),
    ),
  );
});

describe("AuthClient sign-out while a refresh is answered late", () => {
  it.effect("ends the rotated token too when the app quits before the refresh's answer", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const refreshing = yield* Deferred.make<void>();
        fake.settings.onRefresh = () => Deferred.doneUnsafe(refreshing, Effect.void);
        fake.settings.refreshGate = new Promise<void>(() => {});
        // Auth takes the refresh and rotates the token; its answer never reaches the app.
        yield* Effect.forkChild(Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN)));
        yield* Deferred.await(refreshing);
        const rotated = fake.secrets.filter((secret) => secret.startsWith("refresh-")).at(-1) ?? "";
        yield* auth.signOut;
        assert.lengthOf(fake.revoked, 1);
        assert.notStrictEqual(fake.revoked[0], rotated);
        // The app quits; the next start is signed out and knows nothing of the rotated token.
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.strictEqual(yield* (yield* client()).state, "signedOut");
        // Revoking the old token ended the sign-in at Auth: the rotated one refreshes nothing.
        const status = yield* Effect.promise(() =>
          // @effect-diagnostics-next-line globalFetchInEffect:off - Someone holding the rotated token.
          fetch(`${fake.issuer}/protocol/token`, {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: rotated,
              client_id: CLIENT_ID,
            }),
          }).then((answer) => answer.status),
        );
        assert.strictEqual(status, 400);
      }),
    ),
  );
});

describe("AuthClient sign-out when the token cannot wait for its revocation", () => {
  it.effect(
    "signs out at once, says the token was not revoked, and the next start is signed out",
    () =>
      withHarness(({ fake, opened, sessionPath, logs, client }) =>
        Effect.gen(function* () {
          const auth = yield* client({}, false, true);
          yield* signInThroughBrowser(auth, opened);
          fake.settings.revokeStatus = 503;
          const error = yield* Effect.flip(auth.signOut);
          assert.isTrue(isSignOutError(error));
          assert.strictEqual(isSignOutError(error) ? error.reason : "", "revocation-not-saved");
          assert.notInclude(error.message, "SECRET");
          assert.strictEqual(yield* auth.state, "signedOut");
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
          assert.lengthOf(fake.revoked, 0);
          assert.isTrue(logs.some((line) => line.includes("not revoked at Lazurio Auth")));
          assert.isTrue(yield* auth.signOutUnrevoked);
          // The token still waits in memory, so this run tries again.
          assert.isTrue(yield* auth.signOutRetries);
          // A later attempt in this run that gets through ends the warning.
          fake.settings.revokeStatus = 200;
          yield* auth.revokeLeftOver;
          assert.isFalse(yield* auth.signOutUnrevoked);
          assert.lengthOf(fake.revoked, 1);
          fake.settings.revokeStatus = 503;
          // The app quits: the next start is signed out, with nothing left to revoke.
          const later = yield* client();
          assert.strictEqual(yield* later.state, "signedOut");
          yield* later.revokeLeftOver;
          assert.lengthOf(fake.revoked, 1);
        }),
      ),
  );

  it.effect("signs out without a word when Lazurio Auth revokes the token at once", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, false, true);
        yield* signInThroughBrowser(auth, opened);
        yield* auth.signOut;
        assert.lengthOf(fake.revoked, 1);
        assert.isFalse(yield* auth.signOutUnrevoked);
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.strictEqual(yield* (yield* client()).state, "signedOut");
      }),
    ),
  );
});

describe("AuthClient's mark of an unrevoked sign-out", () => {
  it.effect("withholds a session across restarts after both local sign-out writes fail", () =>
    withHarness(({ fake, opened, client, sessionPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const auth = yield* client({}, true, true);
        yield* signInThroughBrowser(auth, opened);
        let attempts = 0;
        fake.settings.onRevoke = () => {
          attempts += 1;
        };
        fake.settings.revokeStatus = 503;
        assert.strictEqual((yield* Effect.flip(auth.signOut)).reason, "session-not-removed");
        assert.isFalse(yield* fs.exists(revocationsOf(sessionPath)));
        assert.isTrue(yield* fs.exists(sessionPath));
        assert.isTrue(yield* auth.signOutUnrevoked);
        for (let start = 0; start < 2; start++) {
          const cold = yield* client();
          assert.strictEqual(yield* cold.state, "signedOut");
          assert.isTrue(Option.contains(yield* cold.signOutLocalProblem, "blocked"));
          assert.strictEqual((yield* cold.chatAccount).status, "signed-out");
          assert.isTrue(Option.isNone(yield* cold.sessionId));
          assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
          yield* cold.revokeLeftOver;
          assert.isTrue(yield* cold.signOutUnrevoked);
          assert.isTrue(yield* fs.exists(sessionPath));
        }
        assert.strictEqual(attempts, 1);
        assert.strictEqual(fake.grants.length, 1);
      }),
    ),
  );

  it.effect.each([true, false])(
    "an anonymous warning survives until a replacement is saved (save succeeds: %s)",
    (saves) =>
      withHarness(({ fake, opened, client, sessionPath }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* signInThroughBrowser(yield* client(), opened);
          const path = yield* Path.Path;
          const mark = path.join(path.dirname(sessionPath), "sign-out-unrevoked");
          yield* fs.writeFileString(mark, "");
          let attempts = 0;
          fake.settings.onRevoke = () => {
            attempts += 1;
          };
          const next = yield* client(
            saves
              ? {}
              : {
                  keystore: fakeKeystore({
                    seal: () => {
                      throw new Error("unavailable");
                    },
                  }),
                },
          );
          yield* next.revokeLeftOver;
          assert.isTrue(yield* fs.exists(sessionPath));
          assert.strictEqual(attempts, 0);
          fake.settings.idTokenNames = { sub: "second" };
          yield* signInThroughBrowser(next, opened);
          assert.strictEqual((yield* next.chatAccount).status, "verified");
          assert.strictEqual(yield* fs.exists(mark), !saves);
          const cold = yield* client();
          assert.strictEqual((yield* cold.chatAccount).status, saves ? "unverified" : "signed-out");
          if (saves) {
            assert.isTrue(
              Option.getOrUndefined(yield* cold.sessionId) ===
                Option.getOrUndefined(yield* next.sessionId),
            );
          } else {
            assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
          }
          assert.strictEqual(fake.grants.length, 2);
          assert.strictEqual(attempts, 0);
        }),
      ),
  );

  it.effect(
    "does not restore, delete or revoke a session identified by no more than a warning",
    () =>
      withHarness(({ fake, opened, client, sessionPath }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* signInThroughBrowser(yield* client(), opened);
          yield* fs.writeFileString(path.join(path.dirname(sessionPath), "sign-out-unrevoked"), "");
          let attempts = 0;
          fake.settings.onRevoke = () => {
            attempts += 1;
          };
          const cold = yield* client();
          yield* cold.revokeLeftOver;
          yield* cold.signOut;
          assert.strictEqual(attempts, 0);
          assert.isTrue(yield* fs.exists(sessionPath));
          assert.strictEqual((yield* cold.chatAccount).status, "signed-out");
          assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
          assert.strictEqual(fake.grants.length, 1);
        }),
      ),
  );

  it.effect("keeps local uncertainty after a late remote confirmation", () =>
    withHarness(({ fake, opened, client, sessionPath }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, true, true);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.revokeStatus = 503;
        yield* Effect.flip(auth.signOut);
        fake.settings.revokeStatus = 200;
        yield* auth.revokeLeftOver;
        assert.strictEqual(fake.revoked.length, 1);
        assert.isFalse(yield* auth.signOutRetries);
        const cold = yield* client();
        assert.strictEqual(yield* cold.state, "signedOut");
        assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
        assert.strictEqual(fake.grants.length, 1);
      }),
    ),
  );

  it.effect("honours the restart warning even without a writable mark", () =>
    withHarness(({ opened, client, sessionPath }) =>
      Effect.gen(function* () {
        yield* signInThroughBrowser(yield* client(), opened);
        const cold = yield* client({ unrevokedOnRestart: true });
        assert.strictEqual(yield* cold.state, "signedOut");
        assert.isTrue(Option.contains(yield* cold.signOutLocalProblem, "unsaved"));
        yield* cold.signOut;
        assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
      }),
    ),
  );

  it.effect("says it again after a restart or a quit, until the next sign-in", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, false, true);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.revokeStatus = 503;
        yield* Effect.flip(auth.signOut);
        assert.isTrue(yield* auth.signOutUnrevoked);
        // A new process, as after the sign-out's restart or a quit and a new start.
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedOut");
        assert.isTrue(yield* later.signOutUnrevoked);
        // A new process has no token left to try with: the sign-in expires on its own.
        assert.isFalse(yield* later.signOutRetries);
        fake.settings.revokeStatus = 200;
        yield* signInThroughBrowser(later, opened);
        assert.isFalse(yield* later.signOutUnrevoked);
        assert.isFalse(yield* (yield* client()).signOutUnrevoked);
      }),
    ),
  );

  it.effect("keeps the warning when the app quits while Auth has not answered yet", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, false, true);
        yield* signInThroughBrowser(auth, opened);
        const asked = yield* Deferred.make<void>();
        fake.settings.onRevoke = () => Deferred.doneUnsafe(asked, Effect.void);
        fake.settings.revokeGate = new Promise<void>(() => {});
        yield* Effect.forkChild(Effect.flip(auth.signOut));
        yield* Deferred.await(asked);
        // The app quits while the revocation waits: an ordinary next start says so.
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedOut");
        assert.isTrue(yield* later.signOutUnrevoked);
      }),
    ),
  );

  it.effect("says nothing more is tried when Auth answered the revocation with a refusal", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, false, true);
        yield* signInThroughBrowser(auth, opened);
        // Auth answers, but does not revoke: a 404, as before the edge routes the endpoint.
        fake.settings.revokeStatus = 404;
        const error = yield* Effect.flip(auth.signOut);
        assert.strictEqual(isSignOutError(error) ? error.reason : "", "revocation-not-saved");
        assert.isTrue(yield* auth.signOutUnrevoked);
        assert.isFalse(yield* auth.signOutRetries);
        const later = yield* client();
        assert.isTrue(yield* later.signOutUnrevoked);
        assert.isFalse(yield* later.signOutRetries);
      }),
    ),
  );

  it.effect("counts a token kept only in memory, without a keystore, as not kept", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const withoutKeystore = { keystore: fakeKeystore({ backend: () => "basic_text" }) };
        const auth = yield* client(withoutKeystore);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.revokeStatus = 503;
        const error = yield* Effect.flip(auth.signOut);
        assert.strictEqual(isSignOutError(error) ? error.reason : "", "revocation-not-saved");
        assert.isTrue(yield* auth.signOutUnrevoked);
        assert.isTrue(yield* (yield* client(withoutKeystore)).signOutUnrevoked);
      }),
    ),
  );
});

describe("AuthClient.dismissOtherAccount and the sign-out", () => {
  it.effect("brings no session back when the notice closes after the sign-out", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        fake.settings.idTokenNames = { name: "Bob Novák", sub: "person-1" };
        yield* signInThroughBrowser(auth, opened);
        yield* auth.signOut;
        fake.settings.idTokenNames = { name: "Alena Dvořáková", sub: "person-2" };
        yield* signInThroughBrowser(auth, opened);
        assert.deepStrictEqual(yield* auth.otherAccount, Option.some("Alena Dvořáková"));
        // The person signs out, and the click on "Got it" lands only after it.
        yield* auth.signOut;
        yield* auth.dismissOtherAccount;
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isTrue(Option.isNone(yield* auth.otherAccount));
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.strictEqual(yield* (yield* client()).state, "signedOut");
      }),
    ),
  );

  it.effect("ends the session with its flag when the notice closed before the sign-out", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        fake.settings.idTokenNames = { name: "Bob Novák", sub: "person-1" };
        yield* signInThroughBrowser(auth, opened);
        yield* auth.signOut;
        fake.settings.idTokenNames = { name: "Alena Dvořáková", sub: "person-2" };
        yield* signInThroughBrowser(auth, opened);
        // "Got it" first, the sign-out right after; both asked at once as well.
        yield* Effect.all([auth.dismissOtherAccount, auth.signOut], { concurrency: "unbounded" });
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isTrue(Option.isNone(yield* auth.otherAccount));
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedOut");
        assert.isTrue(Option.isNone(yield* later.otherAccount));
      }),
    ),
  );
});

describe("AuthClient.signInElsewhere", () => {
  it.effect(
    "offers the address for another browser with prompt=login and opens no browser here",
    () =>
      withHarness(({ opened, client }) =>
        Effect.gen(function* () {
          const offered = yield* Queue.unbounded<string>();
          const auth = yield* client({
            offerAddress: (address) => Queue.offer(offered, address).pipe(Effect.asVoid),
          });
          const signingIn = yield* Effect.forkChild(auth.signInElsewhere);
          const address = yield* Queue.take(offered);
          assert.strictEqual(new URL(address).searchParams.get("prompt"), "login");
          assert.strictEqual(yield* Queue.size(opened), 0);
          // Another browser finishes it; its return reaches this computer's loopback.
          yield* browse(address);
          yield* Fiber.join(signingIn);
          assert.strictEqual(yield* auth.state, "signedIn");
          assert.strictEqual(yield* Queue.size(opened), 0);
        }),
      ),
  );

  it.effect("finishes with the return address a browser on another computer ended on", () =>
    withHarness(({ client }) =>
      Effect.gen(function* () {
        const offered = yield* Queue.unbounded<string>();
        const auth = yield* client({
          offerAddress: (address) => Queue.offer(offered, address).pipe(Effect.asVoid),
        });
        const signingIn = yield* Effect.forkChild(auth.signInElsewhere);
        const address = yield* Queue.take(offered);
        // The other computer's browser stops at its own 127.0.0.1: the address is all it has.
        const ended = yield* Effect.promise(() =>
          // @effect-diagnostics-next-line globalFetchInEffect:off - The other computer's browser.
          fetch(address, { redirect: "manual" }).then(
            (response) => response.headers.get("location") ?? "",
          ),
        );
        assert.strictEqual(new URL(ended).hostname, "127.0.0.1");
        // An address of another loopback port, or no address at all, finishes nothing.
        const other = new URL(ended);
        other.port = String(Number(other.port) === 1 ? 2 : 1);
        assert.strictEqual(
          signInReason(yield* Effect.flip(auth.finishElsewhere(other.toString()))),
          "invalid-callback",
        );
        assert.strictEqual(
          signInReason(yield* Effect.flip(auth.finishElsewhere("not an address"))),
          "invalid-callback",
        );
        // The right port and path with another sign-in's state is refused, and this one waits on.
        const stale = new URL(ended);
        stale.searchParams.set("state", "another-sign-in");
        assert.strictEqual(
          signInReason(yield* Effect.flip(auth.finishElsewhere(stale.toString()))),
          "invalid-callback",
        );
        yield* auth.finishElsewhere(ended);
        yield* Fiber.join(signingIn);
        assert.strictEqual(yield* auth.state, "signedIn");
        // Once finished, nothing waits for an address any more.
        assert.strictEqual(
          signInReason(yield* Effect.flip(auth.finishElsewhere(ended))),
          "cancelled",
        );
      }),
    ),
  );

  it.effect("runs one sign-in at a time, here or elsewhere", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ offerAddress: () => Effect.void });
        const here = yield* Effect.forkChild(auth.signIn);
        yield* Queue.take(opened);
        const elsewhere = yield* Effect.flip(auth.signInElsewhere);
        assert.strictEqual(signInReason(elsewhere), "in-progress");
        yield* Fiber.interrupt(here);
      }),
    ),
  );
});

describe("AuthClient.signIn", () => {
  it.effect("signs in through the system's browser with PKCE S256, state and nonce", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        assert.strictEqual(yield* auth.state, "signedOut");
        const { address, page } = yield* signInThroughBrowser(auth, opened);

        const url = new URL(address);
        assert.strictEqual(url.origin + url.pathname, `${fake.issuer}/protocol/auth`);
        assert.strictEqual(url.searchParams.get("client_id"), CLIENT_ID);
        assert.strictEqual(url.searchParams.get("response_type"), "code");
        assert.strictEqual(
          url.searchParams.get("scope"),
          `openid ${DEVICE_ENTRY_SCOPE} ${NETWORK_DIRECTORY_SCOPE}`,
        );
        assert.isFalse(url.searchParams.has("client_secret"));
        const [authorization] = fake.authorizations;
        const [verifier] = fake.verifiers;
        assert.isDefined(authorization);
        assert.isDefined(verifier);
        if (authorization === undefined || verifier === undefined) return;
        assert.strictEqual(authorization.method, "S256");
        assert.match(verifier, /^[A-Za-z0-9._~-]{43,128}$/u);
        assert.strictEqual(authorization.challenge, yield* Effect.promise(() => sha256(verifier)));
        assert.match(authorization.state, /^[A-Za-z0-9_-]{43}$/u);
        assert.match(authorization.nonce, /^[A-Za-z0-9_-]{43}$/u);
        assert.notStrictEqual(authorization.state, authorization.nonce);
        assert.match(authorization.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback\/[\w-]+$/u);

        assert.strictEqual(page.status, 200);
        assert.include(page.text, "Sign-in complete");
        assert.notInclude(page.text, "<script");
        assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/u);
        assert.strictEqual(yield* auth.state, "signedIn");

        // The refresh token is on disk only sealed.
        const sealed = yield* (yield* FileSystem.FileSystem).readFileString(sessionPath);
        for (const secret of fake.secrets) assert.notInclude(sealed, secret);
        const info = yield* (yield* FileSystem.FileSystem).stat(sessionPath);
        assert.strictEqual(Number(info.mode) & 0o777, 0o600);
      }),
    ),
  );

  it.effect("shows the page in the app's language", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ locale: "cs" });
        const { page } = yield* signInThroughBrowser(auth, opened);
        assert.include(page.text, "Přihlášení je dokončené");
      }),
    ),
  );

  it.effect("refuses a return whose state does not match and asks for no token", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        fake.settings.returnState = "not-the-state-the-app-sent";
        const auth = yield* client();
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const page = yield* browse(yield* Queue.take(opened));
        const error = yield* Fiber.join(signingIn);
        assert.strictEqual(signInReason(error), "state-mismatch");
        assert.deepStrictEqual(fake.grants, []);
        assert.include(page.text, "Sign-in did not finish");
        assert.strictEqual(yield* auth.state, "signedOut");
      }),
    ),
  );

  it.effect("refuses an ID token whose nonce is not the one the app sent", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        fake.settings.idTokenNonce = "another-nonce";
        const auth = yield* client();
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const page = yield* browse(yield* Queue.take(opened));
        const error = yield* Fiber.join(signingIn);
        assert.strictEqual(signInReason(error), "nonce-mismatch");
        assert.include(page.text, "Sign-in did not finish");
        assert.strictEqual(yield* auth.state, "signedOut");
      }),
    ),
  );

  it.effect("ends the sign-in when the person declines at Lazurio Auth", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        fake.settings.denyAuthorization = true;
        const auth = yield* client();
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        yield* browse(yield* Queue.take(opened));
        const error = yield* Fiber.join(signingIn);
        assert.strictEqual(signInReason(error), "denied");
      }),
    ),
  );

  it.effect("takes a single return on its loopback address, then closes it", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        const signingIn = yield* Effect.forkChild(auth.signIn);
        const address = yield* Queue.take(opened);
        const redirectUri = new URL(address).searchParams.get("redirect_uri") ?? "";
        // Another path on the port is no return and does not end the sign-in.
        assert.strictEqual(yield* answers(new URL("/favicon.ico", redirectUri).toString()), 404);
        const page = yield* browse(address);
        yield* Fiber.join(signingIn);
        assert.strictEqual(page.status, 200);
        assert.strictEqual(yield* answers(page.callback), "refused");
        assert.strictEqual(yield* answers(redirectUri), "refused");
      }),
    ),
  );

  it.effect("gives up after its timeout and closes the loopback address", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ signInTimeout: Duration.minutes(5) });
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const address = yield* Queue.take(opened);
        const redirectUri = new URL(address).searchParams.get("redirect_uri") ?? "";
        yield* TestClock.adjust(Duration.minutes(5));
        const error = yield* Fiber.join(signingIn);
        assert.strictEqual(signInReason(error), "timed-out");
        assert.strictEqual(yield* answers(redirectUri), "refused");
        assert.strictEqual(yield* auth.state, "signedOut");
      }),
    ),
  );

  it.effect("runs one sign-in at a time", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        const first = yield* Effect.forkChild(auth.signIn);
        const address = yield* Queue.take(opened);
        const second = yield* Effect.flip(auth.signIn);
        assert.strictEqual(signInReason(second), "in-progress");
        yield* browse(address);
        yield* Fiber.join(first);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );
  it.effect("requires an ID token", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        fake.settings.idToken = "missing";
        const auth = yield* client();
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const page = yield* browse(yield* Queue.take(opened));
        assert.strictEqual(signInReason(yield* Fiber.join(signingIn)), "invalid-id-token");
        assert.include(page.text, "Sign-in did not finish");
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
      }),
    ),
  );

  it.effect("refuses an expired ID token, one issued later, and one for another party", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        const reasons: Array<string> = [];
        for (const kind of ["expired", "issued-later", "other-party"] as const) {
          fake.settings.idToken = kind;
          const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
          yield* browse(yield* Queue.take(opened));
          reasons.push(signInReason(yield* Fiber.join(signingIn)));
        }
        assert.deepStrictEqual(reasons, Array(3).fill("invalid-id-token"));
        assert.strictEqual(yield* auth.state, "signedOut");
      }),
    ),
  );

  it.effect("limits the whole sign-in, a code exchange that never answers included", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const exchanging = yield* Deferred.make<void>();
        fake.settings.onExchange = () => Deferred.doneUnsafe(exchanging, Effect.void);
        fake.settings.exchangeGate = new Promise(() => {});
        const auth = yield* client({ signInTimeout: Duration.minutes(5) });
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const address = yield* Queue.take(opened);
        const redirectUri = new URL(address).searchParams.get("redirect_uri") ?? "";
        const browsing = yield* Effect.forkChild(browseOrRefused(address));
        yield* Deferred.await(exchanging);
        yield* TestClock.adjust(Duration.minutes(5));
        assert.strictEqual(signInReason(yield* Fiber.join(signingIn)), "timed-out");
        assert.include(yield* Fiber.join(browsing), "Sign-in did not finish");
        assert.strictEqual(yield* answers(redirectUri), "refused");
        // The next sign-in starts: the stuck one no longer counts as running.
        const again = yield* Effect.forkChild(auth.signIn);
        yield* Queue.take(opened);
        yield* Fiber.interrupt(again);
      }),
    ),
  );

  it.effect("limits a sign-in whose browser never opens", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({
          signInTimeout: Duration.minutes(5),
          openBrowser: (address) => Queue.offer(opened, address).pipe(Effect.andThen(Effect.never)),
        });
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const address = yield* Queue.take(opened);
        const redirectUri = new URL(address).searchParams.get("redirect_uri") ?? "";
        yield* TestClock.adjust(Duration.minutes(5));
        assert.strictEqual(signInReason(yield* Fiber.join(signingIn)), "timed-out");
        assert.strictEqual(yield* answers(redirectUri), "refused");
      }),
    ),
  );

  it.effect("ends a sign-in still waiting for the browser when the app signs out", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const address = yield* Queue.take(opened);
        yield* auth.signOut;
        assert.strictEqual(signInReason(yield* Fiber.join(signingIn)), "cancelled");
        assert.strictEqual(yield* browseOrRefused(address), "refused");
        assert.deepStrictEqual(fake.grants, []);
        assert.strictEqual(yield* auth.state, "signedOut");
      }),
    ),
  );

  it.effect("lets a sign-out win over a sign-in whose code is being exchanged", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const exchanging = yield* Deferred.make<void>();
        let release = () => {};
        fake.settings.onExchange = () => Deferred.doneUnsafe(exchanging, Effect.void);
        fake.settings.exchangeGate = new Promise((resolve) => {
          release = resolve;
        });
        const auth = yield* client();
        const states: Array<string> = [];
        const subscribed = yield* Deferred.make<void>();
        yield* auth.changes.pipe(
          Stream.tap((state) =>
            Effect.sync(() => states.push(state)).pipe(
              Effect.andThen(Deferred.succeed(subscribed, undefined)),
            ),
          ),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        const signingIn = yield* Effect.forkChild(Effect.flip(auth.signIn));
        const browsing = yield* Effect.forkChild(browseOrRefused(yield* Queue.take(opened)));
        yield* Deferred.await(exchanging);
        yield* auth.signOut;
        release();
        assert.strictEqual(signInReason(yield* Fiber.join(signingIn)), "cancelled");
        assert.include(yield* Fiber.join(browsing), "Sign-in did not finish");
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.deepStrictEqual(states, ["signedOut"]);
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.isTrue(isSignedOut(yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN))));
      }),
    ),
  );
});

describe("AuthClient session", () => {
  it.effect("names the account from the ID token, also after a restart", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        fake.settings.idTokenNames = { name: "Bob Novák", preferred_username: "bob" };
        const auth = yield* client();
        assert.isTrue(Option.isNone(yield* auth.accountName));
        yield* signInThroughBrowser(auth, opened);
        assert.deepStrictEqual(yield* auth.accountName, Option.some("Bob Novák"));
        assert.deepStrictEqual(yield* (yield* client()).accountName, Option.some("Bob Novák"));
        yield* auth.signOut;
        assert.isTrue(Option.isNone(yield* auth.accountName));
      }),
    ),
  );

  it.effect("takes the preferred user name without a name, and none without either", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        fake.settings.idTokenNames = { preferred_username: "bob" };
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        assert.deepStrictEqual(yield* auth.accountName, Option.some("bob"));
        yield* auth.signOut;
        fake.settings.idTokenNames = {};
        yield* signInThroughBrowser(auth, opened);
        assert.isTrue(Option.isNone(yield* auth.accountName));
      }),
    ),
  );

  it.effect("revokes the refresh token at a sign-out right after a restart", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        yield* signInThroughBrowser(yield* client(), opened);
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedIn");
        yield* later.signOut;
        assert.strictEqual(fake.revoked.length, 1);
        assert.isTrue(fake.revoked[0]?.startsWith("refresh-SECRET-"));
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.strictEqual(yield* (yield* client()).state, "signedOut");
      }),
    ),
  );

  it.effect("reports a local removal failure even when Auth revoked the token", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, true);
        yield* signInThroughBrowser(auth, opened);
        const error = yield* Effect.flip(auth.signOut);
        assert.isTrue(isSignOutError(error));
        assert.strictEqual(isSignOutError(error) ? error.reason : "", "session-not-removed");
        assert.notInclude(error.message, "SECRET");
        assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        // The successful revocation does not excuse a local removal failure.
        assert.strictEqual(fake.revoked.length, 1);
        const later = yield* client();
        assert.isTrue(isSignedOut(yield* Effect.flip(later.handOver(ENVIRONMENT_ORIGIN))));
        assert.strictEqual(yield* later.state, "signedOut");
      }),
    ),
  );

  it.effect("takes a fresh token of exactly lazurio-device-entry for every hand-over", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        assert.deepStrictEqual(fake.grants, [
          "authorization_code",
          "refresh_token",
          "refresh_token",
        ]);
        assert.deepStrictEqual(fake.refreshScopes, [DEVICE_ENTRY_SCOPE, DEVICE_ENTRY_SCOPE]);
        const [first, second] = fake.handOvers;
        assert.notStrictEqual(first?.authorization, second?.authorization);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect("keeps the rotated refresh token of a scoped refresh, sealed", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        // The fake rotates: only the newest refresh token still works, in memory and on disk.
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        yield* (yield* client()).handOver(ENVIRONMENT_ORIGIN);
        assert.strictEqual(fake.handOvers.length, 3);
      }),
    ),
  );

  it.effect("is signed out once Lazurio Auth refuses the refresh token", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        const subscribed = yield* Deferred.make<void>();
        const states = yield* auth.changes.pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.refresh = "reject";
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.isTrue(isSignedOut(error));
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.deepStrictEqual(
          [...(yield* Fiber.join(states))],
          ["signedOut", "signedIn", "signedOut"],
        );
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.deepStrictEqual(fake.handOvers, []);
      }),
    ),
  );

  it.effect("stays signed in while Lazurio Auth cannot be reached", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        fake.settings.refresh = "unavailable";
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.isTrue(isUnreachable(error));
        assert.strictEqual(yield* auth.state, "signedIn");
        fake.settings.refresh = "ok";
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
      }),
    ),
  );

  it.effect("opens the sealed session at the next start", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        yield* signInThroughBrowser(yield* client(), opened);
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedIn");
        yield* later.handOver(ENVIRONMENT_ORIGIN);
        assert.deepStrictEqual(fake.grants, ["authorization_code", "refresh_token"]);
      }),
    ),
  );

  it.effect("starts signed out when the keystore does not open the session", () =>
    withHarness(({ opened, client }) =>
      Effect.gen(function* () {
        yield* signInThroughBrowser(yield* client(), opened);
        const later = yield* client({
          keystore: fakeKeystore({
            open: () => {
              throw new Error("locked");
            },
          }),
        });
        assert.strictEqual(yield* later.state, "signedOut");
      }),
    ),
  );

  it.effect("keeps the refresh token only in memory without a keystore", () =>
    withHarness(({ opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ keystore: fakeKeystore({ backend: () => "basic_text" }) });
        yield* signInThroughBrowser(auth, opened);
        assert.strictEqual(yield* auth.state, "signedIn");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
      }),
    ),
  );

  it.effect("signs out: forgets the session, removes its file and revokes the refresh token", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        yield* auth.signOut;
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.strictEqual(fake.revoked.length, 1);
        assert.isTrue(fake.revoked[0]?.startsWith("refresh-SECRET-"));
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.isTrue(isSignedOut(error));
      }),
    ),
  );
});

// Where the sign-outs' tokens wait for their revocation, beside the session.
const revocationsOf = (sessionPath: string) =>
  `${sessionPath.slice(0, -"session.sealed".length)}revocations.sealed`;

describe("AuthClient sign-out and its revocation", () => {
  it.effect.each([200, 404, 503])(
    "keeps a failed local removal signed out across restarts after HTTP %s",
    (status) =>
      withHarness(({ fake, opened, sessionPath, client }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const auth = yield* client({}, true);
          yield* signInThroughBrowser(auth, opened);
          fake.settings.revokeStatus = status;
          const error = yield* Effect.flip(auth.signOut);
          assert.strictEqual(error.reason, "session-not-removed");
          assert.isTrue(yield* fs.exists(sessionPath));
          assert.isTrue(yield* fs.exists(revocationsOf(sessionPath)));

          const blocked = yield* client({}, true);
          assert.strictEqual(yield* blocked.state, "signedOut");
          assert.strictEqual((yield* blocked.chatAccount).status, "signed-out");
          assert.isTrue(Option.isNone(yield* blocked.sessionId));
          assert.isTrue(isSignedOut(yield* Effect.flip(blocked.verifyAccount)));
          yield* blocked.revokeLeftOver;
          assert.isTrue(yield* fs.exists(revocationsOf(sessionPath)));

          const recovered = yield* client();
          assert.strictEqual(yield* recovered.state, "signedOut");
          assert.isFalse(yield* fs.exists(sessionPath));
          fake.settings.revokeStatus = 200;
          yield* recovered.revokeLeftOver;
          assert.isFalse(yield* fs.exists(revocationsOf(sessionPath)));
          assert.strictEqual(yield* (yield* client()).state, "signedOut");
          assert.deepStrictEqual(fake.grants, ["authorization_code"]);
        }),
      ),
  );

  it.effect("rejects an interrupted sign-out before migrating a legacy session", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const keystore = fakeKeystore();
        const legacy = JSON.parse(keystore.open(yield* fs.readFile(sessionPath))) as Record<
          string,
          unknown
        >;
        delete legacy.sessionId;
        fake.settings.revokeStatus = 503;
        yield* auth.signOut;
        // Recreate the two files at the interruption point and keep removal blocked.
        const sealed = keystore.seal(JSON.stringify(legacy));
        yield* fs.writeFile(sessionPath, sealed, { mode: 0o600 });
        const cold = yield* client({}, true);
        assert.strictEqual(yield* cold.state, "signedOut");
        const after = yield* fs.readFile(sessionPath);
        assert.strictEqual(after.length, sealed.length);
        assert.isTrue(after.every((byte, i) => byte === sealed[i]));
        assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
        assert.deepStrictEqual(fake.grants, ["authorization_code"]);
      }),
    ),
  );

  it.effect.each([false, true])(
    "a late revocation cannot end a fresh sign-in (other account: %s)",
    (otherAccount) =>
      withHarness(({ fake, opened, client }) =>
        Effect.gen(function* () {
          const auth = yield* client({}, true);
          yield* signInThroughBrowser(auth, opened);
          fake.settings.revokeStatus = 503;
          yield* Effect.flip(auth.signOut);
          const later = yield* client({}, true);
          assert.strictEqual(yield* later.state, "signedOut");
          const asked = yield* Deferred.make<void>();
          const answer = Promise.withResolvers<void>();
          fake.settings.onRevoke = () => Deferred.doneUnsafe(asked, Effect.void);
          fake.settings.revokeGate = answer.promise;
          fake.settings.revokeStatus = 200;
          const cleanup = yield* Effect.forkChild(later.revokeLeftOver);
          yield* Deferred.await(asked);
          if (otherAccount) fake.settings.idTokenNames = { sub: "second" };
          yield* signInThroughBrowser(later, opened);
          const fresh = yield* later.sessionId;
          assert.isTrue(Option.isSome(fresh));
          assert.strictEqual(Option.isSome(yield* later.otherAccount), otherAccount);
          answer.resolve();
          yield* Fiber.join(cleanup);
          assert.strictEqual((yield* later.chatAccount).status, "verified");
          const restarted = yield* client();
          assert.strictEqual((yield* restarted.chatAccount).status, "unverified");
          assert.isTrue(
            Option.getOrUndefined(fresh) === Option.getOrUndefined(yield* restarted.sessionId),
          );
          assert.isTrue(Option.isSome(yield* restarted.verifyAccount));
          assert.strictEqual((yield* restarted.chatAccount).status, "verified");
          assert.deepStrictEqual(fake.grants, [
            "authorization_code",
            "authorization_code",
            "refresh_token",
          ]);
        }),
      ),
  );

  it.effect(
    "keeps the disk token blocked when saving a rotation and removing the session both fail",
    () =>
      withHarness(({ fake, opened, client }) =>
        Effect.gen(function* () {
          const keys = fakeKeystore();
          let refuseSave = false;
          const auth = yield* client(
            {
              keystore: fakeKeystore({
                seal: (text) => {
                  if (refuseSave) throw new Error("unavailable");
                  return keys.seal(text);
                },
              }),
            },
            true,
          );
          yield* signInThroughBrowser(auth, opened);
          refuseSave = true;
          yield* auth.handOver(ENVIRONMENT_ORIGIN);
          refuseSave = false;
          fake.settings.revokeStatus = 503;
          yield* Effect.flip(auth.signOut);
          const cold = yield* client();
          assert.strictEqual(yield* cold.state, "signedOut");
          assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
          assert.deepStrictEqual(fake.grants, ["authorization_code", "refresh_token"]);
        }),
      ),
  );

  it.effect("does not restore or overwrite through an unreadable revocation queue", () =>
    withHarness(({ fake, opened, sessionPath, client, logs }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const auth = yield* client({}, true);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.revokeStatus = 503;
        yield* Effect.flip(auth.signOut);
        const path = revocationsOf(sessionPath);
        const sealed = yield* fs.readFile(path);
        yield* fs.writeFileString(path, "corrupt");
        const cold = yield* client();
        assert.strictEqual(yield* cold.state, "signedOut");
        assert.isTrue(isSignedOut(yield* Effect.flip(cold.verifyAccount)));
        yield* cold.revokeLeftOver;
        assert.isTrue((yield* fs.readFileString(path)) === "corrupt");
        assert.isTrue(yield* fs.exists(sessionPath));
        yield* fs.writeFile(path, sealed);
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedOut");
        assert.isFalse(yield* fs.exists(sessionPath));
        yield* fs.writeFileString(path, "corrupt");
        const fresh = yield* client();
        yield* signInThroughBrowser(fresh, opened);
        assert.strictEqual((yield* Effect.flip(fresh.signOut)).reason, "revocation-not-saved");
        assert.isTrue((yield* fs.readFileString(path)) === "corrupt");
        assert.isFalse(logs.some((line) => line.includes("SECRET")));
      }),
    ),
  );

  it.effect("does not discard the only sign-out record while the session cannot be opened", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({}, true);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.revokeStatus = 503;
        yield* Effect.flip(auth.signOut);
        const keys = fakeKeystore();
        const unreadable = yield* client({
          keystore: fakeKeystore({
            open: (bytes) => {
              const text = keys.open(bytes);
              if (!text.includes("refreshTokens")) throw new Error("unavailable");
              return text;
            },
          }),
        });
        fake.settings.revokeStatus = 404;
        yield* unreadable.revokeLeftOver;
        assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(revocationsOf(sessionPath)));
        assert.strictEqual(yield* (yield* client()).state, "signedOut");
      }),
    ),
  );

  it.effect(
    "waits 5 s for Lazurio Auth's answer to the revocation unless a test says otherwise",
    () =>
      withHarness(({ fake, opened, logs, client }) =>
        Effect.gen(function* () {
          const auth = yield* client();
          yield* signInThroughBrowser(auth, opened);
          const asked = yield* Deferred.make<void>();
          fake.settings.onRevoke = () => Deferred.doneUnsafe(asked, Effect.void);
          fake.settings.revokeGate = new Promise<void>(() => {});
          const signingOut = yield* Effect.forkChild(auth.signOut);
          yield* Deferred.await(asked);
          yield* TestClock.adjust(Duration.millis(4_900));
          assert.isFalse(logs.some((line) => line.includes("not revoked at Lazurio Auth")));
          yield* TestClock.adjust(Duration.millis(200));
          yield* Fiber.join(signingOut);
          assert.isTrue(
            logs.some(
              (line) => line.includes("not revoked at Lazurio Auth") && line.includes("no answer"),
            ),
          );
        }),
      ),
  );

  it.effect("ends the session at once while a refresh waits for Lazurio Auth", () =>
    withHarness(({ fake, opened, sessionPath, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const refreshing = yield* Deferred.make<void>();
        const answer = Promise.withResolvers<void>();
        fake.settings.onRefresh = () => Deferred.doneUnsafe(refreshing, Effect.void);
        fake.settings.refreshGate = answer.promise;
        const handingOver = yield* Effect.forkChild(Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN)));
        yield* Deferred.await(refreshing);
        // The refresh holds its lock until Lazurio Auth answers; the sign-out does not wait for it.
        yield* auth.signOut;
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.lengthOf(fake.revoked, 1);
        // The late answer brings no session back, and its rotated token waits for a revocation.
        answer.resolve();
        assert.isTrue(isSignedOut(yield* Fiber.join(handingOver)));
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.deepStrictEqual(fake.handOvers, []);
        yield* auth.revokeLeftOver;
        assert.lengthOf(fake.revoked, 2);
        assert.notStrictEqual(fake.revoked[0], fake.revoked[1]);
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(revocationsOf(sessionPath)));
      }),
    ),
  );

  it.effect("keeps a revocation without an answer sealed, and sends it after a restart", () =>
    withHarness(({ fake, opened, sessionPath, logs, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        fake.settings.revokeStatus = 503;
        yield* auth.signOut;
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.isTrue(
          logs.some(
            (line) => line.includes("not revoked at Lazurio Auth") && line.includes("again later"),
          ),
        );
        const fileSystem = yield* FileSystem.FileSystem;
        const kept = yield* fileSystem.readFileString(revocationsOf(sessionPath));
        assert.notInclude(kept, "SECRET");
        // Lazurio Auth still does not answer the next start's attempt; the token stays.
        const later = yield* client();
        assert.strictEqual(yield* later.state, "signedOut");
        yield* later.revokeLeftOver;
        assert.lengthOf(fake.revoked, 0);
        assert.isTrue(yield* fileSystem.exists(revocationsOf(sessionPath)));
        fake.settings.revokeStatus = 200;
        yield* later.revokeLeftOver;
        assert.lengthOf(fake.revoked, 1);
        assert.isTrue(fake.revoked[0]?.startsWith("refresh-SECRET-"));
        assert.isTrue(logs.some((line) => line.includes("an earlier sign-out revoked")));
        assert.isFalse(yield* fileSystem.exists(revocationsOf(sessionPath)));
        assert.isFalse(logs.some((line) => line.includes("SECRET")));
      }),
    ),
  );

  it.effect("revokes the refresh token at Lazurio Auth and says so", () =>
    withHarness(({ fake, opened, logs, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        yield* auth.signOut;
        assert.lengthOf(fake.revoked, 1);
        assert.isTrue(fake.revoked[0]?.startsWith("refresh-SECRET-"));
        assert.isTrue(logs.some((line) => line.includes("the sign-out revoked at Lazurio Auth")));
      }),
    ),
  );

  it.effect("signs out at once when the revocation is refused, and logs it without the token", () =>
    withHarness(({ fake, opened, sessionPath, logs, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        // The issuer's edge does not route the revocation yet.
        fake.settings.revokeStatus = 404;
        yield* auth.signOut;
        assert.strictEqual(yield* auth.state, "signedOut");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        assert.lengthOf(fake.revoked, 0);
        assert.isTrue(
          logs.some(
            (line) => line.includes("not revoked at Lazurio Auth") && line.includes("status 404"),
          ),
        );
        assert.isFalse(logs.some((line) => line.includes("SECRET")));
        // A refusal is an answer, so nothing waits to be revoked again.
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(revocationsOf(sessionPath)));
        // The next start finds no session to open.
        assert.strictEqual(yield* (yield* client()).state, "signedOut");
      }),
    ),
  );
});

describe("AuthClient.handOver", () => {
  it.effect("asks for a hand-over with exactly the bearer token and the origin", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const handOver: HandOver = yield* auth.handOver(ENVIRONMENT_ORIGIN);
        assert.strictEqual(Redacted.value(handOver.handOver), HAND_OVER);
        assert.notInclude(String(handOver.handOver), HAND_OVER);
        assert.notInclude(JSON.stringify(handOver), HAND_OVER);
        assert.isTrue(Duration.equals(handOver.expiresIn, Duration.seconds(60)));
        const [request] = fake.handOvers;
        assert.isDefined(request);
        if (request === undefined) return;
        assert.strictEqual(request.method, "POST");
        const token = (request.authorization ?? "").replace(/^Bearer /u, "");
        assert.deepStrictEqual(fake.accessTokens.get(token), {
          scope: DEVICE_ENTRY_SCOPE,
          audiences: [DEVICE_ENTRY_SCOPE],
        });
        assert.deepStrictEqual(fake.refreshScopes, [DEVICE_ENTRY_SCOPE]);
        assert.strictEqual(request.contentType, "application/json");
        assert.strictEqual(request.body, JSON.stringify({ origin: ENVIRONMENT_ORIGIN }));
      }),
    ),
  );

  it.effect("maps Lazurio Auth's refusals to typed errors", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const refusals: Array<readonly [string, string | undefined]> = [];
        for (const [status, code] of [
          [403, "forbidden"],
          [403, "agent_entry_not_member"],
          [404, undefined],
          [409, undefined],
          [503, undefined],
          [400, undefined],
          [500, undefined],
          [409, "a_code_the_contract_does_not_name"],
        ] as const) {
          fake.settings.handOverStatus = status;
          fake.settings.handOverCode = code;
          const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
          refusals.push(
            isHandOverError(error) ? [error.reason, error.code] : [error._tag, undefined],
          );
        }
        assert.deepStrictEqual(refusals, [
          ["not-permitted", "forbidden"],
          ["not-member", "agent_entry_not_member"],
          ["unknown-environment", "not_found"],
          ["environment-state-conflict", "environment_state_conflict"],
          ["unavailable", "application_record_inconsistent"],
          ["unexpected", "invalid_request"],
          ["unexpected", undefined],
          ["environment-state-conflict", undefined],
        ]);
      }),
    ),
  );

  it.effect("asks once more with a new scoped token after a 401, then gives up", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        fake.settings.rejectHandOvers = 1;
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        assert.deepStrictEqual(fake.refreshScopes, [DEVICE_ENTRY_SCOPE, DEVICE_ENTRY_SCOPE]);
        assert.strictEqual(fake.handOvers.length, 2);
        assert.notStrictEqual(fake.handOvers[0]?.authorization, fake.handOvers[1]?.authorization);

        fake.settings.rejectHandOvers = 5;
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.deepStrictEqual(isHandOverError(error) ? [error.reason, error.code] : [], [
          "unauthorized",
          "unauthorized",
        ]);
        assert.strictEqual(fake.handOvers.length, 4);
        assert.strictEqual(fake.refreshScopes.length, 4);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect("uses a token of exactly lazurio-device-entry for one hand-over and nowhere else", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        yield* auth.signOut;
        const scoped = [...fake.accessTokens].filter(
          ([, issued]) => issued.scope === DEVICE_ENTRY_SCOPE,
        );
        assert.strictEqual(scoped.length, 2);
        for (const [token] of scoped) {
          const uses = fake.received.filter((request) => request.includes(token));
          assert.strictEqual(uses.length, 1);
          assert.isTrue(
            fake.handOvers.some((request) => request.authorization === `Bearer ${token}`),
          );
        }
        // The sign-in's own access token, with openid, never goes to the hand-over.
        const general = [...fake.accessTokens].filter(
          ([, issued]) => issued.scope !== DEVICE_ENTRY_SCOPE,
        );
        for (const [token] of general) {
          assert.isFalse(fake.received.some((request) => request.includes(token)));
        }
      }),
    ),
  );

  it.effect("leaves openid beside the scope to Auth, which refuses it with 401", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        // A sign-in with the device scope alone: with both, a token that keeps them has two
        // audiences and the app sends it nowhere.
        const auth = yield* client({ scopes: [DEVICE_ENTRY_SCOPE] });
        yield* signInThroughBrowser(auth, opened);
        fake.settings.scopedRefresh = "keeps-openid";
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.deepStrictEqual(
          isHandOverError(error) ? [error.reason, error.status, error.code] : [error._tag],
          ["unauthorized", 401, "unauthorized"],
        );
        assert.deepStrictEqual(fake.refreshScopes, [DEVICE_ENTRY_SCOPE, DEVICE_ENTRY_SCOPE]);
        assert.strictEqual(fake.handOvers.length, 2);
        for (const request of fake.handOvers) {
          const token = (request.authorization ?? "").replace(/^Bearer /u, "");
          assert.deepStrictEqual(fake.accessTokens.get(token), {
            scope: `openid ${DEVICE_ENTRY_SCOPE}`,
            audiences: [DEVICE_ENTRY_SCOPE],
          });
        }
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect("sends no token with another audience or without the scope", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const reasons: Array<string> = [];
        for (const mode of ["two-audiences", "drops-scope"] as const) {
          fake.settings.scopedRefresh = mode;
          const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
          reasons.push(isHandOverError(error) ? error.reason : error._tag);
        }
        assert.deepStrictEqual(reasons, ["scope-not-granted", "scope-not-granted"]);
        assert.deepStrictEqual(fake.handOvers, []);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect("sends nothing for an origin that is not an Environment's HTTPS origin", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const reasons: Array<string> = [];
        for (const origin of [
          "http://launchpad.alice.example-org.lazurio.io",
          "https://launchpad.alice.example-org.lazurio.io/",
          "https://launchpad.alice.example-org.lazurio.io/path",
          "https://user@launchpad.alice.example-org.lazurio.io",
          "launchpad.alice.example-org.lazurio.io",
        ]) {
          const error = yield* Effect.flip(auth.handOver(origin));
          reasons.push(error._tag === "HandOverError" ? error.reason : error._tag);
        }
        assert.deepStrictEqual(reasons, Array(5).fill("invalid-origin"));
        assert.deepStrictEqual(fake.handOvers, []);
      }),
    ),
  );

  it.effect("needs a sign-in that granted the scope lazurio-device-entry", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ scopes: [] });
        yield* signInThroughBrowser(auth, opened);
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.strictEqual(
          error._tag === "HandOverError" ? error.reason : error._tag,
          "scope-not-granted",
        );
        assert.deepStrictEqual(fake.handOvers, []);
      }),
    ),
  );

  it.effect("needs a sign-in", () =>
    withHarness(({ client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        assert.isTrue(isSignedOut(error));
      }),
    ),
  );
});

describe("AuthClient.signIn when the system's browser does not open", () => {
  it.effect("keeps waiting while the person opens the offered address themselves", () =>
    withHarness(({ fake, client }) =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<string>();
        const auth = yield* client({
          // The system cannot open the address; the app offers it to copy (BrowserOpen).
          openBrowser: openOrOffer(
            () => Promise.reject(new Error("Failed to open (0x483)")),
            (address) => {
              Deferred.doneUnsafe(offered, Effect.succeed(address));
            },
          ),
        });
        const signingIn = yield* Effect.forkChild(auth.signIn);
        // The person copies the address and opens it in a browser of their own, later.
        const address = yield* Deferred.await(offered);
        const page = yield* browse(address);
        assert.strictEqual(page.status, 200);
        yield* Fiber.join(signingIn);
        assert.strictEqual(yield* auth.state, "signedIn");
        assert.deepStrictEqual(fake.grants, ["authorization_code"]);
      }),
    ),
  );
});

describe("AuthClient.environmentDirectory", () => {
  const scopes = [
    DEVICE_ENTRY_SCOPE,
    NETWORK_DIRECTORY_SCOPE,
    NATIVE_CHAT_PAIRING_SCOPE,
    directoryScope,
  ];
  const options = { scopes, nativeChatEnabled: true };
  const lastRotation = (fake: FakeAuth) => fake.secrets.findLast((s) => s.startsWith("refresh-"));
  const empty = { schema: "lazurio.environment-directory.v1", environments: [] };

  it.effect(
    "requires explicit selection, the original grant and a verified session before refreshing",
    () =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          const first = yield* client();
          assert.strictEqual((yield* first.environmentDirectory("absent")).status, "unauthorized");
          yield* signInThroughBrowser(first, opened);
          const old = Option.getOrThrow(yield* first.sessionId);
          assert.strictEqual((yield* first.environmentDirectory(old)).status, "insufficient-scope");
          assert.deepStrictEqual(fake.refreshScopes, []);
          const current = yield* client(options);
          yield* current.verifyAccount;
          assert.strictEqual(
            (yield* current.environmentDirectory(old)).status,
            "insufficient-scope",
          );
          yield* signInThroughBrowser(current, opened);
          const id = Option.getOrThrow(yield* current.sessionId);
          const cold = yield* client(options);
          assert.strictEqual((yield* cold.environmentDirectory(id)).status, "unauthorized");
          const disabled = yield* client({ nativeChatEnabled: true });
          yield* disabled.verifyAccount;
          assert.strictEqual(
            (yield* disabled.environmentDirectory(id)).status,
            "insufficient-scope",
          );
          assert.deepStrictEqual(fake.refreshScopes, ["openid", "openid"]);
          assert.lengthOf(fake.directoryRequests, 0);
        }),
      ),
  );

  it.effect(
    "rotates once per purpose and restores all four scopes from the client's own record",
    () =>
      withHarness(({ client, fake, opened, logs }) =>
        Effect.gen(function* () {
          const first = yield* client(options);
          yield* signInThroughBrowser(first, opened);
          const id = Option.getOrThrow(yield* first.sessionId);
          assert.strictEqual(fake.authorizations[0]?.scope, ["openid", ...scopes].join(" "));
          fake.settings.directory = (response) =>
            json(response, 200, {
              ...empty,
              personal: [
                {
                  record: "valid",
                  environment: {
                    id: "30000000-0000-4000-8000-000000000003",
                    kind: "personal",
                    baseHost: "sample.personal.lazurio.io",
                    apps: ["t3code"],
                    state: "active",
                  },
                },
              ],
            });
          const narrow = (auth: AuthClientShape) =>
            Effect.all(
              [
                auth.handOver(ENVIRONMENT_ORIGIN),
                auth.networks,
                auth.nativeChatPairingToken,
                auth.environmentDirectory(id),
              ],
              { concurrency: "unbounded" },
            );
          const run = Effect.fn("run")(function* (auth: AuthClientShape) {
            const before = fake.refreshScopes.length;
            const result = yield* narrow(auth);
            assert.deepStrictEqual(result[3], { status: "read", rows: ["display-only"] });
            assert.sameMembers(fake.refreshScopes.slice(before), scopes);
            assert.isTrue(Option.getOrUndefined(yield* auth.sessionId) === id);
          });
          yield* run(first);
          const restored = yield* client(options);
          assert.strictEqual((yield* restored.chatAccount).status, "unverified");
          assert.isTrue(Option.isSome(yield* restored.verifyAccount));
          assert.strictEqual(fake.refreshScopes.at(-1), "openid");
          yield* run(restored);
          assert.deepStrictEqual(fake.directoryRequests, [true, true]);
          yield* restored.signOut;
          assert.isTrue(fake.revoked.length === 1 && fake.revoked[0] === lastRotation(fake));
          assert.isFalse(
            logs.some(
              (line) =>
                line.includes("sample.personal") ||
                fake.secrets.some((value) => line.includes(value)),
            ),
          );
        }),
      ),
  );

  it.effect(
    "distinguishes an empty read, bad data, refusals and transport failure without following or retrying",
    () =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          const auth = yield* client(options);
          yield* signInThroughBrowser(auth, opened);
          const id = Option.getOrThrow(yield* auth.sessionId);
          const read = auth.environmentDirectory(id);
          assert.deepStrictEqual(yield* read, { status: "read", rows: [] });
          for (const [status, expected] of [
            [400, "request-error"],
            [401, "unauthorized"],
            [403, "insufficient-scope"],
            [404, "request-error"],
            [503, "unavailable"],
            [500, "unavailable"],
          ] as const) {
            fake.settings.directory = (response) => json(response, status, empty);
            assert.strictEqual((yield* read).status, expected);
          }
          fake.settings.directory = (response) =>
            json(response, 200, { ...empty, unexpected: true });
          assert.strictEqual((yield* read).status, "malformed");
          fake.settings.directory = (response) => {
            response.end("{");
          };
          assert.strictEqual((yield* read).status, "malformed");
          fake.settings.directory = (response) => {
            response.writeHead(302, { location: fake.issuer + "/redirected" });
            response.end();
          };
          const requests = fake.received.length;
          assert.strictEqual((yield* read).status, "unavailable");
          assert.strictEqual(fake.received.length - requests, 2);
          fake.settings.directory = (response) => {
            response.destroy();
          };
          assert.strictEqual((yield* read).status, "unavailable");
          assert.strictEqual(fake.refreshScopes.length, 11);
          assert.deepStrictEqual(fake.directoryRequests, Array(11).fill(true));
        }),
      ),
  );

  it.effect("rejects a missing or broadened response scope, JWT scope or audience before GET", () =>
    withHarness(({ client, fake, opened }) =>
      Effect.gen(function* () {
        const auth = yield* client(options);
        yield* signInThroughBrowser(auth, opened);
        const read = auth.environmentDirectory(Option.getOrThrow(yield* auth.sessionId));
        for (const scope of [
          undefined,
          "",
          NETWORK_DIRECTORY_SCOPE,
          "openid " + directoryScope,
          directoryScope + " " + directoryScope,
        ]) {
          fake.settings.directoryGrant = { scope };
          assert.strictEqual((yield* read).status, "insufficient-scope");
          fake.settings.directoryGrant = {};
          fake.settings.directoryClaims = { scope };
          assert.strictEqual((yield* read).status, "insufficient-scope");
        }
        for (const aud of [
          undefined,
          [],
          NETWORK_DIRECTORY_SCOPE,
          [directoryScope, NETWORK_DIRECTORY_SCOPE],
          [directoryScope, directoryScope],
        ]) {
          fake.settings.directoryClaims = { aud };
          assert.strictEqual((yield* read).status, "insufficient-scope");
        }
        fake.settings.directoryClaims = {};
        fake.settings.refresh = "invalid-scope";
        assert.strictEqual((yield* read).status, "insufficient-scope");
        fake.settings.refresh = "unavailable";
        assert.strictEqual((yield* read).status, "unavailable");
        assert.lengthOf(fake.directoryRequests, 0);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect.each([
    { iss: undefined },
    { iss: "other" },
    { sub: undefined },
    { sub: "person-2" },
    { sub: " person-1" },
    { azp: undefined },
    { azp: "other-client" },
  ])("ends only the affected session on untrusted directory identity %#", (claims) =>
    withHarness(({ client, fake, opened, sessionPath }) =>
      Effect.gen(function* () {
        const auth = yield* client(options);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.directoryClaims = claims;
        const read = yield* auth.environmentDirectory(Option.getOrThrow(yield* auth.sessionId));
        assert.lengthOf(fake.directoryRequests, 0);
        const requests = fake.grants.length;
        const next = yield* Effect.result(auth.networks);
        assert.strictEqual(fake.grants.length, requests, "attempted another refresh");
        assert.isTrue(Result.isFailure(next) && isSignedOut(next.failure));
        assert.strictEqual(read.status, "unauthorized");
        assert.strictEqual((yield* auth.chatAccount).status, "signed-out");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(sessionPath));
        yield* auth.revokeLeftOver;
        assert.isTrue(fake.revoked.length === 1 && fake.revoked[0] === lastRotation(fake));
      }),
    ),
  );

  it.effect.each([
    { iat: undefined },
    { iat: 699 },
    { iat: 1001 },
    { exp: 1000 },
    { exp: 999 },
    { iat: 1000, exp: 1301 },
    { iat: 999, exp: 1300 },
    { iat: 700, exp: 1001 },
    { iat: 999.5, exp: 1200 },
    { exp: 1200.5 },
    { iat: "1000" },
    { exp: "1300" },
    { iat: null },
    { exp: null },
    { exp: Number.MAX_SAFE_INTEGER + 1 },
    { exp: undefined },
  ])("rejects directory timing but retains the verified owner's rotation %#", (claims) =>
    withHarness(({ client, fake, opened }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(Duration.seconds(1000));
        const auth = yield* client(options);
        yield* signInThroughBrowser(auth, opened);
        const id = Option.getOrThrow(yield* auth.sessionId);
        fake.settings.directoryClaims = claims;
        const read = yield* auth.environmentDirectory(id);
        assert.lengthOf(fake.directoryRequests, 0);
        assert.strictEqual(read.status, "unavailable");
        assert.isTrue(Result.isSuccess(yield* Effect.result(auth.networks)));
        assert.strictEqual((yield* auth.chatAccount).status, "verified");
        assert.isTrue(Option.getOrUndefined(yield* auth.sessionId) === id);
        assert.deepStrictEqual(fake.refreshScopes, [directoryScope, NETWORK_DIRECTORY_SCOPE]);
      }),
    ),
  );

  it.effect("accepts a 300-second directory lifetime through its last valid second", () =>
    withHarness(({ client, fake, opened }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(Duration.seconds(1000));
        const auth = yield* client(options);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.directoryClaims = { iat: 701, exp: 1001 };
        const read = yield* auth.environmentDirectory(Option.getOrThrow(yield* auth.sessionId));
        assert.deepStrictEqual(read, { status: "read", rows: [] });
        assert.deepStrictEqual(fake.directoryRequests, [true]);
        assert.isTrue(Result.isSuccess(yield* Effect.result(auth.networks)));
      }),
    ),
  );

  it.effect.each([
    { access_token: "malformed" },
    { access_token: undefined },
    { token_type: "unknown" },
  ])("keeps an untrusted rotation only for revocation across failure and restart %#", (grant) =>
    withHarness(({ client, fake, opened, sessionPath, logs }) =>
      Effect.gen(function* () {
        const auth = yield* client(options);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.directoryGrant = grant;
        fake.settings.revokeStatus = 503;
        yield* auth.environmentDirectory(Option.getOrThrow(yield* auth.sessionId));
        assert.lengthOf(fake.directoryRequests, 0);
        yield* auth.revokeLeftOver;
        const fs = yield* FileSystem.FileSystem;
        assert.isTrue(yield* fs.exists(revocationsOf(sessionPath)));
        const restarted = yield* client(options);
        assert.strictEqual(yield* restarted.state, "signedOut");
        assert.isTrue(Option.isNone(yield* restarted.account));
        assert.lengthOf(fake.revoked, 0);
        fake.settings.revokeStatus = 200;
        yield* restarted.revokeLeftOver;
        assert.isTrue(fake.revoked.length === 1 && fake.revoked[0] === lastRotation(fake));
        assert.isFalse(yield* fs.exists(revocationsOf(sessionPath)));
        assert.isFalse(logs.some((line) => fake.secrets.some((value) => line.includes(value))));
      }),
    ),
  );

  it.effect.each(["identity", "time"] as const)(
    "settles the rotation before a waiting refresh after bad %s",
    (fault) =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          const auth = yield* client(options);
          yield* signInThroughBrowser(auth, opened);
          const waiting = yield* Deferred.make<void>();
          const release = Promise.withResolvers<void>();
          fake.settings.directoryClaims = fault === "identity" ? { iss: "other" } : { exp: 301 };
          fake.settings.onRefresh = () => Deferred.doneUnsafe(waiting, Effect.void);
          fake.settings.refreshGate = release.promise;
          const read = yield* Effect.forkChild(
            auth.environmentDirectory(Option.getOrThrow(yield* auth.sessionId)),
          );
          yield* Deferred.await(waiting);
          const next = yield* Effect.forkChild(Effect.result(auth.networks), {
            startImmediately: true,
          });
          release.resolve();
          yield* Fiber.join(read);
          const result = yield* Fiber.join(next);
          assert.lengthOf(fake.directoryRequests, 0);
          if (fault === "identity") {
            assert.isTrue(Result.isFailure(result) && isSignedOut(result.failure));
            assert.lengthOf(fake.grants, 2);
          } else {
            assert.isTrue(Result.isSuccess(result));
            assert.deepStrictEqual(fake.refreshScopes, [directoryScope, NETWORK_DIRECTORY_SCOPE]);
          }
        }),
      ),
  );

  it.effect("does not revoke the new sign-in if a late invalid answer repeats its credential", () =>
    withHarness(({ client, fake, opened }) =>
      Effect.gen(function* () {
        const auth = yield* client(options);
        yield* signInThroughBrowser(auth, opened);
        const waiting = yield* Deferred.make<void>();
        const release = Promise.withResolvers<void>();
        fake.settings.directoryClaims = { azp: "other" };
        fake.settings.onRefresh = () => Deferred.doneUnsafe(waiting, Effect.void);
        fake.settings.refreshGate = release.promise;
        const pending = yield* Effect.forkChild(
          auth.environmentDirectory(Option.getOrThrow(yield* auth.sessionId)),
        );
        yield* Deferred.await(waiting);
        yield* signInThroughBrowser(auth, opened);
        fake.settings.directoryGrant = { refresh_token: lastRotation(fake) };
        release.resolve();
        assert.strictEqual((yield* Fiber.join(pending)).status, "unauthorized");
        yield* auth.revokeLeftOver;
        assert.lengthOf(fake.revoked, 0);
        assert.lengthOf(fake.directoryRequests, 0);
        assert.isTrue(Result.isSuccess(yield* Effect.result(auth.networks)));
      }),
    ),
  );

  it.effect("never refreshes while sign-out is sealing the revocation", () =>
    withHarness(({ client, opened }) =>
      Effect.gen(function* () {
        const sealing = yield* Deferred.make<void>();
        const store = fakeKeystore();
        const auth = yield* client({
          ...options,
          keystore: {
            ...store,
            seal: (text) => {
              if (text.includes('"refreshTokens"')) Deferred.doneUnsafe(sealing, Effect.void);
              return store.seal(text);
            },
          },
        });
        yield* signInThroughBrowser(auth, opened);
        const id = Option.getOrThrow(yield* auth.sessionId);
        const ending = yield* Effect.forkChild(auth.signOut);
        yield* Deferred.await(sealing);
        let attempted = false;
        const result = yield* auth.environmentDirectory(id).pipe(
          Effect.provideService(FetchHttpClient.Fetch, async () => {
            attempted = true;
            throw new Error("unexpected request during sign-out");
          }),
        );
        yield* Fiber.join(ending);
        assert.isFalse(attempted);
        assert.strictEqual(result.status, "unauthorized");
      }),
    ),
  );

  const stages = ["refresh", "refused refresh", "wrong owner", "expired", "GET", "body"] as const;
  for (const replacement of ["signed out", "another account", "same account"] as const) {
    it.effect.each(stages)(
      "discards a late %s and queued work after replacement: " + replacement,
      (stage) =>
        withHarness(({ client, fake, opened }) =>
          Effect.gen(function* () {
            const auth = yield* client(options);
            yield* signInThroughBrowser(auth, opened);
            const id = Option.getOrThrow(yield* auth.sessionId);
            const read = auth.environmentDirectory(id);
            const waiting = yield* Deferred.make<void>();
            const release = Promise.withResolvers<void>();
            const refreshing = stage !== "GET" && stage !== "body";
            if (stage === "wrong owner") fake.settings.directoryClaims = { sub: "other" };
            if (stage === "expired") fake.settings.directoryClaims = { exp: 0 };
            if (refreshing) {
              fake.settings.onRefresh = () => Deferred.doneUnsafe(waiting, Effect.void);
              fake.settings.refreshGate = release.promise;
              fake.settings.refuseAfterGate = stage === "refused refresh";
            } else {
              fake.settings.directory = async (response) => {
                if (stage === "body") response.write("{");
                Deferred.doneUnsafe(waiting, Effect.void);
                await release.promise;
                if (stage === "body") response.end(JSON.stringify(empty).slice(1));
                else json(response, 200, empty);
              };
            }
            const original = lastRotation(fake);
            const pending = yield* Effect.forkChild(read);
            yield* Deferred.await(waiting);
            const rotated = lastRotation(fake);
            const queued = refreshing
              ? yield* Effect.forkChild(read, { startImmediately: true })
              : undefined;
            if (replacement === "signed out") yield* auth.signOut;
            else {
              if (replacement === "another account")
                fake.settings.idTokenNames = { sub: "person-2" };
              yield* signInThroughBrowser(auth, opened);
            }
            const next = Option.getOrUndefined(yield* auth.sessionId);
            assert.isTrue(next !== id);
            release.resolve();
            assert.strictEqual((yield* Fiber.join(pending)).status, "unauthorized");
            if (queued) assert.strictEqual((yield* Fiber.join(queued)).status, "unauthorized");
            assert.strictEqual((yield* read).status, "unauthorized");
            assert.deepStrictEqual(fake.refreshScopes, [directoryScope]);
            assert.lengthOf(fake.directoryRequests, refreshing ? 0 : 1);
            assert.isTrue(Option.getOrUndefined(yield* auth.sessionId) === next);
            if (refreshing && stage !== "refused refresh") {
              yield* auth.revokeLeftOver;
              assert.lengthOf(fake.revoked, replacement === "signed out" ? 2 : 1);
              assert.isTrue(
                original !== undefined &&
                  fake.revoked.includes(original) === (replacement === "signed out"),
              );
              assert.isTrue(rotated !== undefined && fake.revoked.includes(rotated));
              fake.settings.directoryClaims = {};
            }
            if (replacement === "signed out") assert.strictEqual(yield* auth.state, "signedOut");
            else {
              fake.settings.refuseAfterGate = false;
              assert.isTrue(
                next !== undefined && (yield* auth.environmentDirectory(next)).status === "read",
              );
              assert.lengthOf(fake.directoryRequests, refreshing ? 1 : 2);
              assert.isTrue(Result.isSuccess(yield* Effect.result(auth.networks)));
            }
          }),
        ),
    );
  }
});

describe("AuthClient.networks", () => {
  const NETWORK = {
    tailnet: "example-org",
    controlUrl: "https://headscale.example-org.lazurio.io",
    organizations: [{ id: "4b6a8c1e-0000-4000-8000-000000000001" }],
  };

  // A personal network: no Organization, the base host of the person's Personal Environment.
  const PERSONAL = {
    tailnet: "personal-net",
    controlUrl: "https://headscale.personal.lazurio.io",
    domains: ["ada.personal.lazurio.io"],
  };

  it.effect("takes a personal network beside the Organizations' ones, or alone", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        fake.settings.networksBody = {
          schema: "lazurio.network-directory.v1",
          networks: [{ ...NETWORK, domains: ["example-org.lazurio.io"] }],
          personalNetworks: [PERSONAL],
        };
        const both = yield* auth.networks;
        assert.deepStrictEqual(both, [
          {
            tailnet: NETWORK.tailnet,
            controlUrl: NETWORK.controlUrl,
            domains: ["example-org.lazurio.io"],
          },
          // Marked personal, so it is never routed by its control server's suffix.
          { ...PERSONAL, personal: true },
        ]);
        // As TailnetDirectory takes them: both join, each routed by its own suffix.
        const directory = yield* TailnetDirectory.fromText(textOf(both), "Desktop-1");
        assert.deepStrictEqual(directory.refused, []);
        assert.deepStrictEqual(
          directory.tailnets.map(({ tailnet, domains }) => [tailnet, domains]),
          [
            ["example-org", ["example-org.lazurio.io"]],
            ["personal-net", ["ada.personal.lazurio.io"]],
          ],
        );
        // A person outside every Organization, with only a Personal Environment.
        fake.settings.networksBody = {
          schema: "lazurio.network-directory.v1",
          networks: [],
          personalNetworks: [PERSONAL],
        };
        assert.deepStrictEqual(yield* auth.networks, [{ ...PERSONAL, personal: true }]);
      }),
    ),
  );

  it.effect("never routes a personal network without suffixes or with a taken name", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        // Without domains: NetworkDirectory leaves it out (a personal network is never routed by
        // its control server's suffix) and uses the others.
        fake.settings.networksBody = {
          schema: "lazurio.network-directory.v1",
          networks: [],
          personalNetworks: [{ tailnet: PERSONAL.tailnet, controlUrl: PERSONAL.controlUrl }],
        };
        assert.deepStrictEqual(routed(yield* auth.networks).skipped, ["personal-net"]);
        // The name of an Organization's network: TailnetDirectory refuses the second entry, so
        // the list is not taken (NetworkDirectory.follow).
        fake.settings.networksBody = {
          schema: "lazurio.network-directory.v1",
          networks: [{ ...NETWORK, domains: ["example-org.lazurio.io"] }],
          personalNetworks: [{ ...PERSONAL, tailnet: NETWORK.tailnet }],
        };
        const directory = yield* TailnetDirectory.fromText(
          textOf(yield* auth.networks),
          "Desktop-1",
        );
        assert.deepStrictEqual(
          directory.refused.map((entry) => entry.reason),
          ["an earlier entry has the same name"],
        );
      }),
    ),
  );

  it.effect("reads the person's networks with a token of exactly lazurio-network-directory", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        fake.settings.networksBody = {
          schema: "lazurio.network-directory.v1",
          networks: [NETWORK],
        };
        const networks = yield* auth.networks;
        assert.deepStrictEqual(networks, [
          { tailnet: NETWORK.tailnet, controlUrl: NETWORK.controlUrl },
        ]);
        assert.deepStrictEqual(fake.refreshScopes, [NETWORK_DIRECTORY_SCOPE]);
        assert.strictEqual(fake.networksRequests.length, 1);
        const sent = fake.networksRequests[0];
        // The read's check 1: a GET with no cookie, no browser origin and no query.
        assert.deepStrictEqual(
          [sent?.method, sent?.cookie, sent?.origin, sent?.search],
          ["GET", undefined, undefined, ""],
        );
        const token = (sent?.authorization ?? "").replace(/^Bearer /u, "");
        assert.deepStrictEqual(fake.accessTokens.get(token), {
          scope: NETWORK_DIRECTORY_SCOPE,
          audiences: [NETWORK_DIRECTORY_SCOPE],
        });
        // The device hand-over still refreshes for exactly its own scope after this sign-in.
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        assert.deepStrictEqual(fake.refreshScopes, [NETWORK_DIRECTORY_SCOPE, DEVICE_ENTRY_SCOPE]);
        const handOverToken = (fake.handOvers[0]?.authorization ?? "").replace(/^Bearer /u, "");
        assert.deepStrictEqual(fake.accessTokens.get(handOverToken), {
          scope: DEVICE_ENTRY_SCOPE,
          audiences: [DEVICE_ENTRY_SCOPE],
        });
      }),
    ),
  );

  it.effect("maps Lazurio Auth's refusals and an answer of another shape to typed errors", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const reasons: Array<string> = [];
        for (const [status, body] of [
          [503, { error: "network_directory_unavailable" }],
          [503, { error: "network_directory_inconsistent" }],
          [404, { error: "not_found" }],
          [200, { schema: "lazurio.network-directory.v2", networks: [] }],
          [200, { schema: "lazurio.network-directory.v1" }],
        ] as const) {
          fake.settings.networksStatus = status;
          fake.settings.networksBody = body;
          const error = yield* Effect.flip(auth.networks);
          reasons.push(isNetworkDirectoryError(error) ? error.reason : error._tag);
        }
        assert.deepStrictEqual(reasons, [
          "unavailable",
          "inconsistent",
          "unexpected",
          "unexpected",
          "unexpected",
        ]);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect("leaves openid beside the scope to Auth, which refuses it with 401", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ scopes: [NETWORK_DIRECTORY_SCOPE] });
        yield* signInThroughBrowser(auth, opened);
        fake.settings.scopedRefresh = "keeps-openid";
        const error = yield* Effect.flip(auth.networks);
        assert.deepStrictEqual(
          isNetworkDirectoryError(error) ? [error.reason, error.status] : [error._tag],
          ["unauthorized", 401],
        );
        assert.strictEqual(fake.networksRequests.length, 1);
        assert.strictEqual(yield* auth.state, "signedIn");
      }),
    ),
  );

  it.effect("sends no token with another audience or without the scope", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        const reasons: Array<string> = [];
        for (const mode of ["two-audiences", "drops-scope", "keeps-openid"] as const) {
          fake.settings.scopedRefresh = mode;
          const error = yield* Effect.flip(auth.networks);
          reasons.push(isNetworkDirectoryError(error) ? error.reason : error._tag);
        }
        assert.deepStrictEqual(reasons, Array(3).fill("scope-not-granted"));
        assert.deepStrictEqual(fake.networksRequests, []);
      }),
    ),
  );

  it.effect("reads after a new sign-in once a session from before the directory lacks it", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        // The previous version signed in for the device scope only and sealed that session.
        const before = yield* client({ scopes: [DEVICE_ENTRY_SCOPE] });
        yield* signInThroughBrowser(before, opened);
        // This version opens the same session at its start.
        const after = yield* client();
        assert.strictEqual(yield* after.state, "signedIn");
        const error = yield* Effect.flip(after.networks);
        assert.strictEqual(
          isNetworkDirectoryError(error) ? error.reason : error._tag,
          "scope-not-granted",
        );
        assert.deepStrictEqual(fake.networksRequests, []);
        // A new sign-in while signed in asks for both scopes and the read then works.
        yield* signInThroughBrowser(after, opened);
        assert.strictEqual(
          fake.authorizations.at(-1)?.scope,
          `openid ${DEVICE_ENTRY_SCOPE} ${NETWORK_DIRECTORY_SCOPE}`,
        );
        fake.settings.networksBody = {
          schema: "lazurio.network-directory.v1",
          networks: [NETWORK],
        };
        assert.strictEqual((yield* after.networks).length, 1);
      }),
    ),
  );

  it.effect("needs a sign-in that granted the scope lazurio-network-directory", () =>
    withHarness(({ fake, opened, client }) =>
      Effect.gen(function* () {
        const auth = yield* client({ scopes: [DEVICE_ENTRY_SCOPE] });
        yield* signInThroughBrowser(auth, opened);
        const error = yield* Effect.flip(auth.networks);
        assert.strictEqual(
          isNetworkDirectoryError(error) ? error.reason : error._tag,
          "scope-not-granted",
        );
        assert.deepStrictEqual(fake.refreshScopes, []);
        assert.deepStrictEqual(fake.networksRequests, []);
      }),
    ),
  );

  it.effect("needs a sign-in", () =>
    withHarness(({ client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        assert.isTrue(isSignedOut(yield* Effect.flip(auth.networks)));
      }),
    ),
  );
});

describe("AuthClient's secrets", () => {
  it.effect("never reach a log or an error's message", () =>
    withHarness(({ fake, opened, logs, client }) =>
      Effect.gen(function* () {
        const auth = yield* client();
        yield* signInThroughBrowser(auth, opened);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        yield* auth.handOver(ENVIRONMENT_ORIGIN);
        const messages: Array<string> = [];
        fake.settings.handOverStatus = 409;
        messages.push((yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN))).message);
        yield* auth.signOut;
        yield* signInThroughBrowser(auth, opened);
        fake.settings.refresh = "reject";
        const refused = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
        messages.push(refused.message, String(refused), JSON.stringify(refused));

        assert.isAbove(logs.length, 0);
        assert.isAbove(fake.secrets.length, 6);
        const written = [...logs, ...messages].join("\n");
        for (const secret of fake.secrets) assert.notInclude(written, secret);
        assert.notInclude(written, HAND_OVER);
      }),
    ),
  );
});

// Every case of Lazurio Auth's table for the network directory (Auth's docs/network-directory-read.md
// and workspace/network-directory-cases.json), when LAZURIO_AUTH_NETWORK_DIRECTORY_CASES names a
// copy of it: the table lives in Auth's own repository and is not copied here.
const CASES_PATH = process.env["LAZURIO_AUTH_NETWORK_DIRECTORY_CASES"];

interface ContractNetwork {
  readonly tailnet: string;
  readonly controlUrl: string;
  readonly domains?: ReadonlyArray<string>;
}

interface ContractRead {
  readonly id: string;
  readonly expected: { readonly status: number; readonly body?: unknown };
}

const contractReads = Effect.gen(function* () {
  if (CASES_PATH === undefined) return [];
  const text = yield* (yield* FileSystem.FileSystem).readFileString(CASES_PATH);
  return (JSON.parse(text) as { reads: ReadonlyArray<ContractRead> }).reads;
});

// What the app makes of each refusal: Auth's 401, its two 503s by their code, and anything else.
const contractReason = (status: number, body: unknown): string => {
  if (status === 401) return "unauthorized";
  if (status === 503) {
    const code = (body as { error?: string } | undefined)?.error;
    return code === "network_directory_inconsistent" ? "inconsistent" : "unavailable";
  }
  return "unexpected";
};

describe.skipIf(CASES_PATH === undefined)(
  "AuthClient.networks against Auth's table of cases",
  () => {
    it.effect("takes each case's answer as the contract asks", () =>
      withHarness(({ fake, opened, client }) =>
        Effect.gen(function* () {
          const auth = yield* client();
          yield* signInThroughBrowser(auth, opened);
          const reads = yield* contractReads;
          const byControlServerCases: Array<string> = [];
          assert.isAbove(reads.length, 0);
          for (const read of reads) {
            fake.settings.networksStatus = read.expected.status;
            fake.settings.networksBody = read.expected.body;
            const outcome = yield* Effect.result(auth.networks);
            if (read.expected.status !== 200) {
              const error = Result.isFailure(outcome) ? outcome.failure : undefined;
              const got: ReadonlyArray<unknown> = isNetworkDirectoryError(error)
                ? [error.reason, error.status]
                : [error];
              assert.deepStrictEqual(
                got,
                [contractReason(read.expected.status, read.expected.body), read.expected.status],
                read.id,
              );
              continue;
            }
            assert.isTrue(Result.isSuccess(outcome), read.id);
            if (!Result.isSuccess(outcome)) continue;
            // The Organizations' networks and the personal ones, as the app joins them.
            const body = read.expected.body as {
              networks: Array<ContractNetwork>;
              personalNetworks?: Array<ContractNetwork>;
            };
            const answered = [...body.networks, ...(body.personalNetworks ?? [])];
            // An Organization's network answered without its zones is routed by the one suffix of
            // its control server (the contract's Required consumer proof) and keeps none out.
            const zoneless = (network: ContractNetwork) =>
              network.domains === undefined || network.domains.length === 0;
            assert.deepStrictEqual(
              unroutable(outcome.success),
              answered.filter(zoneless).map((network) => network.tailnet),
              read.id,
            );
            const routes = routed(outcome.success);
            assert.deepStrictEqual(routes.skipped, [], read.id);
            if (routes.byControlServer.length > 0) byControlServerCases.push(read.id);
            // The whole list, each network joined at its own control server and routed by the
            // domains it answers, or by its control server's suffix.
            const directory = yield* TailnetDirectory.fromText(
              textOf(routes.networks),
              "Desktop-1",
            );
            assert.deepStrictEqual(directory.refused, [], read.id);
            assert.deepStrictEqual(
              [...directory.tailnets]
                .map(({ tailnet, controlUrl, domains }) => ({ tailnet, controlUrl, domains }))
                .sort((a, b) => a.tailnet.localeCompare(b.tailnet)),
              answered
                .map(({ tailnet, controlUrl, domains }) => ({
                  tailnet,
                  controlUrl,
                  domains:
                    domains === undefined || domains.length === 0
                      ? [TailnetDirectory.controlServerSuffix(controlUrl)]
                      : domains,
                }))
                .sort((a, b) => a.tailnet.localeCompare(b.tailnet)),
              read.id,
            );
          }
          // The table's cases of a network with an Organization of unknown zone: routed by its
          // control server's suffix, beside the others.
          assert.deepStrictEqual(byControlServerCases, [
            "a-network-with-an-organization-of-unknown-zone-answers-without-domains",
            "a-network-whose-zones-are-known-answers-them-beside-one-without",
          ]);
          // One GET each, with the bearer of exactly the directory's scope.
          assert.strictEqual(fake.networksRequests.length, reads.length);
        }),
      ),
    );
  },
);

describe("AuthClient native Chat pairing scope (feature-flagged)", () => {
  it.effect(
    "keeps the default authorization URL byte-for-byte identical when nativeChatEnabled is omitted or false",
    () =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          // 1. Default (nativeChatEnabled omitted)
          const defaultClient = yield* client();
          const defaultSignIn = yield* Effect.forkChild(defaultClient.signIn);
          const defaultAddress = yield* Queue.take(opened);
          const defaultUrl = new URL(defaultAddress);

          // Construct the exact byte-for-byte legacy authorization URL using the same per-flow
          // random parameters (redirect_uri, state, nonce, code_challenge).
          const expectedLegacy = new URL(`${fake.issuer}/protocol/auth`);
          expectedLegacy.searchParams.set("response_type", "code");
          expectedLegacy.searchParams.set("client_id", CLIENT_ID);
          expectedLegacy.searchParams.set(
            "redirect_uri",
            defaultUrl.searchParams.get("redirect_uri") ?? "",
          );
          expectedLegacy.searchParams.set(
            "scope",
            `openid ${DEVICE_ENTRY_SCOPE} ${NETWORK_DIRECTORY_SCOPE}`,
          );
          expectedLegacy.searchParams.set("state", defaultUrl.searchParams.get("state") ?? "");
          expectedLegacy.searchParams.set("nonce", defaultUrl.searchParams.get("nonce") ?? "");
          expectedLegacy.searchParams.set(
            "code_challenge",
            defaultUrl.searchParams.get("code_challenge") ?? "",
          );
          expectedLegacy.searchParams.set("code_challenge_method", "S256");

          assert.strictEqual(defaultAddress, expectedLegacy.toString());
          assert.notInclude(defaultAddress, NATIVE_CHAT_PAIRING_SCOPE);
          yield* browse(defaultAddress);
          yield* Fiber.join(defaultSignIn);

          // Even signed in, nativeChatPairingToken fails closed with scope-not-granted without
          // hitting the token endpoint and without signing the user out.
          const refreshesBefore = fake.refreshScopes.length;
          const disabledErr = yield* Effect.flip(defaultClient.nativeChatPairingToken);
          assert.isTrue(isNativeChatPairingAuthError(disabledErr));
          if (isNativeChatPairingAuthError(disabledErr)) {
            assert.strictEqual(disabledErr.reason, "scope-not-granted");
          }
          assert.strictEqual(fake.refreshScopes.length, refreshesBefore);
          assert.strictEqual(yield* defaultClient.state, "signedIn");

          // 2. Explicit nativeChatEnabled: false produces the exact same parameter set and scope.
          yield* defaultClient.signOut;
          const explicitOffClient = yield* client({ nativeChatEnabled: false });
          const offSignIn = yield* Effect.forkChild(explicitOffClient.signIn);
          const offAddress = yield* Queue.take(opened);
          const offUrl = new URL(offAddress);
          assert.strictEqual(
            offUrl.searchParams.get("scope"),
            `openid ${DEVICE_ENTRY_SCOPE} ${NETWORK_DIRECTORY_SCOPE}`,
          );
          assert.deepStrictEqual(
            [...offUrl.searchParams.keys()],
            [
              "response_type",
              "client_id",
              "redirect_uri",
              "scope",
              "state",
              "nonce",
              "code_challenge",
              "code_challenge_method",
            ],
          );
          assert.notInclude(offAddress, NATIVE_CHAT_PAIRING_SCOPE);
          yield* browse(offAddress);
          yield* Fiber.join(offSignIn);
        }),
      ),
  );

  it.effect(
    "requests lazurio-native-chat-pairing only when nativeChatEnabled is true, issues single-scope/single-audience tokens, and keeps secrets out of logs",
    () =>
      withHarness(({ client, fake, opened, logs }) =>
        Effect.gen(function* () {
          const flagged = yield* client({ nativeChatEnabled: true });
          // Compile-time check: AuthClientShape directly satisfies NativeChatPairingAuth.
          const asPairingAuth: NativeChatPairingAuth = flagged;
          assert.isTrue(Option.isNone(yield* asPairingAuth.sessionId));

          // Signed-out call returns SignedOutError.
          const signedOutErr = yield* Effect.flip(asPairingAuth.nativeChatPairingToken);
          assert.isTrue(isSignedOut(signedOutErr));

          const signInFiber = yield* Effect.forkChild(flagged.signIn);
          const authorizeAddress = yield* Queue.take(opened);
          const authorizeUrl = new URL(authorizeAddress);
          assert.strictEqual(
            authorizeUrl.searchParams.get("scope"),
            `openid ${DEVICE_ENTRY_SCOPE} ${NETWORK_DIRECTORY_SCOPE} ${NATIVE_CHAT_PAIRING_SCOPE}`,
          );
          yield* browse(authorizeAddress);
          yield* Fiber.join(signInFiber);

          const sessionId1 = yield* asPairingAuth.sessionId;
          assert.isTrue(Option.isSome(sessionId1));

          const pairingToken = yield* asPairingAuth.nativeChatPairingToken;
          assert.strictEqual(
            fake.refreshScopes[fake.refreshScopes.length - 1],
            NATIVE_CHAT_PAIRING_SCOPE,
          );
          const rawToken = Redacted.value(pairingToken);
          assert.isTrue(rawToken.length > 10);
          const issued = fake.accessTokens.get(rawToken);
          assert.deepStrictEqual(issued, {
            scope: NATIVE_CHAT_PAIRING_SCOPE,
            audiences: [NATIVE_CHAT_PAIRING_SCOPE],
          });
          // Refresh token rotation preserves the Auth sign-in sessionId.
          assert.deepStrictEqual(yield* asPairingAuth.sessionId, sessionId1);

          // Raw pairing token must never appear in any log entry.
          for (const line of logs) {
            assert.notInclude(line, rawToken);
          }

          // Broadened scope (even with single aud) or multiple audiences are refused fail-closed.
          for (const badMode of [
            "keeps-openid",
            "adds-openid",
            "two-audiences",
            "drops-scope",
          ] as const) {
            fake.settings.scopedRefresh = badMode;
            const broadenedErr = yield* Effect.flip(asPairingAuth.nativeChatPairingToken);
            assert.isTrue(
              isNativeChatPairingAuthError(broadenedErr),
              `expected failure for ${badMode}`,
            );
            if (isNativeChatPairingAuthError(broadenedErr)) {
              assert.strictEqual(broadenedErr.reason, "scope-not-granted", `mode ${badMode}`);
            }
          }
          fake.settings.scopedRefresh = "exact";

          // Restart preserves sessionId; new sign-in after sign-out generates a distinct sessionId.
          const restarted = yield* client({ nativeChatEnabled: true });
          assert.deepStrictEqual(yield* restarted.sessionId, sessionId1);
          yield* restarted.signOut;
          assert.isTrue(Option.isNone(yield* restarted.sessionId));

          yield* signInThroughBrowser(restarted, opened);
          const sessionId2 = yield* restarted.sessionId;
          assert.isTrue(Option.isSome(sessionId2));
          if (Option.isSome(sessionId1) && Option.isSome(sessionId2)) {
            assert.notStrictEqual(sessionId2.value, sessionId1.value);
          }
        }),
      ),
  );

  it.effect(
    "returns scope-not-granted without signing out for pre-existing sessions without the scope, invalid_scope responses, or disabled flag",
    () =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          // 1. Pre-existing session signed in WITHOUT nativeChatEnabled (no pairing scope).
          const legacyClient = yield* client();
          yield* signInThroughBrowser(legacyClient, opened);
          const legacySessionId = yield* legacyClient.sessionId;
          assert.isTrue(Option.isSome(legacySessionId));

          // Restart with nativeChatEnabled: true on that pre-existing session.
          const upgradedClient = yield* client({ nativeChatEnabled: true });
          assert.strictEqual(yield* upgradedClient.state, "signedIn");
          assert.deepStrictEqual(yield* upgradedClient.sessionId, legacySessionId);
          const refreshesBefore = fake.refreshScopes.length;

          const missingScopeErr = yield* Effect.flip(upgradedClient.nativeChatPairingToken);
          assert.isTrue(isNativeChatPairingAuthError(missingScopeErr));
          if (isNativeChatPairingAuthError(missingScopeErr)) {
            assert.strictEqual(missingScopeErr.reason, "scope-not-granted");
          }
          // Zero token-endpoint call, no sign-out, and existing handOver keeps working.
          assert.strictEqual(fake.refreshScopes.length, refreshesBefore);
          assert.strictEqual(yield* upgradedClient.state, "signedIn");
          const handOver = yield* upgradedClient.handOver(ENVIRONMENT_ORIGIN);
          assert.isTrue(Redacted.value(handOver.handOver).length > 0);

          // 2. Fresh sign-in with nativeChatEnabled: true, then issuer answers 400 invalid_scope
          // on refresh -> returns scope-not-granted WITHOUT signing out or revoking the session.
          yield* upgradedClient.signOut;
          yield* signInThroughBrowser(upgradedClient, opened);
          fake.settings.refresh = "invalid-scope";
          const invalidScopeErr = yield* Effect.flip(upgradedClient.nativeChatPairingToken);
          assert.isTrue(isNativeChatPairingAuthError(invalidScopeErr));
          if (isNativeChatPairingAuthError(invalidScopeErr)) {
            assert.strictEqual(invalidScopeErr.reason, "scope-not-granted");
          }
          assert.strictEqual(yield* upgradedClient.state, "signedIn");

          // Primary session remains intact when issuer answers normally again.
          fake.settings.refresh = "ok";
          const okToken = yield* upgradedClient.nativeChatPairingToken;
          assert.isTrue(Redacted.value(okToken).length > 0);

          // 3. Turning the flag back OFF refuses pairing tokens on that same persisted session.
          const disabledAgain = yield* client({ nativeChatEnabled: false });
          assert.strictEqual(yield* disabledAgain.state, "signedIn");
          const refreshesBeforeOff = fake.refreshScopes.length;
          const offErr = yield* Effect.flip(disabledAgain.nativeChatPairingToken);
          assert.isTrue(isNativeChatPairingAuthError(offErr));
          if (isNativeChatPairingAuthError(offErr)) {
            assert.strictEqual(offErr.reason, "scope-not-granted");
          }
          assert.strictEqual(fake.refreshScopes.length, refreshesBeforeOff);

          // 4. Outage (503) surfaces AuthUnreachableError without signing out; invalid_grant signs out.
          fake.settings.refresh = "unavailable";
          const unreachableErr = yield* Effect.flip(upgradedClient.nativeChatPairingToken);
          assert.isTrue(isUnreachable(unreachableErr));
          assert.strictEqual(yield* upgradedClient.state, "signedIn");

          fake.settings.refresh = "reject";
          const revokedErr = yield* Effect.flip(upgradedClient.nativeChatPairingToken);
          assert.isTrue(isSignedOut(revokedErr));
          assert.strictEqual(yield* upgradedClient.state, "signedOut");
          assert.isTrue(Option.isNone(yield* upgradedClient.sessionId));
        }),
      ),
  );

  it.effect(
    "upgrades a legacy sealed SessionRecord without sessionId on open and persists the synthesized id",
    () =>
      withHarness(({ client, fake, opened, sessionPath }) =>
        Effect.gen(function* () {
          // Sign in to obtain a real refresh token in FakeAuth, then overwrite the sealed file
          // with a legacy pre-Kolo-5 record omitting `sessionId`.
          const initial = yield* client();
          yield* signInThroughBrowser(initial, opened);

          const fs = yield* FileSystem.FileSystem;
          const keystore = fakeKeystore();
          const currentSealed = yield* fs.readFile(sessionPath);
          const decoded = JSON.parse(keystore.open(currentSealed)) as Record<string, unknown>;
          delete decoded.sessionId;
          yield* fs.writeFile(sessionPath, keystore.seal(JSON.stringify(decoded)), { mode: 0o600 });

          // Opening on restart synthesizes a non-empty sessionId and persists it for future restarts.
          const firstRestart = yield* client({ nativeChatEnabled: true });
          assert.strictEqual(yield* firstRestart.state, "signedIn");
          const synthesized = yield* firstRestart.sessionId;
          assert.isTrue(Option.isSome(synthesized));
          if (Option.isSome(synthesized)) {
            assert.isTrue(synthesized.value.length > 0);
          }

          const secondRestart = yield* client({ nativeChatEnabled: true });
          assert.deepStrictEqual(yield* secondRestart.sessionId, synthesized);

          // Legacy session has no pairing scope -> scope-not-granted without signing out.
          const err = yield* Effect.flip(secondRestart.nativeChatPairingToken);
          assert.isTrue(isNativeChatPairingAuthError(err));
          if (isNativeChatPairingAuthError(err)) {
            assert.strictEqual(err.reason, "scope-not-granted");
          }
          assert.strictEqual(yield* secondRestart.state, "signedIn");
          // Existing hand-over still works with the upgraded legacy record.
          const handOver = yield* secondRestart.handOver(ENVIRONMENT_ORIGIN);
          assert.isTrue(Redacted.value(handOver.handOver).length > 0);
          assert.strictEqual(fake.handOvers.length, 1);
        }),
      ),
  );
});

describe("Chat catalog across Auth sessions in one profile", () => {
  const view = {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "work",
    apps: ["launchpad", "t3code"],
    baseHost: "work.example.lazurio.io",
    state: "active",
  };
  it.effect.each([
    { first: "A", second: "B" },
    { first: "B", second: "A" },
  ])(
    "separates $first from $second at the same id and origin, including restart",
    ({ first, second }) =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          const auth = yield* client();
          fake.settings.idTokenNames = { sub: first, name: first };
          yield* signInThroughBrowser(auth, opened);
          const previous = yield* auth.sessionId;
          const catalog = yield* ChatCatalogSession.make(auth.sessionId);
          yield* catalog.read(Effect.succeed([view]));
          const origin = Option.getOrThrow(catalog.current().launchpadOf(view.id));
          yield* catalog.readNames(origin, () =>
            Promise.resolve(
              Response.json({
                schema: "lazurio.shell.v1",
                current: view.id,
                environments: [{ id: view.id, name: "Old label" }],
              }),
            ),
          );
          assert.strictEqual(catalog.listAvailable()[0]?.name, "Old label");

          yield* auth.networks;
          fake.settings.refresh = "unavailable";
          assert.isTrue(isUnreachable(yield* Effect.flip(auth.networks)));
          assert.deepStrictEqual(yield* auth.sessionId, previous);
          assert.isFalse(yield* catalog.sync);
          assert.strictEqual(catalog.listAvailable()[0]?.name, "Old label");
          fake.settings.refresh = "ok";

          yield* auth.signOut;
          assert.isTrue(yield* catalog.sync);
          assert.deepStrictEqual(catalog.listAvailable(), []);
          assert.strictEqual(yield* (yield* client()).state, "signedOut");
          fake.settings.idTokenNames = { sub: second, name: second };
          yield* signInThroughBrowser(auth, opened);
          assert.isTrue(yield* catalog.sync);
          assert.deepStrictEqual(catalog.listAvailable(), []);
          yield* catalog.read(Effect.succeed([view]));
          assert.strictEqual(catalog.listAvailable()[0]?.name, "Work");
          const reopened = yield* client();
          assert.deepStrictEqual(yield* reopened.accountName, Option.some(second));
          assert.deepStrictEqual(yield* reopened.sessionId, yield* auth.sessionId);
          const fresh = yield* ChatCatalogSession.make(reopened.sessionId);
          assert.deepStrictEqual(fresh.listAvailable(), []);
          yield* fresh.read(Effect.succeed([view]));
          assert.deepStrictEqual(fresh.listAvailable(), catalog.listAvailable());
        }),
      ),
  );
});

describe("Verified (issuer, sub) in sealed SessionRecord and cold-start verification (K1.1)", () => {
  it.effect("opens only B after a restart and live verification of B's sealed session", () =>
    withHarness(({ client, fake, opened }) =>
      Effect.gen(function* () {
        const partitions: Array<string> = [];
        const start = Effect.gen(function* () {
          const auth = yield* client({ nativeChatEnabled: true });
          const lifecycle = yield* ChatAccountLifecycle.make({
            currentAccount: auth.chatAccount,
            initialSnapshot: yield* auth.chatAccount,
            initialWanted: true,
            catalog: yield* ChatCatalogSession.make(auth.sessionId),
            openSession: (partition) =>
              Effect.sync(() => {
                partitions.push(partition);
                return Option.some({ partition });
              }),
            relay: { setActiveSession: () => {}, closeAllPorts: () => {} },
            switcher: Option.none(),
            windowControls: () => Option.none(),
          });
          const reconcile = Effect.flatMap(auth.chatAccount, lifecycle.reconcile);
          yield* reconcile;
          return { auth, lifecycle, reconcile };
        });
        const a = chatPartitionFor({ issuer: fake.issuer, subject: "person-a" });
        const b = chatPartitionFor({ issuer: fake.issuer, subject: "person-b" });
        assert.notStrictEqual(a, b);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { auth, lifecycle, reconcile } = yield* start;
            fake.settings.idTokenNames = { sub: "person-a" };
            yield* signInThroughBrowser(auth, opened);
            yield* reconcile;
            yield* lifecycle.signOut;
            yield* auth.signOut;
            yield* reconcile;
            fake.settings.idTokenNames = { sub: "person-b" };
            yield* signInThroughBrowser(auth, opened);
            yield* reconcile;
            assert.deepStrictEqual(partitions, [a, b]);
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const { auth, lifecycle, reconcile } = yield* start;
            fake.settings.refresh = "unavailable";
            assert.isTrue(isUnreachable(yield* Effect.flip(auth.verifyAccount)));
            yield* reconcile;
            assert.isFalse(yield* lifecycle.requestChat(true));
            assert.deepStrictEqual(partitions, [a, b]);
            fake.settings.refresh = "ok";
            yield* auth.verifyAccount;
            yield* reconcile;
            assert.deepStrictEqual(partitions, [a, b, b]);
            assert.deepStrictEqual(yield* lifecycle.activePartition, Option.some(b));
          }),
        );
      }),
    ),
  );

  it.effect(
    "stores exact untrimmed sub in sealed SessionRecord, requires live cold-start verification before exposing account, preserves verified state on normal rotation/transient outage, and drops delayed verification after sign-out or account switch",
    () =>
      withHarness(({ client, fake, opened, sessionPath }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;

          // 1. Fresh sign-in with untrimmed subject `"abc "` (OIDC Core §14: exact, never trimmed).
          fake.settings.idTokenNames = { sub: "abc ", name: "Alice" };
          const first = yield* client({ nativeChatEnabled: true });
          yield* signInThroughBrowser(first, opened);
          assert.deepStrictEqual(
            yield* first.account,
            Option.some({ issuer: fake.issuer, subject: "abc " }),
          );
          assert.strictEqual((yield* first.chatAccount).status, "verified");

          // Sealed SessionRecord persists exact untrimmed `sub` alongside `issuer`.
          const keystore = fakeKeystore();
          const sealedAfterSignIn = JSON.parse(
            keystore.open(yield* fs.readFile(sessionPath)),
          ) as Record<string, unknown>;
          assert.strictEqual(sealedAfterSignIn.issuer, fake.issuer);
          assert.strictEqual(sealedAfterSignIn.sub, "abc ");

          // Normal refresh rotation and transient outage during an active verified session keep
          // `verified` intact and preserve exact `sub`.
          yield* first.networks;
          assert.strictEqual((yield* first.chatAccount).status, "verified");
          fake.settings.refresh = "unavailable";
          assert.isTrue(isUnreachable(yield* Effect.flip(first.networks)));
          assert.strictEqual((yield* first.chatAccount).status, "verified");
          assert.deepStrictEqual(
            yield* first.account,
            Option.some({ issuer: fake.issuer, subject: "abc " }),
          );

          // 2. Cold start offline: disk record alone never proves access -> unverified, account none.
          const coldOffline = yield* client({ nativeChatEnabled: true });
          assert.strictEqual(yield* coldOffline.state, "signedIn");
          assert.strictEqual((yield* coldOffline.chatAccount).status, "unverified");
          assert.isTrue(Option.isNone(yield* coldOffline.account));
          assert.isTrue(isUnreachable(yield* Effect.flip(coldOffline.verifyAccount)));
          assert.strictEqual((yield* coldOffline.chatAccount).status, "unverified");
          assert.isTrue(Option.isNone(yield* coldOffline.account));

          // 3. Cold start online: verifyAccount confirms live with Auth -> verified.
          fake.settings.refresh = "ok";
          const verified = yield* coldOffline.verifyAccount;
          assert.deepStrictEqual(verified, Option.some({ issuer: fake.issuer, subject: "abc " }));
          assert.strictEqual((yield* coldOffline.chatAccount).status, "verified");
          assert.deepStrictEqual(
            yield* coldOffline.account,
            Option.some({ issuer: fake.issuer, subject: "abc " }),
          );

          // dismissOtherAccount preserves sub and verified state.
          yield* coldOffline.dismissOtherAccount;
          assert.strictEqual((yield* coldOffline.chatAccount).status, "verified");

          // 4. Delayed verification of A finishing after sign-out + sign-in of B is dropped and
          //    never alters B's verified account.
          const coldA = yield* client({ nativeChatEnabled: true });
          assert.strictEqual((yield* coldA.chatAccount).status, "unverified");
          let refreshReached!: () => void;
          const reached = new Promise<void>((resolve) => {
            refreshReached = resolve;
          });
          let releaseRefresh!: () => void;
          fake.settings.onRefresh = () => refreshReached();
          fake.settings.refreshGate = new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });

          const delayedVerify = yield* Effect.forkChild(Effect.result(coldA.verifyAccount));
          yield* Effect.promise(() => reached);
          // Sign out A and sign in B while A's verification is still in flight.
          yield* coldA.signOut;
          fake.settings.idTokenNames = { sub: "person-b", name: "Bob" };
          yield* signInThroughBrowser(coldA, opened);
          assert.deepStrictEqual(
            yield* coldA.account,
            Option.some({ issuer: fake.issuer, subject: "person-b" }),
          );
          assert.strictEqual((yield* coldA.chatAccount).status, "verified");

          releaseRefresh();
          fake.settings.refreshGate = undefined;
          fake.settings.onRefresh = () => {};
          const delayedOutcome = yield* Fiber.join(delayedVerify);
          assert.isTrue(delayedOutcome._tag === "Failure" || Option.isNone(delayedOutcome.success));
          assert.deepStrictEqual(
            yield* coldA.account,
            Option.some({ issuer: fake.issuer, subject: "person-b" }),
          );
          assert.strictEqual((yield* coldA.chatAccount).status, "verified");
        }),
      ),
  );

  it.effect(
    "rejects exact-match `sub` mismatch on cold-start verification (e.g. 'abc' vs 'abc ') and signs out",
    () =>
      withHarness(({ client, fake, opened }) =>
        Effect.gen(function* () {
          fake.settings.idTokenNames = { sub: "abc", name: "Alice" };
          const first = yield* client({ nativeChatEnabled: true });
          yield* signInThroughBrowser(first, opened);

          const cold = yield* client({ nativeChatEnabled: true });
          assert.strictEqual((yield* cold.chatAccount).status, "unverified");
          // Auth returns trailing-space `"abc "` instead of exact `"abc"` -> must NOT verify.
          fake.settings.refreshSub = "abc ";
          const err = yield* Effect.flip(cold.verifyAccount);
          assert.isTrue(isSignedOut(err));
          assert.strictEqual(yield* cold.state, "signedOut");
          assert.strictEqual((yield* cold.chatAccount).status, "signed-out");
          assert.isTrue(Option.isNone(yield* cold.account));
        }),
      ),
  );

  it.effect(
    "treats legacy SessionRecord without `sub` as needs-sign-in, never derives owner from last-account, and never calls Auth in verifyAccount",
    () =>
      withHarness(({ client, fake, opened, sessionPath }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          fake.settings.idTokenNames = { sub: "legacy-owner", name: "Legacy" };
          const before = yield* client({ nativeChatEnabled: false });
          yield* signInThroughBrowser(before, opened);

          // Strip `sub` from sealed session to simulate a pre-K1.1 SessionRecord, while leaving
          // `last-account` on disk untouched.
          const keystore = fakeKeystore();
          const decoded = JSON.parse(keystore.open(yield* fs.readFile(sessionPath))) as Record<
            string,
            unknown
          >;
          delete decoded.sub;
          yield* fs.writeFile(sessionPath, keystore.seal(JSON.stringify(decoded)), { mode: 0o600 });

          const grantsBefore = fake.grants.length;
          const legacy = yield* client({ nativeChatEnabled: true });
          assert.strictEqual(yield* legacy.state, "signedIn");
          assert.strictEqual((yield* legacy.chatAccount).status, "needs-sign-in");
          assert.isTrue(Option.isNone(yield* legacy.account));
          // verifyAccount returns none without contacting Auth or guessing from last-account.
          assert.isTrue(Option.isNone(yield* legacy.verifyAccount));
          assert.strictEqual(fake.grants.length, grantsBefore);
          assert.strictEqual((yield* legacy.chatAccount).status, "needs-sign-in");
          assert.isTrue(Option.isNone(yield* legacy.account));
        }),
      ),
  );
});
