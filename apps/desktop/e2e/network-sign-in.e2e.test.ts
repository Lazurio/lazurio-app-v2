// End-to-end: a first start with only the built-in list (no IT policy, no setting of the person's,
// no list from their account yet). The label at the end of the tab strip and the page in an
// Environment's place offer the sign-in with the Lazurio account. The test follows the address the app hands to the
// "system's browser" to a fake Lazurio Auth on the loopback, and the app reads the person's networks
// with a token of exactly the directory's scope. Auth answers 503 here, so the label says the read
// failed and offers it again: a list that changes starts the app again, which a test cannot follow.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, errors, type ElectronApplication } from "playwright-core";

import {
  DIRECTORY_SCOPE,
  directoryReads,
  signIns,
  startSignInIssuer,
  stopSignInIssuer,
} from "./sign-in-issuer.ts";
import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

// Nothing serves it, so its name does not resolve: the page of a network the app does not have.
const ENVIRONMENT = "https://launchpad.e2e.lazurio.io/";
let userData: string;
let app: ElectronApplication;
const output: Array<string> = [];

beforeAll(async () => {
  const issuer = await startSignInIssuer();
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
  await stopSignInIssuer();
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

// Bound only the diagnostic calls. Each read and the release can stall independently.
const boundedProbe = async <A>(operation: () => Promise<A>): Promise<A | null> => {
  const signal = AbortSignal.timeout(500);
  const deadline = Promise.withResolvers<null>();
  const expire = () => deadline.resolve(null);
  signal.addEventListener("abort", expire);
  try {
    return await Promise.race([operation(), deadline.promise]);
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", expire);
  }
};

// Keep the original window selection. Compare it with the owner of the measured page
// without guessing if multiple contents have the same address. Only sizes and flags
// cross back from the probe, never the address, page contents or window identifiers.
const checkStripWidth = async (
  strip: import("playwright-core").Page,
  name: string,
  width: number,
) => {
  const probe = await app.evaluateHandle(
    ({ BaseWindow, WebContentsView, webContents }, { wanted, address }) => {
      const windows = BaseWindow.getAllWindows();
      const main = windows.find((each) => each.getParentWindow() === null);
      const matches = webContents
        .getAllWebContents()
        .filter((contents) => contents.getURL() === address);
      const contents = matches.length === 1 ? matches[0] : undefined;
      const stripOf = (window: Electron.BaseWindow) =>
        window.contentView.children.find(
          (child) => child instanceof WebContentsView && child.webContents === contents,
        );
      const owner = windows.find(stripOf);
      const size = ({ width, height }: Electron.Rectangle) => [width, height];
      const measure = () => {
        const host = owner && !owner.isDestroyed() ? owner : undefined;
        const view = host && stripOf(host);
        return {
          selected: main && !main.isDestroyed() ? size(main.getBounds()) : null,
          owner: host ? size(host.getBounds()) : null,
          content: host ? size(host.contentView.getBounds()) : null,
          view: view ? size(view.getBounds()) : null,
          ownerVisible: host?.isVisible() ?? false,
          viewVisible: view?.getVisible() ?? false,
        };
      };
      const before = measure();
      main?.setSize(wanted, 800);
      const requested = measure();
      return () => ({
        windows: windows.length,
        matches: matches.length,
        selectedOwner: owner ? main === owner : null,
        before,
        requested,
        final: measure(),
      });
    },
    { wanted: width, address: strip.url() },
  );
  let cleanup: void | null;
  try {
    // A Playwright error can carry launch details. Keep only the failure category.
    const reason = await strip
      .waitForFunction((wanted) => Math.abs(innerWidth - wanted) < 40, width)
      .then(
        () => null,
        (error: unknown) => (error instanceof errors.TimeoutError ? "timeout" : "wait failed"),
      );
    if (reason !== null) {
      const [bounds, page] = await Promise.all([
        boundedProbe(() => probe.evaluate((read) => read())),
        boundedProbe(() =>
          strip.evaluate(() => ({ size: [innerWidth, innerHeight], hidden: document.hidden })),
        ),
      ]);
      throw new Error(
        `network-layout ${name} ${width}x800 ${reason} ${JSON.stringify({ bounds, page })}`,
      );
    }
  } finally {
    cleanup = await boundedProbe(() => probe.dispose());
  }
  // Report cleanup trouble only if there was no earlier failure to preserve.
  if (cleanup === null) throw new Error(`network-layout ${name} ${width}x800 cleanup failed`);
};

// The top bar at narrow and normal widths of the window: nothing wraps out of its 46 px, the label
// stays whole inside the window, and a tab keeps room to be read.
const fitsAtWidths = async (strip: import("playwright-core").Page, name: string) => {
  for (const width of [390, 600, 1280]) {
    await checkStripWidth(strip, name, width);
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
