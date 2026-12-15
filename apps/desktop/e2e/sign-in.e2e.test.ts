// End-to-end: an Environment's sign-in over Lazurio Auth and GitHub with the app's real guard
// (ADR 0002, review of #6). A local HTTPS server plays all three; the launch's switches
// --host-resolver-rules (their names to it, every other name nowhere) and
// --ignore-certificate-errors (its self-signed certificate) are this test's, not the app's.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The server's request and response types.
import type * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays the sites.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { coverIs } from "./cover.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const LAUNCHPAD = "https://launchpad.e2e.lazurio.io/";
const ENVIRONMENT = "https://env.e2e.lazurio.io";
const AUTH = "https://auth.lazurio.ai/realms/workspace";
const GITHUB = "https://github.com";
const GITHUB_LOGIN = `${GITHUB}/login`;
const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth?client_id=e2e";
const GOOGLE_HELP = "https://accounts.google.com/help";
const ORG_SSO_AUTH = "https://sso.corp.example/saml/login";
const GITHUB_PASSWORD_RESET = `${GITHUB}/password_reset`;
const EXTERNAL_HELP_LINK = "https://example.com/help";
const HOSTS = ["launchpad.e2e.lazurio.io", "env.e2e.lazurio.io", "auth.lazurio.ai", "github.com"];

let server: NodeHttps.Server;
let userData: string;
let app: ElectronApplication;
const output: Array<string> = [];
// Every request the sites served, as "METHOD host/path".
const requests: Array<string> = [];
const answered = new Map<string, PromiseWithResolvers<void>>();
const hang = Promise.withResolvers<void>();
let githubSession = false;
let environmentSession = false;
let refuseCallbackOnce = true;

// Resolves once a site has answered a request for the path.
const answeredFor = (path: string): Promise<void> => {
  const known = answered.get(path) ?? Promise.withResolvers<void>();
  answered.set(path, known);
  return known.promise;
};
const markAnswered = (path: string) => {
  const known = answered.get(path) ?? Promise.withResolvers<void>();
  answered.set(path, known);
  known.resolve();
};

const page = (response: NodeHttp.ServerResponse, title: string, body: string) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>${title}</title>${body}`);
};
const redirect = (response: NodeHttp.ServerResponse, status: number, location: string) => {
  response.writeHead(status, { location });
  response.end();
};

const serve = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  request.resume();
  const host = request.headers.host ?? "";
  const url = new URL(request.url ?? "/", `https://${host}`);
  const path = url.pathname;
  if (path === "/favicon.ico") {
    response.writeHead(404);
    response.end();
    return;
  }
  requests.push(`${request.method} ${host}${path}`);
  response.on("finish", () => markAnswered(path));
  const route = `${host}${path}`;
  switch (route) {
    case "launchpad.e2e.lazurio.io/":
      if (environmentSession) page(response, "Launchpad", `<p id="launchpad">launchpad</p>`);
      else redirect(response, 302, `${ENVIRONMENT}/oauth2/start`);
      return;
    case "env.e2e.lazurio.io/oauth2/start":
      redirect(
        response,
        302,
        `${AUTH}/protocol/openid-connect/auth?client_id=e2e&state=${url.searchParams.get("sso") === "1" ? "sso" : "s"}`,
      );
      return;
    case "env.e2e.lazurio.io/oauth2/callback":
      if (refuseCallbackOnce) {
        refuseCallbackOnce = false;
        response.writeHead(403, { "content-type": "text/plain" });
        response.end("403 Forbidden");
        return;
      }
      environmentSession = true;
      redirect(response, 302, LAUNCHPAD);
      return;
    case "auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth":
      redirect(
        response,
        303,
        `${AUTH}/broker/github/login?state=${url.searchParams.get("state") ?? "s"}`,
      );
      return;
    case "auth.lazurio.ai/realms/workspace/broker/github/login":
      redirect(
        response,
        303,
        `${GITHUB}/login/oauth/authorize?client_id=e2e&state=${url.searchParams.get("state") ?? "s"}`,
      );
      return;
    case "auth.lazurio.ai/realms/workspace/broker/github/endpoint":
      redirect(response, 302, `${ENVIRONMENT}/oauth2/callback?code=c&state=s`);
      return;
    case "auth.lazurio.ai/fail":
      // No content: the navigation ends without a page.
      response.writeHead(204);
      response.end();
      return;
    case "auth.lazurio.ai/hang":
      void hang.promise.then(() => {
        response.writeHead(204);
        response.end();
      });
      markAnswered("/hang/requested");
      return;
    case "github.com/login/oauth/authorize":
      if (url.searchParams.get("state") === "sso") redirect(response, 302, ORG_SSO_AUTH);
      else if (githubSession)
        redirect(response, 302, `${AUTH}/broker/github/endpoint?code=g&state=s`);
      else redirect(response, 302, "/login?return_to=%2Flogin%2Foauth%2Fauthorize");
      return;
    case "github.com/login":
      page(
        response,
        "Sign in to GitHub",
        [
          `<form id="password-form" method="post" action="/session"><button>Sign in</button></form>`,
          `<form id="wrong-password-form" method="post" action="/session?wrong=1"><button>Wrong password</button></form>`,
          `<a id="two-factor-link" href="/sessions/two-factor/app">Two-factor</a>`,
          `<form id="google-form" method="post" action="/sessions/social/google"><button>Continue with Google</button></form>`,
          `<form id="sso-form" method="post" action="/sessions/saml/sso"><button>SSO</button></form>`,
          `<a id="forgot-password" href="${GITHUB_PASSWORD_RESET}">Forgot password?</a>`,
          `<a id="google-help" href="${GOOGLE_HELP}">Google help</a>`,
          `<a id="external-help" href="${EXTERNAL_HELP_LINK}">External help</a>`,
        ].join(""),
      );
      return;
    case "github.com/sessions/social/google":
      redirect(response, 302, GOOGLE_AUTH);
      return;
    case "github.com/sessions/saml/sso":
      redirect(response, 302, ORG_SSO_AUTH);
      return;
    case "github.com/sessions/two-factor/app":
      page(
        response,
        "Two-factor authentication",
        `<p id="two-factor">Two-factor authentication</p><a id="two-factor-back" href="/login?return_to=%2Flogin%2Foauth%2Fauthorize">Back</a>`,
      );
      return;
    case "github.com/session":
      if (url.searchParams.get("wrong") === "1") {
        page(
          response,
          "Sign in to GitHub",
          `<p id="wrong-password">Incorrect username or password.</p><a id="back-to-login" href="/login?return_to=%2Flogin%2Foauth%2Fauthorize">Back</a>`,
        );
        return;
      }
      githubSession = true;
      redirect(response, 302, "/login/oauth/authorize?client_id=e2e&state=s");
      return;
    default:
      response.writeHead(404);
      response.end();
  }
};

beforeAll(async () => {
  const { cert, key } = selfSigned(HOSTS);
  server = NodeHttps.createServer({ cert, key }, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const rules = [
    ...HOSTS.map((host) => `MAP ${host} 127.0.0.1:${address.port}`),
    "MAP * ~NOTFOUND",
  ];

  userData = temporaryUserData();
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      // The status column, hidden by default, is what this test reads.
      "--show-status",
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: LAUNCHPAD,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
});

afterAll(async () => {
  hang.resolve();
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

// Resolves once the app has written the line to its standard output after the given mark.
const outputLine = (line: string, from: number): Promise<void> =>
  new Promise((resolve) => {
    const check = () => {
      if (!output.join("").slice(from).includes(line)) return;
      app.process().stdout?.off("data", check);
      resolve();
    };
    app.process().stdout?.on("data", check);
    check();
  });
const mark = () => output.join("").length;

// The main window's remote view, once it shows the address (origin and path) and stopped loading.
const remoteShows = (url: string): Promise<{ readonly url: string; readonly history: number }> =>
  app.evaluate(async ({ BaseWindow }, expected) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    const contents = view.webContents;
    const at = (address: string) => {
      const url = URL.parse(address);
      return url === null ? "" : `${url.origin}${url.pathname}`;
    };
    const shows = () => at(contents.getURL()) === expected && !contents.isLoading();
    if (!shows()) {
      await new Promise<void>((resolve) => {
        const check = () => {
          if (!shows()) return;
          contents.off("did-stop-loading", check);
          resolve();
        };
        contents.on("did-stop-loading", check);
        check();
      });
    }
    return { url: contents.getURL(), history: contents.navigationHistory.length() };
  }, url);

// Runs a script in the remote view's page, from the main process.
const inRemotePage = (script: string): Promise<unknown> =>
  app.evaluate(async ({ BaseWindow }, code) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    return view.webContents.executeJavaScript(code, true);
  }, script);

// Waits until the remote view has stopped loading, for a navigation that shows no page.
const remoteSettles = (): Promise<void> =>
  app.evaluate(async ({ BaseWindow }) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    const contents = view.webContents;
    if (!contents.isLoading()) return;
    await new Promise<void>((resolve) => contents.once("did-stop-loading", () => resolve()));
  });

// Cancels the remote view's navigation under way, as a stop or another navigation does. A page's
// window.stop() does not cancel a navigation the browser already runs, and Electron's
// executeJavaScript waits while the main frame loads.
const stopRemote = (): Promise<void> =>
  app.evaluate(async ({ BaseWindow }) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    const contents = view.webContents;
    const stopped = contents.isLoading()
      ? new Promise<void>((resolve) => contents.once("did-stop-loading", () => resolve()))
      : Promise.resolve();
    contents.stop();
    await stopped;
  });

// Reads the main window's remote and cover views, optionally waiting for the cover to appear.
const readViews = () =>
  app.evaluate(({ BaseWindow }) => {
    const views = BaseWindow.getAllWindows()[0]?.contentView.children ?? [];
    const remote = views[1] as Electron.WebContentsView | undefined;
    const cover = views[2] as Electron.WebContentsView | undefined;
    if (remote === undefined || cover === undefined) throw new Error("no remote or cover view");
    return {
      remoteVisible: remote.getVisible(),
      coverVisible: cover.getVisible(),
      coverUrl: cover.webContents.getURL(),
    };
  });

const waitForCover = (problem: string) => coverIs(app, { visible: true, problem });

const waitForCoverPage = async (problem: string): Promise<Page> => {
  const matchesProblem = (url: URL) => url.searchParams.get("problem") === problem;
  const existing = app.windows().find((window) => window.url().includes("#waiting"));
  if (existing !== undefined) {
    await existing.waitForURL(matchesProblem);
    return existing;
  }
  const candidate = app
    .windows()
    .find((window) => window.url() === "" || window.url() === "about:blank");
  if (candidate !== undefined) {
    await candidate.waitForURL(matchesProblem);
    return candidate;
  }
  throw new Error("no cover page");
};

// Keep only the last decision in this step. Never echo stdout, cover URLs or errors.
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      frame: Schema.Literals(["main", "sub"]),
      step: Schema.Literals(["Navigate", "Redirect", "WindowOpen"]),
      view: Schema.Literals(["Local", "Lazurio", "unknown"]),
      underWay: Schema.Literals(["Local", "Lazurio", "none"]),
      destination: Schema.Literals(["Local", "Lazurio", "Blocked", "SystemBrowser", "unchecked"]),
      reason: Schema.Literals([
        "parse-type",
        "parse-range",
        "parse-error",
        "parse-other",
        "local-host",
        "scheme",
        "credentials",
        "provider",
        "external",
        "unregistered",
        "window-policy",
        "view-mismatch",
      ]),
    }),
  ),
);

const lastRefusal = (since: number) => {
  const marker = "navigation refused ";
  const text = output.join("");
  const index = text.lastIndexOf(marker);
  if (index < since) return "none";
  const start = index + marker.length;
  const line = text.slice(start, start + 256).split(/\r?\n/u)[0];
  return Option.match(decodeRefusal(line), {
    onNone: () => "unreadable",
    onSome: (report) => JSON.stringify(report),
  });
};

// Exact length and order, without printing a request or its expected address on failure.
const assertRequestsSince = (from: number, expected: ReadonlyArray<string>) => {
  assert.strictEqual(requests.length - from, expected.length);
  for (const [index, entry] of expected.entries()) {
    assert.isTrue(requests[from + index] === entry, `Unexpected request at position ${index + 1}`);
  }
};

let step = "";
let since = 0;
beforeEach(() => {
  step = "not named";
  since = mark();
});
afterEach(async (context) => {
  if (context.task.result?.state !== "fail") return;
  const views = await readViews().then(
    (read) => `remote ${read.remoteVisible}, cover ${read.coverVisible}`,
    () => "unavailable",
  );
  process.stderr.write(`sign-in stopped at ${step}, ${views}, refusal ${lastRefusal(since)}\n`);
});

describe("Lazurio App GEN4 sign-in", () => {
  it("explains why GitHub sign-in opened once per sign-in, keeps return_to, and does not repeat on password error or 2FA", async () => {
    await answeredFor("/login");
    await remoteShows(GITHUB_LOGIN);

    const covered = await waitForCover("sign-in-required");
    assert.isFalse(covered.remoteVisible);
    assert.isTrue(covered.coverVisible);
    assert.include(covered.coverUrl, "problem=sign-in-required");

    const cover = await waitForCoverPage("sign-in-required");
    await cover.locator('main[data-problem="sign-in-required"]').waitFor();
    const text = await cover.locator("main").innerText();
    assert.match(text, /Sign in with GitHub|Přihlášení přes GitHub/u);
    assert.match(text, /Sign-in in the window ends|Přihlášení v okně po čase vyprší/u);
    assert.match(
      await cover.locator('[data-action="page-retry"]').innerText(),
      /Continue to sign-in|Pokračovat na přihlášení/u,
    );

    // Clicking Continue uncovers the intact login form without reloading and preserves return_to.
    const loginLoadsBeforeContinue = requests.filter(
      (request) => request === "GET github.com/login",
    ).length;
    await cover.locator('[data-action="page-retry"]').click();
    await cover.evaluate(() => window.lazurio.status());
    const uncovered = await readViews();
    assert.isTrue(uncovered.remoteVisible);
    assert.isFalse(uncovered.coverVisible);
    assert.strictEqual(
      requests.filter((request) => request === "GET github.com/login").length,
      loginLoadsBeforeContinue,
    );
    assert.strictEqual(
      (await remoteShows(GITHUB_LOGIN)).url,
      `${GITHUB_LOGIN}?return_to=%2Flogin%2Foauth%2Fauthorize`,
    );

    // A wrong-password response on /session and returning to /login do not show the cover again.
    await inRemotePage(`document.querySelector("#wrong-password-form").submit(); true`);
    await remoteShows(`${GITHUB}/session`);
    const afterWrongPassword = await readViews();
    assert.isTrue(afterWrongPassword.remoteVisible);
    assert.isFalse(afterWrongPassword.coverVisible);

    await inRemotePage(`document.querySelector("#back-to-login").click(); true`);
    assert.strictEqual(
      (await remoteShows(GITHUB_LOGIN)).url,
      `${GITHUB_LOGIN}?return_to=%2Flogin%2Foauth%2Fauthorize`,
    );
    const afterBackFromWrong = await readViews();
    assert.isTrue(afterBackFromWrong.remoteVisible);
    assert.isFalse(afterBackFromWrong.coverVisible);

    // A 2FA page under /sessions/ and returning to /login do not show the cover again.
    await inRemotePage(`document.querySelector("#two-factor-link").click(); true`);
    await remoteShows(`${GITHUB}/sessions/two-factor/app`);
    const afterTwoFactor = await readViews();
    assert.isTrue(afterTwoFactor.remoteVisible);
    assert.isFalse(afterTwoFactor.coverVisible);

    await inRemotePage(`document.querySelector("#two-factor-back").click(); true`);
    assert.strictEqual(
      (await remoteShows(GITHUB_LOGIN)).url,
      `${GITHUB_LOGIN}?return_to=%2Flogin%2Foauth%2Fauthorize`,
    );
    const afterBackFromTwoFactor = await readViews();
    assert.isTrue(afterBackFromTwoFactor.remoteVisible);
    assert.isFalse(afterBackFromTwoFactor.coverVisible);
  });

  it("explains why Google sign-in cannot finish in the window and still opens Forgot password in the browser", async () => {
    const beforeGoogle = mark();
    const googleRefused = outputLine(`lazurio-app-e2e refused main ${GOOGLE_AUTH}`, beforeGoogle);
    await inRemotePage(`document.querySelector("#google-form").submit(); true`);
    await googleRefused;

    const covered = await waitForCover("sign-in-provider");
    assert.isFalse(covered.remoteVisible);
    assert.isTrue(covered.coverVisible);
    assert.include(covered.coverUrl, "problem=sign-in-provider");
    assert.include(covered.coverUrl, "host=accounts.google.com");
    assert.notInclude(output.join("").slice(beforeGoogle), "lazurio-app-e2e system-browser");

    const cover = await waitForCoverPage("sign-in-provider");
    await cover.locator('main[data-problem="sign-in-provider"]').waitFor();
    const text = await cover.locator("main").innerText();
    assert.include(text, "Google");
    assert.match(text, /GitHub email and password|e-mailem a heslem k GitHubu/u);

    // Returning to GitHub uncovers the intact login page without reloading.
    await cover.locator('[data-action="page-retry"]').click();
    await cover.evaluate(() => window.lazurio.status());
    const uncovered = await readViews();
    assert.isTrue(uncovered.remoteVisible);
    assert.isFalse(uncovered.coverVisible);
    assert.strictEqual((await remoteShows(GITHUB_LOGIN)).url.split("?")[0], GITHUB_LOGIN);

    // "Forgot password?" on github.com still opens in the system browser without covering login.
    const beforeForgot = mark();
    const forgotOpened = outputLine(
      `lazurio-app-e2e system-browser ${GITHUB_PASSWORD_RESET}`,
      beforeForgot,
    );
    await inRemotePage(`document.querySelector("#forgot-password").click(); true`);
    await forgotOpened;
    const afterForgot = await readViews();
    assert.isTrue(afterForgot.remoteVisible);
    assert.isFalse(afterForgot.coverVisible);

    // Clicking a non-sign-in page on accounts.google.com opens the browser without covering login.
    const beforeGoogleHelp = mark();
    const googleHelpOpened = outputLine(
      `lazurio-app-e2e system-browser ${GOOGLE_HELP}`,
      beforeGoogleHelp,
    );
    await inRemotePage(`document.querySelector("#google-help").click(); true`);
    await googleHelpOpened;
    const afterGoogleHelp = await readViews();
    assert.isTrue(afterGoogleHelp.remoteVisible);
    assert.isFalse(afterGoogleHelp.coverVisible);

    // Redirecting from GitHub to a foreign host during sign-in shows the external sign-in cover
    // without opening the system browser, and Back to GitHub sign-in uncovers login intact.
    const beforeSso = mark();
    const ssoRefused = outputLine(`lazurio-app-e2e refused main ${ORG_SSO_AUTH}`, beforeSso);
    await inRemotePage(`document.querySelector("#sso-form").submit(); true`);
    await ssoRefused;

    const ssoCovered = await waitForCover("sign-in-external");
    assert.isFalse(ssoCovered.remoteVisible);
    assert.isTrue(ssoCovered.coverVisible);
    assert.include(ssoCovered.coverUrl, "problem=sign-in-external");
    assert.include(ssoCovered.coverUrl, "host=sso.corp.example");
    assert.include(ssoCovered.coverUrl, "back=1");
    assert.notInclude(output.join("").slice(beforeSso), "lazurio-app-e2e system-browser");

    const ssoCover = await waitForCoverPage("sign-in-external");
    await ssoCover.locator('main[data-problem="sign-in-external"]').waitFor();
    const ssoText = await ssoCover.locator("main").innerText();
    assert.include(ssoText, "sso.corp.example");
    assert.match(ssoText, /Organization's Admin|Admina své Organizace/u);
    assert.match(
      await ssoCover.locator('[data-action="page-retry"]').innerText(),
      /Back to GitHub sign-in|Zpět na přihlášení GitHubu/u,
    );

    const loginLoadsBeforeSsoBack = requests.filter(
      (request) => request === "GET github.com/login",
    ).length;
    await ssoCover.locator('[data-action="page-retry"]').click();
    await ssoCover.evaluate(() => window.lazurio.status());
    const afterSsoBack = await readViews();
    assert.isTrue(afterSsoBack.remoteVisible);
    assert.isFalse(afterSsoBack.coverVisible);
    assert.strictEqual(
      requests.filter((request) => request === "GET github.com/login").length,
      loginLoadsBeforeSsoBack,
    );
    assert.strictEqual(
      (await remoteShows(GITHUB_LOGIN)).url,
      `${GITHUB_LOGIN}?return_to=%2Flogin%2Foauth%2Fauthorize`,
    );

    // Clicking an ordinary link outside github.com still opens the browser without covering login.
    const beforeHelp = mark();
    const helpOpened = outputLine(
      `lazurio-app-e2e system-browser ${EXTERNAL_HELP_LINK}`,
      beforeHelp,
    );
    await inRemotePage(`document.querySelector("#external-help").click(); true`);
    await helpOpened;
    const afterHelp = await readViews();
    assert.isTrue(afterHelp.remoteVisible);
    assert.isFalse(afterHelp.coverVisible);
  });

  it("covers a 403 on /oauth2/callback and reloads the target Environment on Retry", async () => {
    const beforeSignIn = mark();
    const requestsBeforeSubmit = requests.length;
    step = "submitting the password";
    await inRemotePage(`document.querySelector("#password-form").submit(); true`);

    step = "waiting for the cover of the refused callback";
    const covered = await waitForCover("sign-in-callback-refused");
    assert.isFalse(covered.remoteVisible);
    assert.isTrue(covered.coverVisible);
    assert.isTrue(covered.coverUrl.includes("problem=sign-in-callback-refused"));

    step = "waiting for the cover's page of the refused callback";
    const cover = await waitForCoverPage("sign-in-callback-refused");
    await cover.locator('main[data-problem="sign-in-callback-refused"]').waitFor();
    const text = await cover.locator("main").innerText();
    assert.isTrue(/Sign-in did not finish|Přihlášení se nedokončilo/u.test(text));
    assert.isTrue(text.includes("403"));
    assertRequestsSince(requestsBeforeSubmit, [
      "POST github.com/session",
      "GET github.com/login/oauth/authorize",
      "GET auth.lazurio.ai/realms/workspace/broker/github/endpoint",
      "GET env.e2e.lazurio.io/oauth2/callback",
    ]);

    // Clicking Try again reloads the target Environment (not the expired /oauth2/callback) and finishes sign-in.
    const requestsBeforeRetry = requests.length;
    step = "clicking Try again";
    since = mark();
    await cover.locator('[data-action="page-retry"]').click();
    step = "waiting for the Launchpad after Try again";
    const shown = await remoteShows(LAUNCHPAD);
    const afterRetry = await readViews();
    assert.isTrue(afterRetry.remoteVisible);
    assert.isFalse(afterRetry.coverVisible);
    assertRequestsSince(requestsBeforeRetry, [
      "GET launchpad.e2e.lazurio.io/",
      "GET env.e2e.lazurio.io/oauth2/start",
      "GET auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth",
      "GET auth.lazurio.ai/realms/workspace/broker/github/login",
      "GET github.com/login/oauth/authorize",
      "GET auth.lazurio.ai/realms/workspace/broker/github/endpoint",
      "GET env.e2e.lazurio.io/oauth2/callback",
      "GET launchpad.e2e.lazurio.io/",
    ]);
    const signInOutput = output.join("").slice(beforeSignIn);
    assert.isFalse(signInOutput.includes("lazurio-app-e2e refused"));
    assert.isFalse(signInOutput.includes("navigation refused"));
    // The finished sign-in left no page of GitHub in the view's history.
    assert.strictEqual(shown.history, 1);
  });

  it("recovers to Overview without offering Back to GitHub sign-in when an initial Auth-to-GitHub chain redirects to SSO", async () => {
    const beforeChain = mark();
    const ssoRefused = outputLine(`lazurio-app-e2e refused main ${ORG_SSO_AUTH}`, beforeChain);
    await inRemotePage(`location.href = "${ENVIRONMENT}/oauth2/start?sso=1"; true`);
    await ssoRefused;

    const covered = await waitForCover("sign-in-external");
    assert.isFalse(covered.remoteVisible);
    assert.isTrue(covered.coverVisible);
    assert.include(covered.coverUrl, "problem=sign-in-external");
    assert.include(covered.coverUrl, "host=sso.corp.example");
    assert.notInclude(covered.coverUrl, "back=1");
    assert.notInclude(output.join("").slice(beforeChain), "lazurio-app-e2e system-browser");

    const cover = await waitForCoverPage("sign-in-external");
    await cover.locator('main[data-problem="sign-in-external"]').waitFor();
    const text = await cover.locator("main").innerText();
    assert.include(text, "sso.corp.example");
    assert.match(text, /Organization's Admin|Admina své Organizace/u);
    assert.notMatch(text, /return to GitHub|vraťte se na GitHub/u);
    assert.strictEqual(await cover.locator('[data-action="page-retry"]').count(), 0);
    assert.match(
      await cover.locator('[data-action="page-first"]').innerText(),
      /Back to the Overview|Zpět na Přehled/u,
    );

    // Clicking the primary Overview button recovers cleanly without uncovering an unrelated page or looping.
    const loadsBeforeBack = requests.filter(
      (request) => request === "GET launchpad.e2e.lazurio.io/",
    ).length;
    const reloaded = app.evaluate(async ({ BaseWindow }) => {
      const view = BaseWindow.getAllWindows()
        .flatMap((window) => window.contentView.children.slice(1))
        .find((child): child is Electron.WebContentsView => "webContents" in child);
      if (view === undefined) throw new Error("no remote view");
      await new Promise<void>((resolve) =>
        view.webContents.once("did-finish-load", () => resolve()),
      );
    });
    await cover.locator('[data-action="page-first"]').click();
    await reloaded;
    assert.strictEqual((await remoteShows(LAUNCHPAD)).url, LAUNCHPAD);
    assert.isAbove(
      requests.filter((request) => request === "GET launchpad.e2e.lazurio.io/").length,
      loadsBeforeBack,
    );
    const afterBack = await readViews();
    assert.isTrue(afterBack.remoteVisible);
    assert.isFalse(afterBack.coverVisible);
  });

  it("keeps opening external providers in the system browser once the sign-in ended", async () => {
    const beforeExternal = mark();
    const opened = outputLine(`lazurio-app-e2e system-browser ${GOOGLE_AUTH}`, beforeExternal);
    await inRemotePage(`location.href = "${GOOGLE_AUTH}"; true`);
    await opened;
    const views = await readViews();
    assert.isTrue(views.remoteVisible);
    assert.isFalse(views.coverVisible);
    assert.strictEqual((await remoteShows(LAUNCHPAD)).url, LAUNCHPAD);
  });

  it("shows GitHub's sign-in no longer once the sign-in ended", async () => {
    const refused = outputLine(`lazurio-app-e2e refused main ${GITHUB_LOGIN}`, mark());
    await inRemotePage(`location.href = "${GITHUB_LOGIN}"; true`);
    await refused;
    assert.strictEqual((await remoteShows(LAUNCHPAD)).url, LAUNCHPAD);
  });

  it("starts no sign-in with a navigation to Lazurio Auth that shows no page", async () => {
    await inRemotePage(`location.href = "https://auth.lazurio.ai/fail"; true`);
    await answeredFor("/fail");
    await remoteSettles();
    const refused = outputLine(`lazurio-app-e2e refused main ${GITHUB_LOGIN}`, mark());
    await inRemotePage(`location.href = "${GITHUB_LOGIN}"; true`);
    await refused;
    assert.strictEqual((await remoteShows(LAUNCHPAD)).url, LAUNCHPAD);
  });

  it("starts no sign-in with a navigation to Lazurio Auth that was cancelled", async () => {
    const loginsBefore = requests.filter((request) => request === "GET github.com/login").length;
    await inRemotePage(`location.href = "https://auth.lazurio.ai/hang"; true`);
    await answeredFor("/hang/requested");
    await stopRemote();
    const refused = outputLine(`lazurio-app-e2e refused main ${GITHUB_LOGIN}`, mark());
    await inRemotePage(`location.href = "${GITHUB_LOGIN}"; true`);
    await refused;
    assert.strictEqual((await remoteShows(LAUNCHPAD)).url, LAUNCHPAD);
    assert.strictEqual(
      requests.filter((request) => request === "GET github.com/login").length,
      loginsBefore,
    );
  });
});
