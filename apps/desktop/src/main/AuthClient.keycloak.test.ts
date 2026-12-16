import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  AuthClient,
  type AuthClientShape,
  CLIENT_ID,
  DEVICE_ENTRY_SCOPE,
  HandOverError,
  layer,
  NATIVE_CHAT_PAIRING_SCOPE,
  NETWORK_DIRECTORY_SCOPE,
  NetworkDirectoryError,
} from "./AuthClient.ts";
import type { Keystore } from "./NodeKeys.ts";

// The sign-in of `lazurio-app` against a real Keycloak in a container, with the realm export in
// fixtures/. Keycloak has no device-hand-over endpoint, so the hand-over itself is tested only
// against the fake Auth (AuthClient.test.ts). Runs only with LAZURIO_KEYCLOAK_TEST=1, and only
// with the image already on the machine.

const ENABLED = process.env.LAZURIO_KEYCLOAK_TEST === "1";
// Keycloak 26.7.3, pinned by digest exactly as HumanAndMachine-ai/Auth's workspace/Dockerfile
// pins it.
const IMAGE =
  "quay.io/keycloak/keycloak@sha256:88943b6ad06d6293a239f0dfca5acec64218c9b3ab327bf9c936acf408a6ae3b";
const USERNAME = "test-person";
const PASSWORD = "keycloak-test-only-password";
const ENVIRONMENT_ORIGIN = "https://launchpad.alice.example-org.lazurio.io";

class KeycloakError extends Schema.TaggedError<KeycloakError>()("KeycloakError", {
  problem: Schema.String,
}) {}

const isHandOverError = Schema.is(HandOverError);
const isNetworkDirectoryError = Schema.is(NetworkDirectoryError);

const run = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make("docker", [...args], { stderr: "inherit" }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 0) {
      return yield* new KeycloakError({ problem: `docker ${args[0]} exited with ${exitCode}` });
    }
    return stdout.trim();
  }).pipe(Effect.scoped);

// A Keycloak for as long as the scope lives, removed by its container's ID afterwards. It is
// ready once its log says it listens, which comes after the realm's import.
const keycloak = Effect.gen(function* () {
  const path = yield* Path.Path;
  const realm = path.join(import.meta.dirname, "fixtures", "keycloak-workspace-realm.json");
  const id = yield* Effect.acquireRelease(
    run([
      "run",
      "--detach",
      "--rm",
      "--pull=never",
      "--publish",
      "127.0.0.1::8080",
      "--volume",
      `${realm}:/opt/keycloak/data/import/workspace-realm.json:ro`,
      IMAGE,
      "start-dev",
      "--import-realm",
    ]),
    (id) => run(["rm", "--force", id]).pipe(Effect.ignore),
  );
  const ready = yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const logs = yield* spawner.spawn(ChildProcess.make("docker", ["logs", "--follow", id]));
    return yield* logs.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.includes("Listening on:")),
      Stream.runHead,
    );
  }).pipe(Effect.scoped);
  if (Option.isNone(ready)) {
    return yield* new KeycloakError({ problem: "Keycloak stopped before it listened" });
  }
  const published = yield* run(["port", id, "8080/tcp"]);
  const port = /:(\d+)$/mu.exec(published)?.[1];
  if (port === undefined) return yield* new KeycloakError({ problem: "no published port" });
  return `http://127.0.0.1:${port}/realms/workspace`;
});

// What the app sent to Keycloak and what it answered, as a fetch that passes everything through.
interface Exchange {
  readonly url: string;
  readonly authorization: string | null;
  readonly requestBody: string;
  readonly status: number;
  readonly body: string;
}

const recordingFetch = (exchanges: Array<Exchange>): typeof globalThis.fetch => {
  const record = async (input: string | URL | Request, init?: RequestInit) => {
    // @effect-diagnostics-next-line globalFetch:off - The app's own transport, recorded.
    const response = await fetch(input, init);
    exchanges.push({
      url: input instanceof Request ? input.url : String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      requestBody:
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : init?.body instanceof URLSearchParams
              ? init.body.toString()
              : "",
      status: response.status,
      body: await response.clone().text(),
    });
    return response;
  };
  return record;
};

// A failed parse must not put part of a token response or a JWT in the test report.
const decodeTokens = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: Schema.String,
      refresh_token: Schema.String,
      scope: Schema.String,
    }),
  ),
);
const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const tokensOf = (body: string) =>
  Option.getOrThrowWith(decodeTokens(body), () => new Error("invalid token response"));

const claimsOf = (jwt: string) => {
  const payload = (jwt.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
  const json = new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)));
  return Option.getOrThrowWith(decodeClaims(json), () => new Error("invalid token claims"));
};

// A person's browser: Keycloak's login form, then the redirect back to the app's loopback address.
const signInAtKeycloak = async (address: string) => {
  const cookies = new Map<string, string>();
  const remember = (response: Response) => {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      const equals = pair.indexOf("=");
      if (equals > 0) cookies.set(pair.slice(0, equals), pair.slice(equals + 1));
    }
  };
  const cookie = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app.
  const login = await fetch(address, { redirect: "manual" });
  remember(login);
  const form = await login.text();
  const action = /action="([^"]*login-actions\/authenticate[^"]*)"/u.exec(form)?.[1];
  if (action === undefined) {
    // Never print the redirect: it can carry a code and state.
    const redirect = URL.parse(login.headers.get("location") ?? "");
    const reason = redirect?.searchParams.get("error") === "invalid_scope" ? ", invalid_scope" : "";
    throw new Error(`no login form (HTTP ${login.status}${reason})`);
  }
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app.
  const submitted = await fetch(action.replaceAll("&amp;", "&"), {
    method: "POST",
    redirect: "manual",
    headers: { cookie: cookie(), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: USERNAME, password: PASSWORD, credentialId: "" }),
  });
  const callback = submitted.headers.get("location");
  if (callback === null) throw new Error(`no redirect after the login (HTTP ${submitted.status})`);
  assert.isTrue(
    /^http:\/\/127\.0\.0\.1:\d+\/callback\/[\w-]+\?/u.test(callback),
    "expected a loopback callback",
  );
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app.
  const page = await fetch(callback);
  await page.text();
  return page.status;
};

// A keystore that seals reversibly, enough for a session's file in a temporary directory.
const keystore: Keystore = {
  available: () => true,
  backend: () => undefined,
  seal: (text) => new TextEncoder().encode(`sealed:${text}`),
  open: (sealed) => new TextDecoder().decode(sealed).slice("sealed:".length),
};

const environmentDirectory = "lazurio-environment-directory";
const savedSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      scope: Schema.String,
      sessionId: Schema.String,
      sub: Schema.String,
      refreshToken: Schema.String,
    }),
  ),
);
const exact = (actual: unknown, expected: ReadonlyArray<string>) =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  expected.every((value) => actual.includes(value));

// Keep all bearer, refresh and identity comparisons boolean, including on failure.
const checkScopes = (
  body: string,
  scopes: ReadonlyArray<string>,
  audiences: ReadonlyArray<string>,
) => {
  const tokens = tokensOf(body);
  const claims = claimsOf(tokens.access_token);
  const aud = claims.aud === undefined ? [] : Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  assert.isTrue(exact(aud, audiences), "unexpected access token audiences");
  assert.isTrue(claims.azp === CLIENT_ID, "wrong authorized party");
  assert.isTrue(
    typeof claims.scope === "string" && exact(claims.scope.split(" "), scopes),
    "wrong access scope",
  );
  assert.isTrue(exact(tokens.scope.split(" "), scopes), "wrong granted scope");
  assert.isTrue(claimsOf(tokens.refresh_token).typ === "Refresh", "expected an online session");
  return { tokens, claims };
};

const exerciseRestart = (withDirectory: boolean) => {
  const exchanges: Array<Exchange> = [];
  return Effect.gen(function* () {
    const issuer = yield* keycloak;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const sessionPath = (yield* Path.Path).join(directory, "session.sealed");
    const opened = yield* Queue.unbounded<string>();
    const audiences = [DEVICE_ENTRY_SCOPE, NETWORK_DIRECTORY_SCOPE, NATIVE_CHAT_PAIRING_SCOPE];
    if (withDirectory) audiences.push(environmentDirectory);
    const scopes = ["openid", ...audiences];
    // Refuse unexpected calls before sending, even if the client handles the failure.
    const allowed = new Set([
      issuer + "/.well-known/openid-configuration",
      issuer + "/protocol/openid-connect/token",
      issuer + "/protocol/openid-connect/revoke",
      issuer + "/lazurio-agent-entry/device-hand-over",
      issuer + "/lazurio-network-directory/networks",
    ]);
    const record = recordingFetch(exchanges);
    let refused = false;
    const localFetch: typeof globalThis.fetch = async (input, init) => {
      if (!allowed.has(input instanceof Request ? input.url : String(input))) {
        refused = true;
        throw new Error("unexpected Auth request");
      }
      return record(input, { ...init, redirect: "error" });
    };
    // Build a fresh layer on every call. No client state is passed to the next instance.
    const client = () =>
      Effect.service(AuthClient).pipe(
        Effect.provide(
          layer({
            issuer,
            keystore,
            sessionPath,
            allowWithoutKeystore: false,
            locale: "en",
            nativeChatEnabled: true,
            ...(withDirectory ? { scopes: audiences } : {}),
            openBrowser: (address) => Queue.offer(opened, address).pipe(Effect.asVoid),
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
        Effect.provideService(FetchHttpClient.Fetch, localFetch),
      );
    const first = yield* client();
    const signingIn = yield* Effect.forkChild(first.signIn);
    const address = yield* Queue.take(opened);
    const params = new URL(address).searchParams;
    assert.isTrue(params.get("code_challenge_method") === "S256");
    assert.strictEqual(params.getAll("scope").length, 1);
    assert.isTrue(exact(params.get("scope")?.split(" "), scopes), "wrong sign-in scopes");
    const status = yield* Effect.promise(() => signInAtKeycloak(address));
    yield* Fiber.join(signingIn);
    assert.strictEqual(status, 200);
    assert.strictEqual(yield* first.state, "signedIn");
    const tokenCalls = () =>
      exchanges.filter((call) => call.url === issuer + "/protocol/openid-connect/token");
    assert.strictEqual(tokenCalls().length, 1);
    const login = tokenCalls()[0];
    assert.strictEqual(login?.status, 200);
    const { claims, tokens } = checkScopes(login?.body ?? "", scopes, audiences);
    const subject = claims.sub;
    assert.isTrue(claims.iss === issuer && typeof subject === "string" && subject.length > 0);
    const sessionId = Option.getOrThrow(yield* first.sessionId);
    assert.isTrue(sessionId.length > 0);
    let latest = tokens.refresh_token;
    let count = 1;

    // Read only what the client persisted, never patch or re-seal it. The optional
    // Environment directory has no client operation here, even when granted.
    const checkSaved = Effect.gen(function* () {
      const record = Option.getOrThrow(
        savedSession(keystore.open(yield* fs.readFile(sessionPath))),
      );
      assert.isTrue(exact(record.scope.split(" "), scopes), "lost original scope selection");
      assert.isTrue(
        record.sessionId === sessionId && record.sub === subject,
        "changed saved identity",
      );
      assert.isTrue(record.refreshToken === latest, "stale saved refresh token");
    });
    const checkRefresh = (scope: string) => {
      const calls = tokenCalls();
      assert.strictEqual(calls.length, ++count);
      const call = calls.at(-1);
      assert.strictEqual(call?.status, 200);
      const form = new URLSearchParams(call?.requestBody);
      assert.isTrue(
        form.get("grant_type") === "refresh_token" && form.get("client_id") === CLIENT_ID,
      );
      assert.isTrue(exact(form.getAll("scope"), [scope]), "wrong refresh scope");
      assert.isTrue(form.get("refresh_token") === latest, "wrong refresh sequence");
      const next = checkScopes(call?.body ?? "", [scope], scope === "openid" ? [] : [scope]);
      assert.isTrue(
        next.claims.iss === issuer && next.claims.sub === subject,
        "changed token owner",
      );
      latest = next.tokens.refresh_token;
      return next.tokens.access_token;
    };
    const checkVerified = Effect.fn("checkVerified")(function* (auth: AuthClientShape) {
      const snapshot = yield* auth.chatAccount;
      assert.strictEqual(snapshot.status, "verified");
      for (const owner of [snapshot.account, yield* auth.account]) {
        assert.isTrue(
          Option.isSome(owner) && owner.value.issuer === issuer && owner.value.subject === subject,
        );
      }
      assert.isTrue(Option.getOrUndefined(snapshot.sessionId) === sessionId);
      assert.isTrue(Option.getOrUndefined(yield* auth.sessionId) === sessionId);
    });
    const checkNarrowing = Effect.fn("checkNarrowing")(function* (auth: AuthClientShape) {
      const handOver = yield* Effect.result(auth.handOver(ENVIRONMENT_ORIGIN));
      const device = checkRefresh(DEVICE_ENTRY_SCOPE);
      assert.isTrue(
        Result.isFailure(handOver) &&
          isHandOverError(handOver.failure) &&
          handOver.failure.status === 404 &&
          handOver.failure.reason === "unknown-environment",
      );
      const entry = exchanges.at(-1);
      assert.isTrue(
        entry?.url === issuer + "/lazurio-agent-entry/device-hand-over" &&
          entry.status === 404 &&
          entry.authorization === "Bearer " + device,
      );
      yield* checkSaved;
      const networks = yield* Effect.result(auth.networks);
      const network = checkRefresh(NETWORK_DIRECTORY_SCOPE);
      assert.isTrue(
        Result.isFailure(networks) &&
          isNetworkDirectoryError(networks.failure) &&
          networks.failure.status === 404 &&
          networks.failure.reason === "unexpected",
      );
      const read = exchanges.at(-1);
      assert.isTrue(
        read?.url === issuer + "/lazurio-network-directory/networks" &&
          read.status === 404 &&
          read.authorization === "Bearer " + network,
      );
      yield* checkSaved;
      const pairing = yield* auth.nativeChatPairingToken;
      assert.isTrue(
        Redacted.value(pairing) === checkRefresh(NATIVE_CHAT_PAIRING_SCOPE),
        "wrong pairing token",
      );
      yield* checkSaved;
      yield* checkVerified(auth);
    });

    yield* checkVerified(first);
    yield* checkSaved;
    yield* checkNarrowing(first);
    // Cold client in the same process, with the test keystore above.
    const restored = yield* client();
    assert.strictEqual(yield* restored.state, "signedIn");
    const cold = yield* restored.chatAccount;
    assert.strictEqual(cold.status, "unverified");
    assert.isTrue(
      Option.isNone(cold.account) && Option.isNone(yield* restored.account),
      "owner exposed before verification",
    );
    assert.isTrue(Option.getOrUndefined(cold.sessionId) === sessionId);
    assert.isTrue(Option.getOrUndefined(yield* restored.sessionId) === sessionId);
    assert.strictEqual(tokenCalls().length, count);
    const verified = yield* restored.verifyAccount;
    checkRefresh("openid");
    assert.isTrue(
      Option.isSome(verified) &&
        verified.value.issuer === issuer &&
        verified.value.subject === subject,
    );
    yield* checkVerified(restored);
    yield* checkSaved;
    yield* checkNarrowing(restored);
    yield* restored.signOut;
    assert.strictEqual(yield* restored.state, "signedOut");
    assert.strictEqual((yield* restored.chatAccount).status, "signed-out");
    assert.isTrue(
      Option.isNone(yield* restored.account) && Option.isNone(yield* restored.sessionId),
    );
    assert.isFalse(yield* fs.exists(sessionPath));
    const revoke = exchanges.at(-1);
    assert.isTrue(
      revoke?.url === issuer + "/protocol/openid-connect/revoke" && revoke.status === 200,
    );
    assert.isTrue(
      new URLSearchParams(revoke?.requestBody).get("token") === latest,
      "wrong session revoked",
    );
    assert.strictEqual(tokenCalls().length, 8);
    assert.isFalse(refused, "unexpected Auth request");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
};

describe.runIf(ENABLED)("AuthClient against Keycloak", () => {
  it.live("signs in with both scopes, refreshes for device entry and signs out", () => {
    const exchanges: Array<Exchange> = [];
    return Effect.gen(function* () {
      const issuer = yield* keycloak;
      const opened = yield* Queue.unbounded<string>();
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const auth = yield* Effect.service(AuthClient).pipe(
        Effect.provide(
          layer({
            issuer,
            keystore,
            sessionPath: (yield* Path.Path).join(directory, "session.sealed"),
            allowWithoutKeystore: false,
            locale: "en",
            openBrowser: (address) => Queue.offer(opened, address).pipe(Effect.asVoid),
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
      );

      const signingIn = yield* Effect.forkChild(auth.signIn);
      const address = yield* Queue.take(opened);
      const params = new URL(address).searchParams;
      assert.strictEqual(params.get("code_challenge_method"), "S256");
      const audiences = [DEVICE_ENTRY_SCOPE, NETWORK_DIRECTORY_SCOPE];
      const scopes = ["openid", ...audiences];
      assert.sameMembers(params.get("scope")?.split(" ") ?? [], scopes);
      const status = yield* Effect.promise(() => signInAtKeycloak(address));
      yield* Fiber.join(signingIn);
      assert.strictEqual(status, 200);
      assert.strictEqual(yield* auth.state, "signedIn");

      const tokenCalls = () =>
        exchanges.filter((exchange) => exchange.url.endsWith("/protocol/openid-connect/token"));
      const [signedIn] = tokenCalls();
      assert.strictEqual(signedIn?.status, 200);
      const tokens = tokensOf(signedIn?.body ?? "");
      const access = claimsOf(tokens.access_token);
      assert.sameMembers(Array.isArray(access.aud) ? access.aud : [access.aud], audiences);
      assert.strictEqual(access.azp, CLIENT_ID);
      assert.sameMembers(String(access.scope).split(" "), scopes);
      assert.sameMembers(tokens.scope.split(" "), scopes);
      assert.isTrue(typeof access.sub === "string", "missing subject");
      // A refresh token bound to the SSO session, not an offline one.
      assert.strictEqual(claimsOf(tokens.refresh_token).typ, "Refresh");

      // Right before the hand-over the client refreshes with exactly scope=lazurio-device-entry
      // and sends a token with that scope and its one audience. Keycloak has no device-hand-over
      // endpoint and answers 404, mapped as Auth's 404.
      const error = yield* Effect.flip(auth.handOver(ENVIRONMENT_ORIGIN));
      const [, refreshed] = tokenCalls();
      assert.strictEqual(refreshed?.status, 200);
      assert.strictEqual(
        new URLSearchParams(refreshed?.requestBody).get("scope"),
        DEVICE_ENTRY_SCOPE,
      );
      const renewed = tokensOf(refreshed?.body ?? "");
      const scoped = claimsOf(renewed.access_token);
      // Auth's contract (check 2) takes exactly lazurio-device-entry, and the pinned 26.7.3 answers
      // exactly that, without openid (26.6.2 kept openid beside it:
      // https://github.com/HumanAndMachine-ai/Auth/issues/136).
      assert.strictEqual(renewed.scope, DEVICE_ENTRY_SCOPE);
      assert.strictEqual(scoped.scope, renewed.scope);
      assert.strictEqual(scoped.aud, DEVICE_ENTRY_SCOPE);
      assert.strictEqual(scoped.azp, CLIENT_ID);
      assert.strictEqual(isHandOverError(error) ? error.reason : "", "unknown-environment");
      const handOver = exchanges.find((exchange) => exchange.url.endsWith("/device-hand-over"));
      assert.isTrue(
        handOver?.authorization === `Bearer ${renewed.access_token}`,
        "wrong hand-over bearer",
      );

      yield* auth.signOut;
      assert.strictEqual(yield* auth.state, "signedOut");
      const revocation = exchanges.find((exchange) =>
        exchange.url.endsWith("/protocol/openid-connect/revoke"),
      );
      assert.strictEqual(revocation?.status, 200);
      assert.isTrue(
        new URLSearchParams(revocation?.requestBody).get("token") === renewed.refresh_token,
        "expected revocation of the refreshed session",
      );
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, recordingFetch(exchanges)),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.live("restores the native Chat session with three optional scopes", () =>
    exerciseRestart(false),
  );
  it.live("preserves the fourth explicit Environment directory scope without reading it", () =>
    exerciseRestart(true),
  );
});
