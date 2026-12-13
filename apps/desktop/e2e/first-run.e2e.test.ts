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
let sandbox: string | undefined;
let panelApp: string;

beforeAll(async () => {
  issuer = await startSignInIssuer();
  // An interrupted test must never leave the panel in the app that gets packaged.
  sandbox = temporaryUserData();
  panelApp = NodePath.join(sandbox, "apps", "desktop");
  NodeFS.mkdirSync(panelApp, { recursive: true });
  for (const entry of ["package.json", "chat-bundle.lock", "dist-electron", "dist-ui", "build"]) {
    NodeFS.cpSync(NodePath.join(desktop, entry), NodePath.join(panelApp, entry), {
      recursive: true,
    });
  }
  NodeFS.symlinkSync(
    NodePath.join(desktop, "dist-chat"),
    NodePath.join(panelApp, "dist-chat"),
    "junction",
  );
  NodeFS.symlinkSync(
    NodePath.resolve(desktop, "../../helpers"),
    NodePath.join(sandbox, "helpers"),
    "junction",
  );
  const assets = NodePath.join(panelApp, "dist-ui", "first-run");
  await build({
    root: NodePath.join(import.meta.dirname, "first-run"),
    configFile: false,
    base: "./",
    logLevel: "error",
    build: { outDir: assets, emptyOutDir: false },
  });
});

afterAll(async () => {
  await stopSignInIssuer();
  removeUserData(sandbox);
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
      args: panel ? [panelApp, "--show-agent-desktop"] : [desktop],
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
  const column = await columnPage(app);
  const strip = await localPage(app, "view=unified-topbar");
  const main = await localPage(app, "problem=network");
  await column.locator('[data-status="live"]').waitFor({ state: "attached" });
  await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
  await main.locator('main[data-problem="network"] [data-action="networks-sign-in"]').waitFor();
  const views = new Set([column, strip, main]);
  assert.strictEqual(views.size, 3);
  for (const page of views) {
    assert.strictEqual(await page.locator("[data-first-run]").count(), 0);
    assert.isFalse(/Krok 1 ze 3|Step 1 of 3/u.test(await page.locator("body").innerText()));
  }
};

const sample = async (app: ElectronApplication, lang: string, scenario = "") => {
  const page = await localPage(app, "view=agent-desktop");
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await app.evaluate(async ({ webContents }, url) => {
    const view = webContents
      .getAllWebContents()
      .find((item) => item.getURL().includes("view=agent-desktop"));
    if (!view) throw new Error("Missing local test window");
    await view.loadURL(url);
  }, `lazurio-app://shell/first-run/index.html?lang=${lang}&scenario=${scenario}`);
  await page.waitForURL(/first-run\/index\.html/u);
  await page.locator("#root > *").first().waitFor({ state: "attached" });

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

const deniedReturn = (address: string) => {
  const url = new URL(address);
  const denied = new URL(url.searchParams.get("redirect_uri") ?? "");
  denied.searchParams.set("state", url.searchParams.get("state") ?? "");
  denied.searchParams.set("error", "access_denied");
  return denied.href;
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

const focusedReturnField = async (page: Page) => {
  const field = page.getByRole("textbox", { name: /Address/iu });
  await field.and(page.locator(":enabled:focus-visible")).waitFor();
  assert.isTrue(await field.evaluate((el) => el.matches(":focus-visible")));
  return field;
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
  assert.strictEqual(await page.locator("[data-first-run]").count(), 1);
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
    const field = await focusedReturnField(page);
    const original = await field.evaluateHandle((el) => el);
    assert.strictEqual(await field.getAttribute("inputmode"), "url");
    await capture(page, "en-focused", 390);
    await field.fill("invalid");
    await field.press("Enter");
    await page.getByRole("alert").waitFor();
    // React commits the alert before its effect can restore focus after the disabled state.
    // Wait for the same input without moving focus or accepting a replacement field.
    await page.waitForFunction(
      (input) => input.matches(':enabled[aria-invalid="true"]') && document.activeElement === input,
      original,
    );
    assert.isTrue(await field.evaluate((el) => el === document.activeElement));
    await original.dispose();
    assert.strictEqual(await field.getAttribute("aria-invalid"), "true");
    const errorId = await page.getByRole("alert").getAttribute("id");
    assert.isTrue(Boolean(errorId));
    assert.strictEqual(await field.getAttribute("aria-describedby"), errorId);
    await capture(page, "en-invalid", 390);
    const response = await browser(address);
    const back = response.headers.get("location") ?? "";
    assert.strictEqual(new URL(back).hostname, "127.0.0.1");
    await field.fill(back);
    assert.isNull(await field.getAttribute("aria-describedby"));
    assert.strictEqual(await page.getByRole("alert").count(), 0);
    await field.press("Enter");
  } else {
    assert.notInclude(output.join(""), "lazurio-app-e2e sign-in-offered");
    await browser(deniedReturn(address));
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

// Compare the rendered edges with the card surface, including disabled opacity.
const checkBorders = async (page: Page, colorScheme: "light" | "dark") => {
  await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
  const ratios = await page.evaluate((scheme) => {
    const card = document.querySelector(".first-run");
    if (!card || !matchMedia(`(prefers-color-scheme: ${scheme})`).matches)
      throw new Error("Missing card or color scheme");
    const channels = (color: string) => (color.match(/\d+/gu) ?? []).map(Number);
    const luminance = (rgb: number[]) =>
      rgb.reduce((sum, channel, index) => {
        const c = channel / 255;
        const linear = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        return sum + linear * ([0.2126, 0.7152, 0.0722][index] ?? 0);
      }, 0);
    const surface = channels(getComputedStyle(card).backgroundColor);
    const bg = luminance(surface);
    return Array.from(
      card.querySelectorAll(
        "button[type=button]:not(.first-run__actions button:first-child), input",
      ),
      (control) => {
        const style = getComputedStyle(control);
        const opacity = Number(style.opacity);
        const edge = channels(style.borderTopColor).map(
          (c, i) => c * opacity + (surface[i] ?? 0) * (1 - opacity),
        );
        const fg = luminance(edge);
        return parseFloat(style.borderTopWidth) > 0
          ? (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)
          : 0;
      },
    );
  }, colorScheme);
  assert.strictEqual(ratios.length, 3);
  for (const ratio of ratios) assert.isAtLeast(ratio, 3, colorScheme);
};

const clipboardFailure = async (app: ElectronApplication, output: Array<string>) => {
  const page = await sample(app, "en", "copy-error");
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await capture(page, "en-dark", 1280);
  await page.getByRole("button", { name: "Copy sign-in link" }).press("Enter");
  const address = await nextAddress(app, output, 0);
  await page.getByRole("alert").filter({ hasText: "Could not copy" }).waitFor();
  await capture(page, "en-copy-error-dark", 390);
  await page.getByRole("button", { name: "Copy again" }).press("Enter");
  await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
  assert.strictEqual(await page.getByRole("alert").count(), 0);
  assert.strictEqual(await page.evaluate(() => document.body.dataset["attempts"]), "1");
  assert.strictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), address);
  await checkBorders(page, "dark");
  await capture(page, "en-copied-dark", 390);
  await checkBorders(page, "light");
  await focusedReturnField(page);
};

// Dispatch both activations in one task, before React can disable either button.
const simultaneous = async (
  app: ElectronApplication,
  output: Array<string>,
  elsewhere: boolean,
) => {
  const page = await sample(app, "en");
  for (const attempt of [1, 2]) {
    const mark = output.join("").length;
    const calls = await page.evaluate((otherFirst) => {
      const [primary, secondary] = document.querySelectorAll<HTMLButtonElement>(
        ".first-run__actions button",
      );
      const [first, second] = otherFirst ? [secondary, primary] : [primary, secondary];
      if (!first || !second || first.disabled || second.disabled)
        throw new Error("Both actions must be available");
      first.click();
      if (second.disabled) throw new Error("Already rendered");
      second.click();
      return document.body.dataset["attempts"];
    }, elsewhere);
    assert.strictEqual(calls, String(attempt));
    const address = await nextAddress(app, output, mark);
    assert.strictEqual(new URL(address).searchParams.has("prompt"), elsewhere);
    const back =
      attempt === 1
        ? deniedReturn(address)
        : ((await browser(address)).headers.get("location") ?? "");
    if (elsewhere) {
      await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
      const field = page.getByRole("textbox");
      await field.fill(back);
      await field.press("Enter");
    } else {
      await browser(back);
    }
    if (attempt === 1) {
      await page.getByRole("alert").waitFor();
      assert.strictEqual(await page.getByRole("textbox").count(), 0);
    }
  }
  await page.locator('[data-view="agent-desktop"]').waitFor();
  assert.strictEqual(
    await page.evaluate(async () => (await window.lazurio.status()).account),
    "signed-in",
  );
};

describe("First run in a test window", () => {
  it("recovers from a clipboard failure with the same link in both color schemes", () =>
    withApp(true, clipboardFailure, true));
  it.each(["system", "elsewhere"])("keeps only the first activation (%s) even on retry", (first) =>
    withApp(true, (app, output) => simultaneous(app, output, first === "elsewhere"), true),
  );
  it.each(["needs-sign-in", "policy", "user-setting"])(
    "keeps the existing panel for %s",
    (scenario) =>
      withApp(
        true,
        async (app) => {
          const page = await sample(app, "en", scenario);
          assert.strictEqual(await page.locator('[data-view="agent-desktop"]').count(), 1);
          assert.strictEqual(await page.locator("[data-first-run]").count(), 0);
          assert.isUndefined(await page.evaluate(() => document.body.dataset["attempts"]));
        },
        true,
      ),
  );
  it("keeps the normal start unchanged without Native Chat", () => withApp(false, ordinaryStart));
  it("keeps the normal start unchanged with Native Chat", () => withApp(true, ordinaryStart));
  it("signs in once in the system browser and recovers after denial", () =>
    withApp(true, (app, output) => journey(app, output, false), true));
  it("copies the other browser's link and accepts only its own return", () =>
    withApp(true, (app, output) => journey(app, output, true), true));
});
