// End-to-end: the sign-in for a browser elsewhere (AuthClient.signInElsewhere). The status column's
// "Sign in in another browser" opens no browser here and offers the address with prompt=login,
// which the column copies. The other computer's browser signs in and stops at its own 127.0.0.1,
// which the test plays by not following the redirect; the person pastes that return address into
// the column, which finishes the sign-in here. A fake Lazurio Auth on the loopback signs in.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const ENVIRONMENT = "https://launchpad.e2e.lazurio.io/";
const DIRECTORY_SCOPE = "lazurio-network-directory";

let auth: NodeHttp.Server;
let issuer: string;
let userData: string;
let app: ElectronApplication;
const output: Array<string> = [];
const directoryReads: Array<{ readonly scope: string; readonly aud: unknown }> = [];
let signIns = 0;
// The account the next sign-in brings.
let subject = "e2e-person";

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<
    string,
    unknown
  >;
const nonces = new Map<string, string>();

// Unsigned tokens, as the app takes them from the token endpoint (AuthClient checks their claims).
const idToken = (nonce: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: "lazurio-app",
      azp: "lazurio-app",
      sub: subject,
      name: subject === "e2e-person" ? "Bob Novák" : "Alena Dvořáková",
      nonce,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");
// A refresh with exactly one of the app's scopes gets that scope and its one audience.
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
      const scope = form.get("scope") ?? `openid lazurio-device-entry ${DIRECTORY_SCOPE}`;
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
      response.writeHead(200);
      response.end();
      return;
    case "GET /lazurio-network-directory/networks": {
      const claims = claimsOf((request.headers.authorization ?? "").replace(/^Bearer /u, ""));
      directoryReads.push({ scope: String(claims["scope"]), aud: claims["aud"] });
      return json(response, 503, { error: "network_directory_unavailable" });
    }
    default:
      response.writeHead(404);
      response.end();
  }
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

// The app in the system's language, or in the one given.
const launch = async (lang?: string) => {
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--show-status",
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
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await app.firstWindow();
};

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  auth?.closeAllConnections();
  await new Promise<void>((resolve) => auth?.close(() => resolve()));
});

// Resolves with the address the app offered for a browser elsewhere.
const offered = (): Promise<string> =>
  new Promise((resolve) => {
    const check = () => {
      const match = /lazurio-app-e2e sign-in-offered (\S+)/u.exec(output.join(""));
      if (match?.[1] === undefined) return;
      app.process().stdout?.off("data", check);
      resolve(match[1]);
    };
    app.process().stdout?.on("data", check);
    check();
  });

// The other computer's browser: it signs in at Auth and ends at the return address, which on that
// computer's own loopback loads nothing; the person brings it here and pastes it into the column.
const signInOnAnotherComputer = async (address: string) => {
  // @effect-diagnostics-next-line globalFetch:off - The other computer's browser, outside the app and Effect.
  const answer = await fetch(address, { redirect: "manual" });
  const ended = answer.headers.get("location") ?? "";
  assert.strictEqual(new URL(ended).hostname, "127.0.0.1");
  const shell = await columnPage(app);
  await shell.locator('input[name="return-address"]').fill(ended);
  await shell.locator('[data-action="networks-finish-sign-in"]').click();
  // Signed in, the column no longer offers a sign-in.
  await shell.locator('[data-action="networks-sign-in-elsewhere"]').waitFor({ state: "detached" });
};

// The strip with the status column closed, at narrow and normal widths, as network-sign-in checks:
// nothing wraps out of its 46 px, the label and its "?" stay inside the window, a tab keeps 96 px,
// and the label says why.
const fitsWithReason = async (strip: Page, lang: string) => {
  await strip.evaluate(() => window.lazurio.setStatusPanel(false));
  const label = strip.locator('[data-strip-label="network"][data-network-step="other-account"]');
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
    const at = `${lang} at ${width} px: ${JSON.stringify(fit)}`;
    assert.isAtMost(fit.height, 46, `the strip, ${at}`);
    assert.isAtMost(fit.label, fit.window, `the label, ${at}`);
    assert.isAtMost(fit.help, fit.window, `the bubble's button, ${at}`);
    assert.isAtLeast(fit.tabs, 96, `the tabs, ${at}`);
    // At every width the label says why: in a narrow strip its action carries the reason.
    assert.match(await label.innerText(), /account|účet/u, `the reason, ${at}`);
    if (width === 390) {
      // The reason's button only opens the bubble, by click or Enter, and Esc closes it: the
      // account stays signed in, and the bubble holds the sign-out and "Got it".
      const reason = label.locator('[data-action="status-reason"]');
      const bubble = strip.locator('[data-bubble-item="network"]');
      const before = output.join("").length;
      // The warning's dot stays, before the reason.
      assert.isTrue(await reason.locator(".tabs__state-dot").isVisible());
      await reason.click();
      await bubble.waitFor();
      assert.strictEqual(await bubble.locator('[data-action="account-sign-in-again"]').count(), 1);
      assert.strictEqual(await bubble.locator('[data-action="account-notice-dismiss"]').count(), 1);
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
      assert.notInclude(output.join("").slice(before), "auth: signed out");
      assert.strictEqual(await label.count(), 1);
    }
    const shots = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
    if (shots !== undefined && shots !== "") {
      await strip.screenshot({ path: NodePath.join(shots, `other-account-${lang}-${width}.png`) });
    }
  }
};

describe("Lazurio App GEN4's sign-in in another browser", () => {
  it("opens no browser here, copies the address, and finishes with the return address pasted from another computer", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    const shell = await columnPage(app);
    await shell.locator('[data-action="networks-sign-in-elsewhere"]').click();
    const address = await offered();
    assert.strictEqual(new URL(address).searchParams.get("prompt"), "login");
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
    // Starting sign-in from App status reflects in the tab strip too, while keeping the elsewhere form.
    await strip.locator('[data-action="networks-copy-sign-in"]').waitFor();
    assert.match(await strip.locator(".tabs__state").innerText(), /Signing in|Přihlašování/u);
    assert.strictEqual(await shell.locator("[data-networks-signing-in]").count(), 0);
    await shell.locator('[data-action="networks-copy-sign-in"]').click();
    await shell.waitForFunction(() => true);
    assert.strictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), address);
    // A wrong address finishes nothing and says so.
    await shell.locator("[data-sign-in-elsewhere]").waitFor();
    await shell
      .locator('input[name="return-address"]')
      .fill("http://127.0.0.1:1/callback/wrong?code=x");
    await shell.locator('[data-action="networks-finish-sign-in"]').click();
    await shell.locator("[data-return-wrong]").waitFor();
    const shots = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
    if (shots !== undefined && shots !== "") {
      await shell.locator("[data-networks-sign-in]").screenshot({
        path: NodePath.join(shots, "sign-in-elsewhere-column.png"),
      });
    }
    await signInOnAnotherComputer(address);
    assert.strictEqual(signIns, 1);
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
  });

  it("says in the strip's label that another account than last time signed in, with its name", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    await strip.evaluate(() => window.lazurio.signOut());
    subject = "e2e-person-2";
    const shell = await columnPage(app);
    const from = output.join("").length;
    await shell.locator('[data-action="networks-sign-in-elsewhere"]').click();
    const offeredNow = await new Promise<string>((resolve) => {
      const check = () => {
        const match = /lazurio-app-e2e sign-in-offered (\S+)/u.exec(output.join("").slice(from));
        if (match?.[1] === undefined) return;
        app.process().stdout?.off("data", check);
        resolve(match[1]);
      };
      app.process().stdout?.on("data", check);
      check();
    });
    await signInOnAnotherComputer(offeredNow);
    const label = strip.locator('[data-strip-label="network"][data-network-step="other-account"]');
    await label.waitFor();
    assert.match(
      await label.innerText(),
      /A different account than last time|jiný účet než minule/u,
    );
    await label.locator('[data-action="status-bubble"]').click();
    const bubble = strip.locator('[data-bubble-item="network"]');
    await bubble.waitFor();
    assert.match(await bubble.innerText(), /Alena Dvořáková/u);
    assert.strictEqual(await bubble.locator('[data-action="account-sign-in-again"]').count(), 1);
    await strip.keyboard.press("Escape");
    await fitsWithReason(strip, "en");
    // The longer Czech words fit too: a new start in Czech keeps the notice, sealed with the session.
    await app.close();
    await launch("cs");
    const czech = await localPage(app, "view=unified-topbar");
    const czechLabel = czech.locator(
      '[data-strip-label="network"][data-network-step="other-account"]',
    );
    await czechLabel.waitFor();
    assert.match(await czechLabel.innerText(), /Jiný účet|jiný účet/u);
    await fitsWithReason(czech, "cs");
    // "Got it" in the bubble closes the notice, the bubble opened at 390 px by the reason's button.
    await app.evaluate(({ BaseWindow }) => {
      const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      main?.setSize(390, 800);
    });
    await czech.waitForFunction(() => innerWidth < 430);
    await czechLabel.locator('[data-action="status-reason"]').click();
    await czech.locator('[data-action="account-notice-dismiss"]').click();
    await czechLabel.waitFor({ state: "detached" });
    assert.strictEqual(await czech.locator('[data-network-step="other-account"]').count(), 0);
  });
});
