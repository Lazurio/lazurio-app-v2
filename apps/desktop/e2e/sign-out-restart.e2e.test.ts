// End-to-end: a restart that waits while a sign-out runs (RestartGate). An agent holds the computer,
// so the restart for the person's new network list waits; the sign-out then stops the agent while
// Lazurio Auth has not answered the revocation yet. The waiting restart may not quit the app before
// the sign-out ended: it runs once, after the revocation's result, and never once the person quit.
// The fake Device helper's agent takes the computer from a file the test writes, and stops on Stop.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test tells the fake helper through a file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its fixture on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it, onTestFinished } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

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
let revocationCount = 0;

interface Revocation {
  readonly signIn: number;
  readonly asked: PromiseWithResolvers<void>;
  readonly answer: PromiseWithResolvers<void>;
  matchedSignIn?: number;
  answered: boolean;
}

let pendingRevocation: Revocation | undefined;

const release = (revocation: Revocation) => {
  if (pendingRevocation !== revocation) return;
  pendingRevocation = undefined;
  revocation.answer.resolve();
};

const assertHeld = (revocation: Revocation) => {
  assert.strictEqual(signIns, revocation.signIn);
  assert.isTrue(pendingRevocation === revocation);
  assert.isTrue(revocation.matchedSignIn === revocation.signIn);
  assert.isFalse(revocation.answered);
};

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
    case "POST /protocol/openid-connect/revoke": {
      const token = new URLSearchParams(body).get("token") ?? "";
      revocationCount += 1;
      const requestNumber = revocationCount;
      note(`auth revocation asked #${requestNumber}`);
      // A startup retry can arrive before the next sign-in, while signIns still names the
      // previous session. Only the sign-out under test can hold a request, and only once.
      const revocation = pendingRevocation;
      if (
        revocation !== undefined &&
        revocation.matchedSignIn === undefined &&
        token === `refresh-${revocation.signIn}`
      ) {
        revocation.matchedSignIn = signIns;
        revocation.asked.resolve();
        await revocation.answer.promise;
        revocation.answered = true;
        restartsAtAnswer.push(restarts());
        note(`auth answers #${requestNumber}`);
      }
      response.writeHead(200);
      response.end();
      return;
    }
    // The person's list names one network, so a sign-in changes the list in use.
    case "GET /lazurio-network-directory/networks":
      return json(response, 200, {
        schema: "lazurio.network-directory.v1",
        networks: [
          {
            tailnet: "lazurioexampleorganization",
            controlUrl: "https://headscale.lazurioexampleorganization.lazurio.io",
            organizations: [{ id: "lazurioexampleorganization" }],
            domains: ["lazurioexampleorganization.lazurio.io"],
          },
        ],
      });
    default:
      response.writeHead(404);
      response.end();
  }
};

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
// What happened in which order: the test's steps and the fake Auth's
// requests go to the same file as the hook's restarts, so the file's lines keep their order.
const note = (what: string) => NodeFS.appendFileSync(restartsFile(), `note ${what}\n`);
const timeline = () =>
  NodeFS.existsSync(restartsFile()) ? NodeFS.readFileSync(restartsFile(), "utf8") : "(nothing)";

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
      LAZURIO_APP_E2E_NODE: process.execPath,
      LAZURIO_APP_E2E_DEVICE_HELPER: NodePath.resolve(
        import.meta.dirname,
        "..",
        "src",
        "main",
        "fake-device-helper.ts",
      ),
      LAZURIO_FAKE_DEVICE_AGENT_FILE: NodePath.join(userData, "agent"),
    },
  });
  child = app.process();
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await localPage(app, "view=unified-topbar");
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
  if (child?.exitCode === null && child.signalCode === null) await app.close();
  removeUserData(userData);
  auth?.closeAllConnections();
  await new Promise<void>((resolve) => auth?.close(() => resolve()));
});

// Resolves once the app's output has the line after the mark.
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
const count = (line: string) => output.join("").split(line).length - 1;

// An agent works, a sign-in brings a new list whose restart waits for it, then the sign-out stops
// the agent while Lazurio Auth holds the revocation: the list's restart waits for the sign-out.
const signOutWhileARestartWaits = async () => {
  const strip = await localPage(app, "view=unified-topbar");
  // An agent takes the computer.
  const file = NodePath.join(userData, "agent");
  NodeFS.writeFileSync(`${file}.new`, "https://launchpad.bob.e2e.lazurio.io|Bob");
  NodeFS.renameSync(`${file}.new`, file);
  await strip.locator('[data-strip-label="agent"]').waitFor();
  // The sign-in brings a new list, whose restart waits for the agent.
  const from = output.join("").length;
  const expectedSignIn = signIns + 1;
  void strip.evaluate(() => window.lazurio.signIn());
  await printed("lazurio-app-e2e system-browser ", from);
  const address = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from))?.[1];
  if (address === undefined) throw new Error("no sign-in address");
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  await fetch(address);
  await printed("network directory saved", from);
  assert.strictEqual(signIns, expectedSignIn);
  assert.strictEqual(count("lazurio-app-e2e restart app"), 0);
  // The sign-out: Lazurio Auth holds its answer to the revocation, and the agent stops meanwhile.
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const revocation: Revocation = {
    signIn: expectedSignIn,
    asked: Promise.withResolvers<void>(),
    answer: Promise.withResolvers<void>(),
    answered: false,
  };
  assert.isTrue(pendingRevocation === undefined);
  onTestFinished(() => release(revocation));
  pendingRevocation = revocation;
  note("test signs out");
  void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
  await revocation.asked.promise;
  await strip.evaluate(() => window.lazurio.device.stop()).catch(() => undefined);
  await printed("a restart waits for the sign-out to end", from);
  note("app says a restart waits for the sign-out");
  assert.strictEqual(count("lazurio-app-e2e restart app"), 0);
  return { from, ended, revocation };
};

describe("Lazurio App GEN4's restarts during a sign-out", () => {
  it("holds the new list's restart until the sign-out's revocation answered, then restarts once", async () => {
    const { from, ended, revocation } = await signOutWhileARestartWaits();
    assertHeld(revocation);
    release(revocation);
    await ended;
    // No restart before Lazurio Auth answered, and exactly one after it.
    assert.strictEqual(restartsAtAnswer.length, 1);
    assert.strictEqual(restartsAtAnswer[0], 0);
    assert.strictEqual(restarts(), 1);
    assert.strictEqual(revocationCount, 1);
    // The log says the same when the quit left it whole.
    const log = output.join("").slice(from);
    if (revocationResult(log) > -1 && log.includes("lazurio-app-e2e restart app")) {
      assert.isBelow(revocationResult(log), log.indexOf("lazurio-app-e2e restart app"));
    }
  });

  // Two ways out: the person's Quit (before-quit), and the last window gone (window-all-closed).
  // The last window's way runs three times: on macOS it failed now and then.
  const quits = {
    name: "the person quits",
    end: () => app.evaluate(({ app: electron }) => electron.quit()),
  };
  const lastWindow = {
    name: "the last window is gone",
    end: () =>
      app.evaluate(({ BaseWindow }) => {
        for (const window of BaseWindow.getAllWindows()) window.destroy();
      }),
  };
  const runs = [quits, lastWindow, lastWindow, lastWindow].map((ending, index) => ({
    ...ending,
    index,
  }));
  it.each(runs)(
    "starts nothing again when $name during the sign-out ($index)",
    async ({ name, end }) => {
      await launch();
      const { from, ended, revocation } = await signOutWhileARestartWaits();
      // The app ends first; only then does Lazurio Auth answer the revocation.
      note(`test ends the app: ${name}`);
      assertHeld(revocation);
      await end();
      note("test lets Auth answer");
      release(revocation);
      await ended;
      note("app process exited");
      process.stdout.write(`timeline of "${name}":\n${timeline()}\n`);
      assert.strictEqual(restarts(), 0);
      assert.isFalse(output.join("").slice(from).includes("lazurio-app-e2e restart app"));
      // This sign-out's token was revoked. One a quit cut off is sent again at the next start
      // (AuthClient.revokeLeftOver), so the count alone says nothing.
      assert.isTrue(revocation.matchedSignIn === signIns);
    },
  );
});
