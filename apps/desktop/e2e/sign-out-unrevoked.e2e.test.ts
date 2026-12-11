// End-to-end: a sign-out whose token is neither kept nor revoked (AuthClient.signOutUnrevoked). The
// token cannot wait sealed for a later attempt (its file cannot be written) and Lazurio Auth answers
// 503. The app still signs out, says so in its status column, and, when the account's networks ran,
// starts again carrying the warning; a later revocation in a run without that restart ends it.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes and reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Locator, type Page } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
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
// Each refresh token the app asked Lazurio Auth to revoke.
const revocations: Array<string> = [];
let revokeStatus = 200;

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
    // Lazurio Auth answers the revocation with the status the test sets.
    case "POST /protocol/openid-connect/revoke":
      revocations.push(new URLSearchParams(body).get("token") ?? "");
      response.writeHead(revokeStatus);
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

// The restarts the app's hook wrote to a file (main.ts), with the warning's argument when it went.
const restartsFile = () => NodePath.join(userData, "e2e-restarts");

const launch = async (lang?: string) => {
  output.length = 0;
  NodeFS.rmSync(restartsFile(), { force: true });
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      ...(lang === undefined ? [] : [`--lang=${lang}`]),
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

// The sign-in starts from the window's API, or from the person's click the test gives.
const signInThroughBrowser = async (start?: (strip: Page) => Promise<void>) => {
  const strip = await localPage(app, "view=unified-topbar");
  const from = output.join("").length;
  if (start === undefined) void strip.evaluate(() => window.lazurio.signIn());
  else await start(strip);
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

// The list of tokens to revoke cannot be written: a folder stands where its file is staged.
const blockRevocations = () =>
  NodeFS.mkdirSync(NodePath.join(userData, "auth", "revocations.sealed.new", "blocked"), {
    recursive: true,
  });
// The strip's label says it without the column, at narrow and normal widths: nothing wraps out of
// the top bar's 46 px, the label and the bubble's button stay inside the window, a tab keeps 96 px,
// and the label carries the reason.
const labelSaysIt = async (lang = "en") => {
  const strip = await localPage(app, "view=unified-topbar");
  await strip.evaluate(() => window.lazurio.setStatusPanel(false));
  const label = strip.locator(
    '[data-strip-label="network"][data-network-step="sign-out-unfinished"]',
  );
  await label.waitFor();
  for (const width of [390, 600, 1280]) {
    await app.evaluate(({ BaseWindow }, wanted) => {
      const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      main?.setSize(wanted, 800);
    }, width);
    await strip.waitForFunction((wanted) => Math.abs(innerWidth - wanted) < 40, width);
    const fit = await strip.evaluate(() => ({
      height: document.querySelector(".tabs")?.scrollHeight ?? 0,
      label: document.querySelector(".tabs__label")?.getBoundingClientRect().right ?? Infinity,
      // Below 560 px the reason's button stands in for "?"; above, "?" itself.
      help:
        (innerWidth < 560
          ? document.querySelector('.tabs__label [data-action="status-reason"]')
          : document.querySelector('.tabs__label [data-action="status-bubble"]')
        )?.getBoundingClientRect().right ?? Infinity,
      tabs: document.querySelector(".tabs__strip")?.clientWidth ?? 0,
      window: innerWidth,
    }));
    const at = `${width} px: ${JSON.stringify(fit)}`;
    assert.isAtMost(fit.height, 46, `the strip at ${at}`);
    assert.isAtMost(fit.label, fit.window, `the label at ${at}`);
    assert.isAtMost(fit.help, fit.window, `the bubble's button at ${at}`);
    assert.isAtLeast(fit.tabs, 96, `the tabs at ${at}`);
    assert.match(
      await label.innerText(),
      /Sign-out not finished|Unfinished|Odhlášení nedokončené|Nedokončeno/u,
      `the reason at ${width} px`,
    );
    if (width === 390) await reasonOpensTheBubble(strip, label);
    const shots = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
    if (shots !== undefined && shots !== "") {
      await strip.screenshot({
        path: NodePath.join(shots, `sign-out-unfinished-${lang}-${width}.png`),
      });
    }
  }
};
// Below 560 px the reason's button only opens the bubble, by click or by Enter, and Esc closes it:
// nothing about the account changes, and the bubble holds the sign-in.
const reasonOpensTheBubble = async (strip: Page, label: Locator) => {
  const reason = label.locator('[data-action="status-reason"]');
  const bubble = strip.locator('[data-bubble-item="network"]');
  // The warning's dot stays, before the reason.
  assert.isTrue(await reason.locator(".tabs__state-dot").isVisible());
  await reason.click();
  await bubble.waitFor();
  assert.strictEqual(await bubble.locator('[data-action="networks-sign-in"]').count(), 1);
  assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
  await strip.keyboard.press("Escape");
  await bubble.waitFor({ state: "detached" });
  // A second click on the same button closes it again, as "?" does.
  await reason.click();
  await bubble.waitFor();
  await reason.click();
  await bubble.waitFor({ state: "detached" });
  await reason.focus();
  await strip.keyboard.press("Enter");
  await bubble.waitFor();
  await strip.keyboard.press("Escape");
  await bubble.waitFor({ state: "detached" });
  assert.strictEqual(await label.count(), 1);
};
// The status column is hidden by default and only the person opens it (main.ts, setStatusShown);
// the test opens it as the person would, then reads the warning there.
const warned = async () => {
  const strip = await localPage(app, "view=unified-topbar");
  await strip.evaluate(() => window.lazurio.setStatusPanel(true));
  const column = await columnPage(app);
  return column.locator("[data-sign-out-unrevoked]");
};

describe("Lazurio App GEN4's sign-out whose token is neither kept nor revoked", () => {
  it("starts again without networks and still says the token was not revoked", async () => {
    await signInThroughBrowser();
    await app.close();
    // The next start is signed in, so its networks run and the sign-out starts the app again.
    leaveNetworks();
    await launch();
    blockRevocations();
    revokeStatus = 503;
    const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const strip = await localPage(app, "view=unified-topbar");
    void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    await ended;
    // The restart carries the warning, never the token.
    const restartLines = NodeFS.readFileSync(restartsFile(), "utf8");
    assert.include(restartLines, "--sign-out-unrevoked");
    assert.notInclude(restartLines, "refresh-");
    assert.isFalse(networksLeft());
    // The next process says it, in the strip's label and the column, with no token left to revoke.
    await launch();
    await labelSaysIt();
    const afterRestart = await warned();
    await afterRestart.waitFor();
    // Nothing tries again in this process: the sign-in expires on its own.
    const sentence = await afterRestart.innerText();
    assert.match(sentence, /expire on its own|vyprší samo/u);
    assert.notMatch(sentence, /try again|zkusí znovu/u);
    // The longer Czech words fit too: a new start in Czech reads the same mark.
    await app.close();
    await launch("cs");
    await labelSaysIt("cs");
    await app.close();
    await launch();
    assert.notInclude(output.join(""), "auth: signed in");
  });

  it("ends the warning once a later attempt in the same run revokes the token", async () => {
    // A sign-in ends the earlier warning; this run started signed out, so no restart follows.
    revokeStatus = 200;
    // The bubble's sign-in works: at 390 px, opened by the reason's button.
    await signInThroughBrowser(async (strip) => {
      await app.evaluate(({ BaseWindow }) => {
        const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
        main?.setSize(390, 800);
      });
      await strip.waitForFunction(() => innerWidth < 430);
      await strip.locator('[data-action="status-reason"]').click();
      await strip.locator('[data-bubble-item="network"] [data-action="networks-sign-in"]').click();
    });
    await (await warned()).waitFor({ state: "detached" });
    revokeStatus = 503;
    const strip = await localPage(app, "view=unified-topbar");
    await strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    const sameRun = await warned();
    await sameRun.waitFor();
    // This run still holds the token and tries again.
    assert.match(await sameRun.innerText(), /try again|zkusí znovu/u);
    // Auth answers again: the next attempt (every 15 s) revokes the token and the warning goes.
    revokeStatus = 200;
    await (await warned()).waitFor({ state: "detached" });
    assert.include(revocations, `refresh-${signIns}`);
  });
});
