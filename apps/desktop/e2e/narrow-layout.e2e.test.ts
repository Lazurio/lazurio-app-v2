// End-to-end: at 390 px the tab strip with the sign-in copy button never overflows or hides "?"
// and keeps at least a 96 px tab; below 640 px the App status panel takes the full window width
// with "Close" and hides the squeezed page and strip until closed.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Plain HTTP servers play the page and Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolving the desktop app path on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let pageServer: NodeHttp.Server;
let authServer: NodeHttp.Server;
let userData: string;
let app: ElectronApplication;
let column: Page;
let strip: Page;

const listen = async (server: NodeHttp.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return address.port;
};

const setWindowSize = (width: number, height = 760) =>
  app.evaluate(
    ({ BaseWindow }, size) => {
      const win = BaseWindow.getAllWindows()[0];
      if (win === undefined) throw new Error("no window");
      win.setContentSize(size.width, size.height);
    },
    { width, height },
  );

const layoutState = () =>
  app.evaluate(({ BaseWindow }) => {
    const win = BaseWindow.getAllWindows()[0];
    if (win === undefined) throw new Error("no window");
    const children = win.contentView.children.filter(
      (child): child is Electron.WebContentsView => "webContents" in child,
    );
    const local = children[0];
    const remote = children[1];
    const tabs = children.find((child) =>
      child.webContents.getURL().includes("view=unified-topbar"),
    );
    if (local === undefined || remote === undefined || tabs === undefined) {
      throw new Error("missing views");
    }
    return {
      content: win.contentView.getBounds(),
      localVisible: local.getVisible(),
      localBounds: local.getBounds(),
      remoteVisible: remote.getVisible(),
      remoteBounds: remote.getBounds(),
      stripVisible: tabs.getVisible(),
      stripBounds: tabs.getBounds(),
    };
  });

beforeAll(async () => {
  pageServer = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Overview</title><p>overview</p>");
  });
  const pagePort = await listen(pageServer);

  let issuer = "";
  authServer = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", issuer);
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const authPort = await listen(authServer);
  issuer = `http://127.0.0.1:${authPort}/realms/workspace`;

  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `http://127.0.0.1:${pagePort}/`,
      LAZURIO_APP_E2E_NETWORK_MISSING: "true",
      LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
    },
  });
  await app.firstWindow();
  column = await columnPage(app);
  strip = await localPage(app, "view=unified-topbar");
  await column.locator('main[data-status="live"]').waitFor({ state: "attached" });
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  pageServer?.closeAllConnections();
  authServer?.closeAllConnections();
  await Promise.all([
    new Promise<void>((resolve) => pageServer?.close(() => resolve())),
    new Promise<void>((resolve) => authServer?.close(() => resolve())),
  ]);
});

describe("Lazurio App GEN4 in a narrow window", () => {
  it("keeps the 390 px strip free of scrollbars with a >= 96 px tab and visible ? while signing in", async () => {
    await setWindowSize(390, 760);
    await strip.locator('[data-action="networks-sign-in"]').click();
    const copyButton = strip.locator(
      '[data-strip-label="network"] [data-action="networks-copy-sign-in"]',
    );
    await copyButton.waitFor({ state: "visible" });

    const measureStrip = () =>
      strip.evaluate(() => {
        const doc = document.documentElement;
        const tab = document.querySelector<HTMLElement>(".tabs__strip");
        const help = document.querySelector<HTMLElement>('[data-action="status-bubble"]');
        const copy = document.querySelector<HTMLElement>(
          '[data-strip-label="network"] [data-action="networks-copy-sign-in"]',
        );
        return {
          clientWidth: doc.clientWidth,
          scrollWidth: doc.scrollWidth,
          clientHeight: doc.clientHeight,
          scrollHeight: doc.scrollHeight,
          tabWidth: tab?.getBoundingClientRect().width ?? 0,
          helpRect: help?.getBoundingClientRect().toJSON() as
            | { x: number; width: number; height: number }
            | undefined,
          copyText: copy?.innerText.trim() ?? "",
          copyAriaLabel: copy?.getAttribute("aria-label") ?? "",
        };
      });

    const beforeCopy = await measureStrip();
    assert.strictEqual(beforeCopy.clientWidth, 390);
    assert.isAtMost(beforeCopy.scrollWidth, beforeCopy.clientWidth);
    assert.isAtMost(beforeCopy.scrollHeight, beforeCopy.clientHeight);
    assert.isAtLeast(beforeCopy.tabWidth, 96);
    assert.isDefined(beforeCopy.helpRect);
    assert.isAtLeast(beforeCopy.helpRect?.x ?? -1, 0);
    assert.isAtMost((beforeCopy.helpRect?.x ?? 999) + (beforeCopy.helpRect?.width ?? 0), 390);
    assert.isAbove(beforeCopy.helpRect?.height ?? 0, 0);
    assert.match(beforeCopy.copyText, /^(Copy|Kopírovat)$/u);
    assert.match(beforeCopy.copyAriaLabel, /^(Copy address|Kopírovat adresu)$/u);

    // Inside the "?" bubble the full label stays visible even at 390 px.
    await strip.locator('[data-action="status-bubble"]').click();
    const bubbleCopy = strip.locator('[data-status-bubble] [data-action="networks-copy-sign-in"]');
    await bubbleCopy.waitFor({ state: "visible" });
    assert.match((await bubbleCopy.innerText()).trim(), /^(Copy address|Kopírovat adresu)$/u);
    await strip.locator('[data-action="status-bubble-close"]').click();

    // At and right above the 560 px wide-strip threshold the state text yields before "?",
    // so "?" and the >= 96 px tab never clip at any width.
    for (const width of [559, 560, 565, 600]) {
      await setWindowSize(width, 760);
      await strip.waitForFunction((want) => document.documentElement.clientWidth === want, width);
      const measured = await measureStrip();
      assert.isAtMost(measured.scrollWidth, measured.clientWidth, `width ${width} scrollWidth`);
      assert.isAtMost(measured.scrollHeight, measured.clientHeight, `width ${width} scrollHeight`);
      assert.isAtLeast(measured.tabWidth, 96, `width ${width} tabWidth`);
      assert.isAtLeast(measured.helpRect?.x ?? -1, 0, `width ${width} help x`);
      assert.isAtMost(
        (measured.helpRect?.x ?? 999) + (measured.helpRect?.width ?? 0),
        width,
        `width ${width} help right edge`,
      );
      assert.isAbove(measured.helpRect?.height ?? 0, 0, `width ${width} help height`);
    }

    // Back at 390 px: after clicking Copy, "Copied" / "Zkopírováno" also fits without overflow.
    await setWindowSize(390, 760);
    await strip.waitForFunction(() => document.documentElement.clientWidth === 390);
    await copyButton.click();
    await strip.waitForFunction(() => {
      const copy = document.querySelector<HTMLElement>(
        '[data-strip-label="network"] [data-action="networks-copy-sign-in"]',
      );
      return /^(Copied|Zkopírováno)$/u.test(copy?.innerText.trim() ?? "");
    });
    const afterCopy = await measureStrip();
    assert.isAtMost(afterCopy.scrollWidth, afterCopy.clientWidth);
    assert.isAtMost(afterCopy.scrollHeight, afterCopy.clientHeight);
    assert.isAtLeast(afterCopy.tabWidth, 96);
    assert.isAtMost((afterCopy.helpRect?.x ?? 999) + (afterCopy.helpRect?.width ?? 0), 390);
  });

  it("shows App status full-width with Close below 640 px and as a side column with Hide at 640 px", async () => {
    await setWindowSize(390, 760);
    await column.evaluate(() => window.lazurio.setStatusPanel(true));
    await column.locator('main[data-status-layout="full"]').waitFor({ state: "visible" });

    const at390 = await layoutState();
    assert.isTrue(at390.localVisible);
    assert.strictEqual(at390.localBounds.x, 0);
    assert.strictEqual(at390.localBounds.width, 390);
    assert.isFalse(at390.stripVisible);
    assert.isFalse(at390.remoteVisible);
    assert.match(
      (await column.locator('[data-action="status-hide"]').innerText()).trim(),
      /^(Close|Zavřít)$/u,
    );

    await setWindowSize(639, 760);
    await column.locator('main[data-status-layout="full"]').waitFor({ state: "visible" });
    const at639 = await layoutState();
    assert.strictEqual(at639.localBounds.width, 639);
    assert.isFalse(at639.stripVisible);

    await setWindowSize(640, 760);
    await column.locator('main[data-status-layout="column"]').waitFor({ state: "visible" });
    const at640 = await layoutState();
    assert.isTrue(at640.localVisible);
    assert.strictEqual(at640.localBounds.width, 360);
    assert.isTrue(at640.stripVisible);
    assert.strictEqual(at640.stripBounds.width, 280);
    assert.isTrue(at640.remoteVisible);
    assert.match(
      (await column.locator('[data-action="status-hide"]').innerText()).trim(),
      /^(Hide|Skrýt)$/u,
    );
    // At the 640 px transition with App status open, the 280 px strip must keep both the copy
    // action and "?" unclipped and reachable.
    await strip.waitForFunction(() => document.documentElement.clientWidth === 280);
    const stripAt640 = await strip.evaluate(() => {
      const doc = document.documentElement;
      const help = document.querySelector<HTMLElement>('[data-action="status-bubble"]');
      const copy = document.querySelector<HTMLElement>(
        '[data-strip-label="network"] [data-action="networks-copy-sign-in"]',
      );
      return {
        clientWidth: doc.clientWidth,
        scrollWidth: doc.scrollWidth,
        clientHeight: doc.clientHeight,
        scrollHeight: doc.scrollHeight,
        helpRect: help?.getBoundingClientRect().toJSON() as
          | { x: number; width: number; height: number }
          | undefined,
        copyRect: copy?.getBoundingClientRect().toJSON() as
          | { x: number; width: number; height: number }
          | undefined,
      };
    });
    assert.strictEqual(stripAt640.clientWidth, 280);
    assert.isAtMost(stripAt640.scrollWidth, 280);
    assert.isAtMost(stripAt640.scrollHeight, stripAt640.clientHeight);
    assert.isAtLeast(stripAt640.copyRect?.x ?? -1, 0);
    assert.isAtMost((stripAt640.copyRect?.x ?? 999) + (stripAt640.copyRect?.width ?? 0), 280);
    assert.isAtLeast(stripAt640.helpRect?.x ?? -1, 0);
    assert.isAtMost((stripAt640.helpRect?.x ?? 999) + (stripAt640.helpRect?.width ?? 0), 280);
    assert.isAbove(stripAt640.helpRect?.height ?? 0, 0);
    await strip.locator('[data-action="status-bubble"]').click();
    await strip.locator("[data-status-bubble]").waitFor({ state: "visible" });
    await strip.locator('[data-action="status-bubble-close"]').click();

    // Closing from the full-width layout restores the strip and remote page across all 390 px.
    await setWindowSize(390, 760);
    await column.locator('main[data-status-layout="full"]').waitFor({ state: "visible" });
    await column.locator('[data-action="status-hide"]').click();
    await column.waitForFunction(
      () => document.querySelector("main")?.getAttribute("data-status-layout") === "column",
    );
    const closed = await layoutState();
    assert.isFalse(closed.localVisible);
    assert.isTrue(closed.stripVisible);
    assert.strictEqual(closed.stripBounds.width, 390);
    assert.isTrue(closed.remoteVisible);
    assert.strictEqual(closed.remoteBounds.width, 390);
  });

  it("sweeps 390 to 800 px in 10 px steps in both CS and EN with ? inside the strip", async () => {
    const widths: Array<number> = [559];
    for (let width = 390; width <= 800; width += 10) widths.push(width);
    const pageAddress = pageServer.address();
    const authAddress = authServer.address();
    if (
      pageAddress === null ||
      typeof pageAddress === "string" ||
      authAddress === null ||
      typeof authAddress === "string"
    ) {
      throw new Error("missing server address");
    }
    const pageUrl = `http://127.0.0.1:${pageAddress.port}/`;
    const authIssuer = `http://127.0.0.1:${authAddress.port}/realms/workspace`;
    for (const locale of [
      {
        lang: "cs",
        envLang: "cs_CZ.UTF-8",
        shortCopy: "Kopírovat",
        wideState: "Přihlášení v prohlížeči",
      },
      {
        lang: "en",
        envLang: "en_US.UTF-8",
        shortCopy: "Copy",
        wideState: "Signing in in your browser",
      },
    ] as const) {
      const localeUserData = temporaryUserData();
      const env = { ...process.env };
      delete env["ELECTRON_RUN_AS_NODE"];
      const localeApp = await _electron.launch({
        args: [NodePath.resolve(import.meta.dirname, ".."), `--lang=${locale.lang}`],
        chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
        env: {
          ...env,
          LANG: locale.envLang,
          LC_ALL: locale.envLang,
          LAZURIO_APP_E2E: "true",
          LAZURIO_APP_E2E_USER_DATA: localeUserData,
          LAZURIO_APP_E2E_REMOTE_URL: pageUrl,
          LAZURIO_APP_E2E_NETWORK_MISSING: "true",
          LAZURIO_APP_E2E_AUTH_ISSUER: authIssuer,
        },
      });
      try {
        await localeApp.firstWindow();
        const localeStrip = await localPage(localeApp, "view=unified-topbar");
        await localeStrip.locator('[data-action="networks-sign-in"]').click();
        await localeStrip
          .locator('[data-strip-label="network"] [data-action="networks-copy-sign-in"]')
          .waitFor({ state: "visible" });
        for (const width of widths) {
          await localeApp.evaluate(({ BaseWindow }, nextWidth) => {
            BaseWindow.getAllWindows()[0]?.setContentSize(nextWidth, 760);
          }, width);
          await localeStrip.waitForFunction(
            (want) => document.documentElement.clientWidth === want,
            width,
          );
          const measured = await localeStrip.evaluate(() => {
            const doc = document.documentElement;
            const tab = document.querySelector<HTMLElement>(".tabs__strip");
            const help = document.querySelector<HTMLElement>('[data-action="status-bubble"]');
            const stateText = document.querySelector<HTMLElement>(".tabs__state-text");
            const copy = document.querySelector<HTMLElement>(
              '[data-strip-label="network"] [data-action="networks-copy-sign-in"]',
            );
            return {
              clientWidth: doc.clientWidth,
              scrollWidth: doc.scrollWidth,
              clientHeight: doc.clientHeight,
              scrollHeight: doc.scrollHeight,
              tabWidth: tab?.getBoundingClientRect().width ?? 0,
              helpRect: help?.getBoundingClientRect().toJSON() as
                | { x: number; width: number; height: number }
                | undefined,
              copyRect: copy?.getBoundingClientRect().toJSON() as
                | { x: number; width: number; height: number }
                | undefined,
              stateLabel: stateText?.getAttribute("aria-label") ?? "",
              copyText: copy?.innerText.trim() ?? "",
            };
          });
          assert.isAtMost(
            measured.scrollWidth,
            measured.clientWidth,
            `${locale.lang} ${width} scrollWidth`,
          );
          assert.isAtMost(
            measured.scrollHeight,
            measured.clientHeight,
            `${locale.lang} ${width} scrollHeight`,
          );
          assert.isAtLeast(measured.tabWidth, 96, `${locale.lang} ${width} tabWidth`);
          assert.isAtLeast(measured.copyRect?.x ?? -1, 0, `${locale.lang} ${width} copy x`);
          assert.isAtMost(
            (measured.copyRect?.x ?? 999) + (measured.copyRect?.width ?? 0),
            width,
            `${locale.lang} ${width} copy right edge`,
          );
          assert.isAtLeast(measured.helpRect?.x ?? -1, 0, `${locale.lang} ${width} help x`);
          assert.isAtMost(
            (measured.helpRect?.x ?? 999) + (measured.helpRect?.width ?? 0),
            width,
            `${locale.lang} ${width} help right edge`,
          );
          assert.isAbove(measured.helpRect?.height ?? 0, 0, `${locale.lang} ${width} help height`);
          assert.strictEqual(
            measured.stateLabel,
            locale.wideState,
            `${locale.lang} ${width} aria-label`,
          );
          if (width < 560) {
            assert.strictEqual(measured.copyText, locale.shortCopy, `${locale.lang} ${width} copy`);
          }
        }
        // Also sweep 390-800 px in 10 px steps with App status open in both CS and EN: below 640 px
        // the status panel takes the full width and hides the strip; from 640 px up, Copy and "?"
        // stay inside the strip.
        const localeColumn = await columnPage(localeApp);
        await localeColumn.evaluate(() => window.lazurio.setStatusPanel(true));
        for (let width = 390; width <= 800; width += 10) {
          await localeApp.evaluate(({ BaseWindow }, nextWidth) => {
            BaseWindow.getAllWindows()[0]?.setContentSize(nextWidth, 760);
          }, width);
          if (width < 640) {
            await localeColumn.waitForFunction(
              () => document.querySelector("main")?.getAttribute("data-status-layout") === "full",
            );
            const fullState = await localeApp.evaluate(({ BaseWindow }) => {
              const win = BaseWindow.getAllWindows()[0];
              const children =
                win?.contentView.children.filter(
                  (child): child is Electron.WebContentsView => "webContents" in child,
                ) ?? [];
              const local = children[0];
              const tabs = children.find((child) =>
                child.webContents.getURL().includes("view=unified-topbar"),
              );
              return {
                localVisible: local?.getVisible() ?? false,
                localWidth: local?.getBounds().width ?? 0,
                stripVisible: tabs?.getVisible() ?? true,
              };
            });
            assert.isTrue(fullState.localVisible, `${locale.lang} status-open ${width} local`);
            assert.strictEqual(
              fullState.localWidth,
              width,
              `${locale.lang} status-open ${width} localWidth`,
            );
            assert.isFalse(fullState.stripVisible, `${locale.lang} status-open ${width} strip`);
            continue;
          }
          const expectedStripWidth = width - 360;
          await localeStrip.waitForFunction(
            (want) => document.documentElement.clientWidth === want,
            expectedStripWidth,
          );
          const measured = await localeStrip.evaluate(() => {
            const doc = document.documentElement;
            const help = document.querySelector<HTMLElement>('[data-action="status-bubble"]');
            const copy = document.querySelector<HTMLElement>(
              '[data-strip-label="network"] [data-action="networks-copy-sign-in"]',
            );
            return {
              clientWidth: doc.clientWidth,
              scrollWidth: doc.scrollWidth,
              clientHeight: doc.clientHeight,
              scrollHeight: doc.scrollHeight,
              helpRect: help?.getBoundingClientRect().toJSON() as
                | { x: number; width: number; height: number }
                | undefined,
              copyRect: copy?.getBoundingClientRect().toJSON() as
                | { x: number; width: number; height: number }
                | undefined,
            };
          });
          assert.isAtMost(
            measured.scrollWidth,
            measured.clientWidth,
            `${locale.lang} status-open ${width} scrollWidth`,
          );
          assert.isAtMost(
            measured.scrollHeight,
            measured.clientHeight,
            `${locale.lang} status-open ${width} scrollHeight`,
          );
          assert.isAtLeast(
            measured.copyRect?.x ?? -1,
            0,
            `${locale.lang} status-open ${width} copy x`,
          );
          assert.isAtMost(
            (measured.copyRect?.x ?? 999) + (measured.copyRect?.width ?? 0),
            expectedStripWidth,
            `${locale.lang} status-open ${width} copy right edge`,
          );
          assert.isAtLeast(
            measured.helpRect?.x ?? -1,
            0,
            `${locale.lang} status-open ${width} help x`,
          );
          assert.isAtMost(
            (measured.helpRect?.x ?? 999) + (measured.helpRect?.width ?? 0),
            expectedStripWidth,
            `${locale.lang} status-open ${width} help right edge`,
          );
          assert.isAbove(
            measured.helpRect?.height ?? 0,
            0,
            `${locale.lang} status-open ${width} help height`,
          );
        }
      } finally {
        await localeApp.close();
        removeUserData(localeUserData);
      }
    }
  });
});
