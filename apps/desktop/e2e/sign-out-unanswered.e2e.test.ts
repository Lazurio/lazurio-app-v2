// End-to-end: a sign-out while Lazurio Auth does not answer. The app signs out at once, without
// waiting for Auth; the refresh token waits sealed for its revocation, so a quit right after the
// sign-out still revokes it: the next start is signed out and sends it once Auth answers. A fake
// Lazurio Auth on the loopback signs the person in, as signed-out-networks.e2e.test.ts does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A failure lists the app's processes.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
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

const launch = async () => {
  output.length = 0;
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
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
  await launch();
});

afterAll(async () => {
  discoveryGate?.resolve();
  if (child?.exitCode === null && child.signalCode === null) await app.close();
  removeUserData(userData);
  auth?.closeAllConnections();
  await new Promise<void>((resolve) => auth?.close(() => resolve()));
});

// The step the test is at: a failure, such as a timeout, names it with the app's last lines, which
// carry no token, so a failure in CI says which wait did not end.
let step = "";
// A close that never ends (#26: "quitting after the sign-in", seen in CI only among other files)
// prints neither "quit-held" nor "ends": it also needs whether the app's process still runs and
// which processes are left, Electron's and the helpers'. `ps` is missing on Windows, so it lists
// nothing there.
const processState = () => {
  const listed = NodeChildProcess.spawnSync("ps", ["-eo", "pid,ppid,stat,etime,args"], {
    encoding: "utf8",
  });
  const rows = (listed.stdout ?? "")
    .split("\n")
    .map((line) => ({ line, ids: /^\s*(\d+)\s+(\d+)/u.exec(line) }))
    .filter((row) => row.ids !== null);
  // The app's process and everything below it: Electron's own processes and the helpers.
  const family = new Set([String(child?.pid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (family.has(row.ids?.[2] ?? "") && !family.has(row.ids?.[1] ?? "")) {
        family.add(row.ids?.[1] ?? "");
        grew = true;
      }
    }
  }
  const tree = rows
    .filter((row) => family.has(row.ids?.[1] ?? ""))
    .map((row) => row.line)
    .join("\n");
  return [
    `app process ${child?.pid}: exitCode ${child?.exitCode}, signal ${child?.signalCode}`,
    `its processes:\n${tree || "(none, or not listed)"}`,
  ].join("\n");
};
// The quit's steps the app wrote (main.ts, quitStep): none means the quit never reached the app.
const quitSteps = () => {
  const file = NodePath.join(userData, "e2e-restarts");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "(no quit step written)\n";
};
afterEach((context) => {
  if (context.task.result?.state !== "fail") return;
  const last = output.join("").split("\n").slice(-60).join("\n");
  process.stderr.write(
    `sign-out-unanswered stopped at: ${step}\n${processState()}\nquit steps:\n${quitSteps()}${last}\n`,
  );
});

describe("Lazurio App GEN4's sign-out while Lazurio Auth does not answer", () => {
  it("signs out at once, and revokes after a quit once Auth answers", async () => {
    step = "signing in through the browser";
    await signInThroughBrowser();
    step = "quitting after the sign-in";
    await app.close();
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
    assert.lengthOf(revocations, 0);
    // The sign-out's own attempt finds no answer within its limit: "not revoked", and the token
    // stays sealed for a later attempt.
    step = "waiting for the sign-out's own revocation to give up";
    await printed("the sign-out was not revoked at Lazurio Auth", from);
    assert.include(output.join("").slice(from), "again later");
    assert.isTrue(NodeFS.existsSync(revocationsFile()));
    // The person quits while the revocation still waits.
    step = "quitting while the revocation waits";
    await app.close();
    assert.isTrue(NodeFS.existsSync(revocationsFile()));
    assert.lengthOf(revocations, 0);
    // The next start is signed out; Auth still does not answer, then does.
    step = "starting signed out";
    await launch();
    assert.isFalse(NodeFS.existsSync(sessionFile()));
    assert.notInclude(output.join(""), "auth: signed in");
    assert.lengthOf(revocations, 0);
    discoveryGate.resolve();
    discoveryGate = undefined;
    step = "waiting for the earlier sign-out's revocation";
    await printed("auth: an earlier sign-out revoked at Lazurio Auth");
    assert.deepStrictEqual(revocations, ["refresh-1"]);
    assert.isFalse(NodeFS.existsSync(revocationsFile()));
    assert.notInclude(output.join(""), "refresh-1");
  });
});
