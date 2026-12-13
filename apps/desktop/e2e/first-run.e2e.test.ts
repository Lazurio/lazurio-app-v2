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
    assert.isFalse(/Krok 1 ze 3|Step 1 of 3/u.test(await page.locator("body").innerText()));
  }
};

const sample = async (app: ElectronApplication, lang: string) => {
  const page = await localPage(app, "view=agent-desktop");
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await app.evaluate(
    async ({ webContents }, url) => {
      const view = webContents
        .getAllWebContents()
        .find((item) => item.getURL().includes("view=agent-desktop"));
      if (!view) throw new Error("Missing local test window");
      await view.loadURL(url);
    },
    `lazurio-app://shell/${NodePath.basename(assets)}/index.html?lang=${lang}`,
  );
  await page.waitForURL(/first-run-.*index\.html/u);
  await page.locator("#root > *").first().waitFor({ state: "attached" });
  assert.strictEqual(await page.locator("[data-first-run]").count(), 1);
  return page;
};

const capture = async (page: Page, lang: string, width: number) => {
  await page.setViewportSize({ width, height: 800 });
  assert.strictEqual(await page.evaluate(() => innerWidth), width);
  assert.isTrue(
    await page.evaluate(
      () =>
        matchMedia("(prefers-reduced-motion: reduce)").matches &&
        document.documentElement.scrollWidth <= innerWidth &&
        document.getAnimations().length === 0,
    ),
  );
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory)
    await page.screenshot({
      path: NodePath.join(directory, `P1-${lang}-${width}.png`),
      fullPage: true,
    });
};

const nextAddress = (app: ElectronApplication, output: Array<string>, from: number) =>
  new Promise<string>((resolve) => {
    const stdout = app.process().stdout;
    const read = () => {
      const match = /lazurio-app-e2e (?:system-browser|sign-in-offered) (\S+)\r?\n/u.exec(
        output.join("").slice(from),
      );
      if (!match?.[1]) return;
      stdout?.off("data", read);
      resolve(match[1]);
    };
    stdout?.on("data", read);
    read();
  });

// Emulate the browser outside the app. Follow only the local issuer and the listener
// of this sign-in, even if a future regression hands a test some other address.
const browser = async (address: string) => {
  assert.strictEqual(new URL(address).hostname, "127.0.0.1");
  // @effect-diagnostics-next-line globalFetch:off - A browser independent of the app.
  return fetch(address, { redirect: "manual" });
};

const journey = async (app: ElectronApplication, output: Array<string>, elsewhere: boolean) => {
  const lang = elsewhere ? "en" : "cs";

  const openedChat = await app.evaluateHandle(({ app, session, webContents }) => {
    const chat = session.fromPartition("persist:lazurio-chat");
    const opened = {
      count: webContents.getAllWebContents().filter((wc) => wc.session === chat).length,
    };
    app.on("web-contents-created", (_event, wc) => {
      if (wc.session === chat) opened.count++;
    });
    return opened;
  });
  const page = await sample(app, lang);
  const primary = page.getByRole("button", {
    name: elsewhere ? "Sign in" : "Přihlásit se",
    exact: true,
  });
  const secondary = page.getByRole("button", {
    name: elsewhere ? "Copy sign-in link" : "Kopírovat odkaz přihlášení",
    exact: true,
  });
  assert.strictEqual(
    await page.getByRole("heading").innerText(),
    elsewhere ? "Sign in to Lazurio" : "Přihlaste se do Lazuria",
  );
  assert.strictEqual(await page.getByRole("listitem").count(), 3);
  assert.match(
    await page.locator('[aria-current="step"]').innerText(),
    /Účet Lazurio|Lazurio account/u,
  );
  await capture(page, lang, 1280);
  await capture(page, lang, 390);
  await page.keyboard.press("Tab");
  assert.isTrue(await primary.evaluate((el) => el.matches(":focus-visible")));
  if (elsewhere) {
    await page.keyboard.press("Tab");
    assert.isTrue(await secondary.evaluate((el) => el.matches(":focus-visible")));
  }
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  const address = await nextAddress(app, output, 0);
  assert.strictEqual(new URL(address).origin, new URL(issuer).origin);
  assert.isTrue(await primary.isDisabled());
  assert.isTrue(await secondary.isDisabled());
  assert.strictEqual(await page.evaluate(() => document.body.dataset["attempts"]), "1");
  if (elsewhere) {
    assert.strictEqual(new URL(address).searchParams.get("prompt"), "login");
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
    await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
    assert.strictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), address);
    const field = page.getByRole("textbox", { name: /Address/iu });
    await field.fill("http://127.0.0.1:1/wrong");
    await field.press("Enter");
    await page.getByRole("alert").waitFor();
    assert.isTrue(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const response = await browser(address);
    const back = response.headers.get("location") ?? "";
    assert.strictEqual(new URL(back).hostname, "127.0.0.1");
    await field.fill(back);
    await field.press("Enter");
  } else {
    assert.notInclude(output.join(""), "lazurio-app-e2e sign-in-offered");
    const url = new URL(address);
    const denied = new URL(url.searchParams.get("redirect_uri") ?? "");
    denied.searchParams.set("state", url.searchParams.get("state") ?? "");
    denied.searchParams.set("error", "access_denied");
    await browser(denied.href);
    await page.getByRole("alert").waitFor();
    assert.isTrue(await primary.isEnabled());
    const mark = output.join("").length;
    await primary.click();
    const retry = await nextAddress(app, output, mark);
    assert.notStrictEqual(retry, address);
    const back = (await browser(retry)).headers.get("location") ?? "";
    await browser(back);
  }
  // Existing follow-up reads the network directory. Its 503 is not a new sign-in.
  const strip = await localPage(app, "view=unified-topbar");
  await strip.locator('[data-network-step="not-read"]').waitFor({ state: "attached" });
  await page.locator('[data-view="agent-desktop"]').waitFor();
  assert.strictEqual(
    await page.evaluate(async () => (await window.lazurio.status()).account),
    "signed-in",
  );
  assert.strictEqual(await page.locator("[data-first-run]").count(), 0);
  assert.strictEqual(
    await page.evaluate(() => document.body.dataset["attempts"]),
    elsewhere ? "1" : "2",
  );
  assert.strictEqual(
    await page.evaluate(async () => (await window.lazurio.status()).networksProblem !== null),
    true,
  );
  await page.reload();
  await page.locator('[data-view="agent-desktop"]').waitFor();
  assert.strictEqual(await page.locator("[data-first-run]").count(), 0);
  assert.strictEqual(await openedChat.evaluate((opened) => opened.count), 0);
};

describe("First run in a test window", () => {
  it("keeps the normal start unchanged without Native Chat", () => withApp(false, ordinaryStart));
  it("keeps the normal start unchanged with Native Chat", () => withApp(true, ordinaryStart));
  it("signs in once in the system browser and recovers after denial", () =>
    withApp(true, (app, output) => journey(app, output, false), true));
  it("copies the other browser's link and accepts only its own return", () =>
    withApp(true, (app, output) => journey(app, output, true), true));
});
