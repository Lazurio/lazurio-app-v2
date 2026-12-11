// End-to-end: the networks belong to the signed-in account (SignedOutNetworks). A start while
// signed out removes the saved network list and every network's state and opens no network's
// sign-in; a sign-out removes them again, and starts the app again when its networks ran. A fake
// Lazurio Auth on the loopback signs the person in, as network-sign-in.e2e.test.ts does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes and reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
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
// Each revoked refresh token, and the gate of the revocation's answer.
const revocations: Array<string> = [];
let revocationAsked = Promise.withResolvers<void>();
let revocationAnswer = Promise.withResolvers<void>();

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
    case "GET /.well-known/openid-configuration":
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
    // The revocation waits until the test lets it answer.
    case "POST /protocol/openid-connect/revoke":
      revocations.push(new URLSearchParams(body).get("token") ?? "");
      revocationAsked.resolve();
      await revocationAnswer.promise;
      restartsAtAnswer.push(restarts());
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

const directoryFile = () => NodePath.join(userData, "network-directory.json");
const stateRoot = () => NodePath.join(userData, "tailnets");
// What a signed-in run leaves: the account's list and a network's node state with its key.
const leaveNetworks = () => {
  NodeFS.writeFileSync(directoryFile(), '{"tailnets":[]}');
  NodeFS.mkdirSync(NodePath.join(stateRoot(), "example"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(stateRoot(), "example", "tailscaled.state"), "state");
  NodeFS.writeFileSync(NodePath.join(stateRoot(), "example.key"), "sealed");
};
const networksLeft = () => NodeFS.existsSync(directoryFile()) || NodeFS.existsSync(stateRoot());

// The revocation's result in the log, either way: on a slow runner Lazurio Auth's held answer may
// come after the app's own limit of 5 s, and the app then goes on without it.
const revocationResult = (log: string) =>
  Math.max(
    log.indexOf("the sign-out revoked at Lazurio Auth"),
    log.indexOf("the sign-out was not revoked at Lazurio Auth"),
  );

// The restarts the app's hook wrote to a file (main.ts), which a quit cannot cut off as it may the
// output; and how many there were when Lazurio Auth answered each revocation.
const restartsFile = () => NodePath.join(userData, "e2e-restarts");
const restarts = () =>
  NodeFS.existsSync(restartsFile())
    ? NodeFS.readFileSync(restartsFile(), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("restart")).length
    : 0;
const restartsAtAnswer: Array<number> = [];

const launch = async () => {
  output.length = 0;
  NodeFS.rmSync(restartsFile(), { force: true });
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
      // Auth's held answer may outlast the app's own 5 s on a slow runner; the test waits for it.
      LAZURIO_APP_E2E_REVOCATION_WITHIN_MS: "60000",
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
  void strip.evaluate(() => window.lazurio.signIn());
  await printed("lazurio-app-e2e system-browser ", from);
  const address = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from))?.[1];
  if (address === undefined) throw new Error("no sign-in address");
  // The person's browser signs in and comes back to the app's loopback.
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  await fetch(address);
  await strip.locator('[data-strip-label="network"][data-network-step="not-read"]').waitFor();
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
  leaveNetworks();
  await launch();
});

afterAll(async () => {
  if (child?.exitCode === null && child.signalCode === null) await app.close();
  removeUserData(userData);
  auth?.closeAllConnections();
  await new Promise<void>((resolve) => auth?.close(() => resolve()));
});

describe("Lazurio App GEN4's networks without a signed-in account", () => {
  it("removes the account's networks at a start while signed out, and opens no network's sign-in", async () => {
    // The removal comes before the window opens, so the label's sign-in follows it.
    const strip = await localPage(app, "view=unified-topbar");
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assert.isFalse(networksLeft());
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
    assert.strictEqual(signIns, 0);
  });

  it("removes them at a sign-out, without a restart while no network runs", async () => {
    await signInThroughBrowser();
    leaveNetworks();
    const strip = await localPage(app, "view=unified-topbar");
    const from = output.join("").length;
    revocationAnswer.resolve();
    await strip.evaluate(() => window.lazurio.signOut());
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    // The label follows the account's change at once; the removal comes right after it.
    await printed("networks' list and states are gone", from);
    assert.isFalse(networksLeft());
    assert.notInclude(output.join("").slice(from), "lazurio-app-e2e restart app");
  });

  it("starts again only after the sign-out's revocation, when the networks ran", async () => {
    await signInThroughBrowser();
    await app.close();
    // The next start is signed in, so its networks would run.
    leaveNetworks();
    await launch();
    assert.isTrue(
      networksLeft(),
      `expected networks to remain after signed-in launch:\n${output.join("")}`,
    );
    revocationAsked = Promise.withResolvers<void>();
    revocationAnswer = Promise.withResolvers<void>();
    const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const strip = await localPage(app, "view=unified-topbar");
    void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    // While Lazurio Auth has not answered the revocation, the app does not quit.
    await revocationAsked.promise;
    // The account's change has been handled (the networks are gone), and still no restart: before,
    // that change itself quit the app.
    await printed("networks' list and states are gone");
    assert.isFalse(networksLeft());
    assert.notInclude(output.join(""), "lazurio-app-e2e restart app");
    revocationAnswer.resolve();
    await ended;
    assert.isFalse(networksLeft());
    // No restart before Lazurio Auth answered this revocation, and one after it.
    assert.strictEqual(restartsAtAnswer.at(-1), 0);
    assert.strictEqual(restarts(), 1);
    // The log says the same when the quit left it whole.
    const log = output.join("");
    if (revocationResult(log) > -1 && log.includes("lazurio-app-e2e restart app")) {
      assert.isBelow(revocationResult(log), log.indexOf("lazurio-app-e2e restart app"));
    }
    assert.lengthOf(
      revocations.filter((token) => token.startsWith("refresh-")),
      2,
    );
  });
});
