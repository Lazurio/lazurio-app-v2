// End-to-end: a sign-out while Lazurio Auth does not answer. The app signs out at once, without
// waiting for Auth; the refresh token waits sealed for its revocation, so a quit right after the
// sign-out still revokes it: the next start is signed out and sends it once Auth answers. A fake
// Lazurio Auth on the loopback signs the person in, as signed-out-networks.e2e.test.ts does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { closeOrTell, quitReport, quitSteps, quitStepsMark } from "./quit-state.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

// Nothing serves it: the page of a network the app does not have.
const ENVIRONMENT = "https://launchpad.e2e.lazurio.io/";

let auth: NodeHttp.Server;
let issuer: string;
let userData: string;
let app: ElectronApplication;
// The app's process, kept at launch: once the app has quit, Playwright on Windows no longer
// answers `app.process()`.
let child: ReturnType<ElectronApplication["process"]>;
const output: Array<string> = [];
let signIns = 0;
// Each revoked refresh token.
const revocations: Array<string> = [];
// While set, Lazurio Auth's discovery answers nothing until it resolves.
let discoveryGate: PromiseWithResolvers<void> | undefined;

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const nonces = new Map<string, string>();
const idToken = (nonce: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: "lazurio-app",
      azp: "lazurio-app",
      sub: "e2e-person",
      nonce,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");
const accessToken = (scope: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: scope.includes(" ") ? "account" : scope,
      azp: "lazurio-app",
      sub: "e2e-person",
      scope,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");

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

const serveAuth = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const url = new URL(request.url ?? "/", issuer);
  const path = url.pathname.replace(new URL(issuer).pathname, "");
  const body = await readBody(request);
  switch (`${request.method} ${path}`) {
    // Lazurio Auth does not answer while the gate is closed.
    case "GET /.well-known/openid-configuration":
      if (discoveryGate !== undefined) await discoveryGate.promise;
      return json(response, 200, {
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
      });
    case "GET /protocol/openid-connect/auth": {
      signIns += 1;
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      const code = `code-${signIns}`;
      nonces.set(code, url.searchParams.get("nonce") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("iss", issuer);
      response.writeHead(302, { location: back.toString() });
      response.end();
      return;
    }
    case "POST /protocol/openid-connect/token": {
      const form = new URLSearchParams(body);
      const nonce = nonces.get(form.get("code") ?? "");
      const scope = form.get("scope") ?? "openid lazurio-device-entry lazurio-network-directory";
      return json(response, 200, {
        ...(form.get("grant_type") === "authorization_code" && nonce !== undefined
          ? { id_token: idToken(nonce) }
          : {}),
        access_token: accessToken(scope),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: `refresh-${signIns}`,
        scope,
      });
    }
    case "POST /protocol/openid-connect/revoke":
      revocations.push(new URLSearchParams(body).get("token") ?? "");
      response.writeHead(200);
      response.end();
      return;
    // The directory is out of reach: the app stays signed in and keeps no new list.
    case "GET /lazurio-network-directory/networks":
      return json(response, 503, { error: "network_directory_unavailable" });
    default:
      response.writeHead(404);
      response.end();
  }
};

const sessionFile = () => NodePath.join(userData, "auth", "session.sealed");
const revocationsFile = () => NodePath.join(userData, "auth", "revocations.sealed");

// Where the app's steps file ended before the current launch: the test launches three times with
// the same data, and a failure shows only the current launch's steps.
let stepsMark = 0;

const launch = async (observeWait = false) => {
  output.length = 0;
  stepsMark = quitStepsMark(userData);
  app = await _electron.launch({
    // A per-launch switch cannot leak into other Auth fixtures through their inherited environment.
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      ...(observeWait ? ["--lazurio-e2e-device-wait-loop"] : []),
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: ENVIRONMENT,
      LAZURIO_APP_E2E_NETWORK_MISSING: "true",
      LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
    },
  });
  child = app.process();
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await localPage(app, "view=unified-topbar");
};

// Resolves once the app's output has the line, after the mark.
const printed = (line: string, from = 0): Promise<void> =>
  new Promise((resolve) => {
    const check = () => {
      if (!output.join("").slice(from).includes(line)) return;
      child.stdout?.off("data", check);
      resolve();
    };
    child.stdout?.on("data", check);
    check();
  });

const signInThroughBrowser = async () => {
  const strip = await localPage(app, "view=unified-topbar");
  const from = output.join("").length;
  // The page may close before the call answers, as the app quits right after.
  void strip.evaluate(() => window.lazurio.signIn()).catch(() => undefined);
  await printed("lazurio-app-e2e system-browser ", from);
  const address = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from))?.[1];
  if (address === undefined) throw new Error("no sign-in address");
  // The person's browser signs in and comes back to the app's loopback.
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  await fetch(address);
  await printed("auth: signed in", from);
};

beforeAll(async () => {
  auth = NodeHttp.createServer((request, response) => {
    serveAuth(request, response).catch(() => {
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  const address = auth.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  issuer = `http://127.0.0.1:${address.port}/realms/workspace`;
  userData = temporaryUserData();
  await launch(true);
});

// Failures name the wait and its quit steps without printing the browser sign-in URL.
let step = "";

// Each close is bounded well inside the test's 60 s, which takes about 7 s in CI: a close that
// does not end prints where the quit stopped, ends the app's process and fails (#26).
const close = (timeLastStep = false) =>
  closeOrTell(app, {
    name: `sign-out-unanswered (${step})`,
    child,
    userData,
    output,
    within: 20_000,
    since: stepsMark,
    timeLastStep,
  });

afterEach((context) => {
  if (context.task.result?.state !== "fail") return;
  process.stderr.write(
    `sign-out-unanswered stopped at: ${step}\n${quitReport(child, userData, output, stepsMark)}`,
  );
});

afterAll(async () => {
  discoveryGate?.resolve();
  try {
    step = "closing after the test";
    if (child?.exitCode === null && child.signalCode === null) await close();
  } finally {
    removeUserData(userData);
    auth?.closeAllConnections();
    await new Promise<void>((resolve) => auth?.close(() => resolve()));
  }
});

describe("Lazurio App GEN4's sign-out while Lazurio Auth does not answer", () => {
  it("signs out at once, and revokes after a quit once Auth answers", async () => {
    step = "signing in through the browser";
    await signInThroughBrowser();
    step = "quitting after the sign-in";
    await close(true);
    // Use complete lines. The first close exercises the window and directory with Chat off.
    const ended = quitSteps(userData, stepsMark).split("\n");
    if (ended.includes("ends window-all-closed")) {
      assert.isAbove(
        ended.indexOf("quit window-all-closed handled"),
        ended.indexOf("ends window-all-closed"),
      );
    }
    if (process.env["LAZURIO_APP_NATIVE_CHAT"] === undefined) {
      assert.notInclude(ended, "quit ending Native Chat");
    }
    let previous = -1;
    for (const marker of [
      "quit finalizers start",
      "quit ending the unified window's views",
      "quit window destroy start",
      "quit window destroy returned",
      "quit ending the window visibility check",
      "quit ending the window subscription",
      "quit ending the window IPC",
      "quit ending the tray or menu bar",
      "quit ending the before-quit listener",
      "quit ending the child processes' watch",
      "quit ending the last window's end",
      "quit ending the shell bridge",
      "quit ending the sign-in's IPC",
      "quit ending the network directory",
      "quit ending the sign-in's changes",
      "quit ending the updates' changes",
      "quit ending the tailnet status subscription",
      "quit ending the updates",
      "quit ending the permissions' refresh",
      "quit ending the Device panel",
      "quit ending the helpers",
      "quit finalizers ended",
    ]) {
      const index = ended.indexOf(marker);
      assert.isAbove(index, previous, `missing or out of order: ${marker}\n${ended.join("\n")}`);
      previous = index;
    }
    // From the next start on, Lazurio Auth answers nothing: the start's own calls wait.
    discoveryGate = Promise.withResolvers<void>();
    step = "starting again while Auth does not answer";
    await launch();
    assert.isTrue(NodeFS.existsSync(sessionFile()));
    const strip = await localPage(app, "view=unified-topbar");
    const from = output.join("").length;
    void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    // Before, the sign-out waited here for as long as Auth did not answer.
    step = "signing out";
    await printed("auth: signed out", from);
    assert.isFalse(NodeFS.existsSync(sessionFile()));
    assert.isTrue(NodeFS.existsSync(revocationsFile()));
    assert.strictEqual(revocations.length, 0);
    // The sign-out's own attempt finds no answer within its limit: "not revoked", and the token
    // stays sealed for a later attempt.
    step = "waiting for the sign-out's own revocation to give up";
    await printed("the sign-out was not revoked at Lazurio Auth", from);
    assert.isTrue(output.join("").slice(from).includes("again later"));
    assert.isTrue(NodeFS.existsSync(revocationsFile()));
    // The person quits while the revocation still waits.
    step = "quitting while the revocation waits";
    await close();
    assert.isTrue(NodeFS.existsSync(revocationsFile()));
    assert.strictEqual(revocations.length, 0);
    // The next start is signed out; Auth still does not answer, then does.
    step = "starting signed out";
    await launch();
    assert.isFalse(NodeFS.existsSync(sessionFile()));
    assert.isFalse(output.join("").includes("auth: signed in"));
    assert.strictEqual(revocations.length, 0);
    discoveryGate.resolve();
    discoveryGate = undefined;
    step = "waiting for the earlier sign-out's revocation";
    await printed("auth: an earlier sign-out revoked at Lazurio Auth");
    assert.strictEqual(revocations.length, 1);
    assert.isTrue(revocations[0] === "refresh-1");
    assert.isFalse(NodeFS.existsSync(revocationsFile()));
    assert.isFalse(output.join("").includes("refresh-1"));
  });
});
