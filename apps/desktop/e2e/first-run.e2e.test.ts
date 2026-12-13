// The first sign-in lives only in this suite's temporary page. Load it in a real local
// window with the existing preload, origin and status broadcasts. The issuer is loopback-only.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Temporary UI assets for this suite.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the unpackaged app and its assets.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { build } from "vite-plus";

import { columnPage, localPage } from "./local-page.ts";
import { startSignInIssuer, stopSignInIssuer } from "./sign-in-issuer.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const desktop = NodePath.resolve(import.meta.dirname, "..");
let issuer: string;
let assets: string;

beforeAll(async () => {
  issuer = await startSignInIssuer();
  assets = NodeFS.mkdtempSync(NodePath.join(desktop, "dist-ui", "first-run-"));
  await build({
    root: NodePath.join(import.meta.dirname, "first-run"),
    configFile: false,
    base: "./",
    logLevel: "error",
    build: { outDir: assets, emptyOutDir: false },
  });
});

afterAll(async () => {
  if (assets) NodeFS.rmSync(assets, { recursive: true, force: true });
  await stopSignInIssuer();
});

const withApp = async (
  nativeChat: boolean,
  test: (app: ElectronApplication, output: Array<string>) => Promise<void>,
  panel = false,
) => {
  const profile = temporaryUserData();
  let app: ElectronApplication | undefined;
  try {
    app = await _electron.launch({
      args: [desktop, ...(panel ? ["--show-agent-desktop"] : [])],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...process.env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: profile,
        LAZURIO_APP_E2E_REMOTE_URL: "https://launchpad.e2e.lazurio.io/",
        LAZURIO_APP_E2E_NETWORK_MISSING: "true",
        LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
        LAZURIO_APP_NATIVE_CHAT: String(nativeChat),
      },
    });
    const output: Array<string> = [];
    app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    const column = await columnPage(app);
    await column.locator('[data-status="live"]').waitFor({ state: "attached" });
    await test(app, output);
  } finally {
    await app?.close();
    removeUserData(profile);
  }
};

const ordinaryStart = async (app: ElectronApplication) => {
  await localPage(app, "view=unified-topbar");
  for (const page of app.windows()) {
    if (!page.url().startsWith("lazurio-app://shell/")) continue;
    assert.strictEqual(await page.locator("[data-first-run]").count(), 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /Krok 1 ze 3|Step 1 of 3/u);
  }
};

const sample = async (app: ElectronApplication, lang: string) => {
  const page = await localPage(app, "view=agent-desktop");
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await app.evaluate(async ({ webContents }, url) => {
    const view = webContents.getAllWebContents().find((item) => item.getURL().includes("view=agent-desktop"));
    if (!view) throw new Error("Missing local test window");
    await view.loadURL(url);
  }, `lazurio-app://shell/${NodePath.basename(assets)}/index.html?lang=${lang}`);
  await page.waitForURL(/first-run-.*index\.html/u);
  await page.locator("#root > *").first().waitFor({ state: "attached" });
  assert.strictEqual(await page.locator("[data-first-run]").count(), 1);
  return page;
};

const capture = async (page: Page, lang: string, width: number) => {
  await page.setViewportSize({ width, height: 800 });
  assert.isTrue(await page.evaluate(() =>
    matchMedia("(prefers-reduced-motion: reduce)").matches &&
    document.documentElement.scrollWidth <= innerWidth &&
    document.getAnimations().length === 0,
  ));
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory) await page.screenshot({path: NodePath.join(directory, `P1-${lang}-${width}.png`),fullPage:true});
};

describe("First run in a test window", () => {
  it("keeps the normal start unchanged without Native Chat", () => withApp(false, ordinaryStart));
  it("keeps the normal start unchanged with Native Chat", () => withApp(true, ordinaryStart));
  it("shows the Czech first step with both browser choices", () =>
    withApp(true, async (app) => {
      const page = await sample(app, "cs");
      assert.strictEqual(await page.getByRole("heading").innerText(), "Přihlaste se do Lazuria");
      assert.strictEqual(await page.getByRole("listitem").count(), 3);
      await capture(page, "cs", 1280);
      await capture(page, "cs", 390);
    },true));
});
