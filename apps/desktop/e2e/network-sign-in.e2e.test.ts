// End-to-end: a first start with only the built-in list (no IT policy, no setting of the person's,
// no list from their account yet). The label at the end of the tab strip and the page in an
// Environment's place offer the sign-in with the Lazurio account. The test follows the address the app hands to the
// "system's browser" to a fake Lazurio Auth on the loopback, and the app reads the person's networks
// with a token of exactly the directory's scope. Auth answers 503 here, so the label says the read
// failed and offers it again: a list that changes starts the app again, which a test cannot follow.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

// Nothing serves it, so its name does not resolve: the page of a network the app does not have.
const ENVIRONMENT = "https://launchpad.e2e.lazurio.io/";
const DIRECTORY_SCOPE = "lazurio-network-directory";

let auth: NodeHttp.Server;
let issuer: string;
let userData: string;
let app: ElectronApplication;
const output: Array<string> = [];
// Each read of the directory: the scope and audiences of the token it carried.
const directoryReads: Array<{ readonly scope: string; readonly aud: unknown }> = [];
let signIns = 0;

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
      sub: "e2e-person",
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
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await app.firstWindow();
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  auth?.closeAllConnections();
  await new Promise<void>((resolve) => auth?.close(() => resolve()));
});

// Resolves with the address the app handed to the system's browser after the mark.
const handedToBrowser = (from: number): Promise<string> =>
  new Promise((resolve) => {
    const check = () => {
      const match = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from));
      if (match?.[1] === undefined) return;
      app.process().stdout?.off("data", check);
      resolve(match[1]);
    };
    app.process().stdout?.on("data", check);
    check();
  });

// A screenshot of a local page, when the run asks for them.
const shot = async (page: import("playwright-core").Page, name: string) => {
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory !== undefined && directory !== "") {
    await page.screenshot({ path: NodePath.join(directory, name) });
  }
};

// The top bar at narrow and normal widths of the window: nothing wraps out of its 46 px, the label
// stays whole inside the window, and a tab keeps room to be read.
const fitsAtWidths = async (strip: import("playwright-core").Page, name: string) => {
  for (const width of [390, 600, 1280]) {
    await app.evaluate(({ BaseWindow }, wanted) => {
      const main = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      main?.setSize(wanted, 800);
    }, width);
    await strip.waitForFunction((wanted) => Math.abs(innerWidth - wanted) < 40, width);
    const fit = await strip.evaluate(() => ({
      height: document.querySelector(".tabs")?.scrollHeight ?? 0,
      label: document.querySelector(".tabs__label")?.getBoundingClientRect().right ?? Infinity,
      tabs: document.querySelector(".tabs__strip")?.clientWidth ?? 0,
      window: innerWidth,
    }));
    assert.isAtMost(fit.height, 46, `${name} at ${width} px`);
    assert.isAtMost(fit.label, fit.window, `${name} at ${width} px`);
    assert.isAtLeast(fit.tabs, 96, `${name} at ${width} px`);
    await shot(strip, `${name}-${width}.png`);
  }
};

describe("Lazurio App GEN4 at a first start without the Organization's network", () => {
  it("offers the account's sign-in in the strip's label and in the Environment's place", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    const network = strip.locator('[data-strip-label="network"][data-network-step="sign-in"]');
    await network.waitFor();
    assert.match(
      await network.locator(".tabs__state").innerText(),
      /Networks not connected|Sítě nepřipojené/u,
    );
    assert.strictEqual(await network.locator('[data-action="networks-sign-in"]').count(), 1);
    assert.strictEqual(await network.locator('[data-action="status-bubble"]').count(), 1);
    await fitsAtWidths(strip, "network-label-sign-in");
    const page = await localPage(app, "problem=network");
    await page.locator('main[data-problem="network"]').waitFor();
    assert.match(
      await page.locator("main").innerText(),
      /Sign in with Lazurio|Přihlásit se účtem Lazurio/u,
    );
    // Before first sign-in, Chromium's -105 stays out of the cover while Copy status keeps it.
    assert.strictEqual(await page.locator(".waiting__code").count(), 0);
    assert.notMatch(await page.locator("main").innerText(), /-105/u);
    const current = await page.evaluate(() => window.lazurio.status());
    assert.deepStrictEqual(current.page, { outcome: "failed", code: -105 });
    assert.strictEqual(await page.locator('[data-action="networks-sign-in"]').count(), 1);
    await shot(page, "network-page-sign-in.png");
    // In App status, Sign in with Lazurio is the primary action and Copy status is secondary.
    const shell = await columnPage(app);
    await shell.locator('[data-status="live"]').waitFor();
    await shell.evaluate(() => window.lazurio.setStatusPanel(true));
    const styles = await shell.evaluate(() => {
      const body = getComputedStyle(document.body);
      const signInButton = document.querySelector('[data-action="networks-sign-in"]');
      const copyButton = document.querySelector('[data-action="status-copy"]');
      if (signInButton === null || copyButton === null) return null;
      return {
        bodyText: body.color,
        bodySurface: body.backgroundColor,
        signInBackground: getComputedStyle(signInButton).backgroundColor,
        signInColor: getComputedStyle(signInButton).color,
        copyBackground: getComputedStyle(copyButton).backgroundColor,
        copyColor: getComputedStyle(copyButton).color,
      };
    });
    assert.isNotNull(styles);
    assert.strictEqual(styles.signInBackground, styles.bodyText);
    assert.strictEqual(styles.signInColor, styles.bodySurface);
    assert.strictEqual(styles.copyBackground, "rgba(0, 0, 0, 0)");
    assert.strictEqual(styles.copyColor, styles.bodyText);
    await shell.locator('[data-action="status-copy"]').click();
    await shell.locator('[data-copy-state="copied"]').waitFor();
    assert.include(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
      "Page: failed (-105)",
    );
    await shell.evaluate(() => window.lazurio.setStatusPanel(false));
  });

  it("signs in through the browser and reads the networks with exactly the directory's scope", async () => {
    const bar = await localPage(app, "view=unified-topbar");
    const shell = await columnPage(app);
    const from = output.join("").length;
    await bar.locator('[data-action="networks-sign-in"]').click();
    const address = await handedToBrowser(from);
    // While the sign-in waits, the label says so, and its address can be copied for another browser.
    await bar.locator('[data-action="networks-copy-sign-in"]').waitFor();
    // Both the cover page and App status reflect the in-progress sign-in without a second click.
    const page = await localPage(app, "problem=network");
    await page.locator('[data-action="networks-sign-in"][disabled]').waitFor();
    assert.match(
      await page.locator('[data-action="networks-sign-in"]').innerText(),
      /Finish the sign-in in your browser|Dokončete přihlášení v prohlížeči/u,
    );
    await shell.evaluate(() => window.lazurio.setStatusPanel(true));
    await shell.locator('[data-action="networks-sign-in"][disabled]').waitFor();
    await shell.locator('[data-action="networks-sign-in-elsewhere"][disabled]').waitFor();
    await shell.locator("[data-networks-signing-in]").waitFor();
    assert.match(
      await shell.locator("[data-networks-signing-in]").innerText(),
      /Finish the sign-in in your browser|Dokončete přihlášení v prohlížeči/u,
    );
    assert.strictEqual(await shell.locator('[data-action="networks-copy-sign-in"]').count(), 1);
    await shell.evaluate(() => window.lazurio.setStatusPanel(false));
    // A concurrent IPC sign-in request while the label's attempt waits is refused and keeps the
    // running attempt and its copyable address intact.
    const concurrent = await page.evaluate(() =>
      window.lazurio.signIn().then(
        () => "resolved",
        () => "refused",
      ),
    );
    assert.strictEqual(concurrent, "refused");
    assert.strictEqual(await bar.locator('[data-action="networks-copy-sign-in"]').count(), 1);
    await fitsAtWidths(bar, "network-label-signing-in");
    await bar.locator('[data-action="networks-copy-sign-in"]').click();
    await bar
      .locator('[data-action="networks-copy-sign-in"]', { hasText: /Copied|Zkopírováno/u })
      .waitFor();
    assert.strictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), address);
    // The person signs in in the system's browser, which comes back to the app's loopback.
    // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
    await fetch(address);
    // Auth's directory is out of reach: the label says so and offers the read again.
    const notRead = bar.locator('[data-strip-label="network"][data-network-step="not-read"]');
    await notRead.waitFor();
    assert.match(
      await notRead.locator(".tabs__state").innerText(),
      /Networks not read|Sítě se nenačetly/u,
    );
    assert.match(
      await notRead.locator('[data-action="networks-sign-in"]').innerText(),
      /Try again|Zkusit znovu/u,
    );
    // Once signed in, the network cover shows the error code again when the load still fails.
    await page.locator(".waiting__code").waitFor();
    assert.match(await page.locator(".waiting__code").innerText(), /-105/u);
    await shot(bar, "network-label-not-read.png");
    // The attempt ended: nothing to copy any more.
    assert.strictEqual(await bar.locator('[data-action="networks-copy-sign-in"]').count(), 0);
    assert.strictEqual(signIns, 1);
    assert.deepStrictEqual(directoryReads, [{ scope: DIRECTORY_SCOPE, aud: DIRECTORY_SCOPE }]);
  });
});
