// The first sign-in lives only in this suite's temporary page. Load it in a real local
// window with the existing preload, origin and status broadcasts. The issuer is loopback-only.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Temporary UI assets for this suite.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the unpackaged app and its assets.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { build } from "vite-plus";

import { signInOutput } from "./first-run-address.ts";
import { columnPage, localPage } from "./local-page.ts";
import { startSignInIssuer, stopSignInIssuer } from "./sign-in-issuer.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

type SignInOutput = ReturnType<typeof signInOutput>;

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
  try {
    await bounded("issuer shutdown", stopSignInIssuer());
  } finally {
    removeUserData(sandbox);
  }
});

const withApp = async (
  nativeChat: boolean,
  test: (app: ElectronApplication, output: SignInOutput) => Promise<void>,
  panel = false,
) => {
  const profile = temporaryUserData();
  let app: ElectronApplication | undefined;
  try {
    app = await _electron.launch({
      timeout: 15_000,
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
    app.context().setDefaultTimeout(10_000);
    const output = signInOutput(app.process().stdout);
    try {
      const column = await bounded("status column", columnPage(app));
      await column.locator('[data-status="live"]').waitFor({ state: "attached" });
      await test(app, output);
    } finally {
      output.dispose();
    }
  } finally {
    try {
      if (app) await closeTestApp(app);
    } finally {
      removeUserData(profile);
    }
  }
};

// Main-process evaluations and close() have no Playwright locator timeout.
// Keep the global test limit intact and leave room for cleanup on failure.
const bounded = async <A>(step: string, operation: Promise<A>) => {
  const signal = AbortSignal.timeout(10_000);
  const timeout = Promise.withResolvers<never>();
  const fail = () => timeout.reject(new Error(`First run: ${step} timed out`));
  signal.addEventListener("abort", fail);
  try {
    return await Promise.race([operation, timeout.promise]);
  } finally {
    signal.removeEventListener("abort", fail);
  }
};

const closeTestApp = async (app: ElectronApplication) => {
  const child = app.process();
  try {
    await bounded("Electron shutdown", app.close());
  } catch {
    // Limit cleanup to this launch. Its stdout can contain a sign-in link.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await bounded("Electron process exit", exited);
    }
    throw new Error("First run: Electron shutdown failed");
  }
};

const ordinaryStart = async (app: ElectronApplication) => {
  const column = await bounded("status column", columnPage(app));
  const strip = await bounded("network strip", localPage(app, "view=unified-topbar"));
  const main = await bounded("network page", localPage(app, "problem=network"));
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
  const page = await bounded("test panel", localPage(app, "view=agent-desktop"));
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await bounded(
    "load test panel",
    app.evaluate(async ({ webContents }, url) => {
      const view = webContents
        .getAllWebContents()
        .find((item) => item.getURL().includes("view=agent-desktop"));
      if (!view) throw new Error("Missing local test window");
      await view.loadURL(url);
    }, `lazurio-app://shell/first-run/index.html?lang=${lang}&scenario=${scenario}`),
  );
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

const localUrl = (address: string) => {
  const url = URL.parse(address);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    throw new Error("Expected a loopback address");
  return url;
};

const deniedReturn = (address: string) => {
  const url = localUrl(address);
  const denied = localUrl(url.searchParams.get("redirect_uri") ?? "");
  denied.searchParams.set("state", url.searchParams.get("state") ?? "");
  denied.searchParams.set("error", "access_denied");
  return denied.href;
};

// Consume the response before the next attempt. Never report a callback or its query.
const browser = async (address: string, step: string, expected: number) => {
  const url = localUrl(address);
  let response: Response;
  try {
    // @effect-diagnostics-next-line globalFetch:off - A browser independent of the app.
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    await response.arrayBuffer();
  } catch {
    throw new Error(`First run: ${step} failed`);
  }
  assert.strictEqual(response.status, expected, step);
  return response.headers.get("location");
};

const authorize = async (address: string) => {
  assert.isTrue(localUrl(address).origin === new URL(issuer).origin);
  return localUrl((await browser(address, "issuer redirect", 302)) ?? "").href;
};

const browserReturn = (back: string, rejected: boolean) =>
  rejected ? browser(back, "denied callback", 400) : browser(back, "success callback", 200);

const fillReturn = async (page: Page, back: string) => {
  const field = page.getByRole("textbox", { name: /Address/iu });
  // Playwright's fill diagnostics can otherwise include the full return address.
  await field.fill(back).catch(() => {
    throw new Error("First run: filling return address failed");
  });
  assert.isNull(await field.getAttribute("aria-describedby"));
  assert.strictEqual(await page.getByRole("alert").count(), 0);
  return field;
};

const submitReturn = async (page: Page, back: string) => {
  const field = await fillReturn(page, back);
  await field.press("Enter");
};

const denied = async (page: Page) => {
  await page.getByRole("alert").waitFor();
  await page.locator(".first-run__actions button:enabled").nth(1).waitFor();
  assert.strictEqual(await page.getByRole("textbox").count(), 0);
  assert.isTrue(
    await page.evaluate(async () => {
      const status = await window.lazurio.status();
      return status.account === "signed-out" && !status.signingIn && !status.signInCopyable;
    }),
    "The denied attempt must release its link before retry",
  );
};

const signedInPanel = async (page: Page) => {
  await bounded("return to panel", page.locator('[data-view="agent-desktop"]').waitFor());
  assert.strictEqual(
    await bounded(
      "signed-in account",
      page.evaluate(async () => (await window.lazurio.status()).account),
    ),
    "signed-in",
  );
};

const doubleSubmit = async (app: ElectronApplication, output: SignInOutput) => {
  const page = await sample(app, "en");
  await page.getByRole("button", { name: "Copy sign-in link" }).click();
  const address = await output.nextAddress("sign-in-offered", 1);
  await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
  await fillReturn(page, await authorize(address));
  await page.evaluate(() => {
    const form = document.querySelector(".first-run form");
    if (!(form instanceof HTMLFormElement)) throw new Error("Missing return form");
    // The error can disappear along with the card before the next Playwright call.
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element && node.matches('[role="alert"]'))
            document.body.dataset["returnAlert"] = "true";
        }
      }
    }).observe(form, { childList: true });
    form.requestSubmit();
    form.requestSubmit();
  });
  await signedInPanel(page);
  assert.deepStrictEqual(
    await page.evaluate(() => ({
      calls: Number(document.body.dataset["finishes"]),
      alert: document.body.dataset["returnAlert"] === "true",
    })),
    { calls: 1, alert: false },
  );
};

const focusedReturnField = async (page: Page) => {
  const field = page.getByRole("textbox", { name: /Address/iu });
  await field.and(page.locator(":enabled:focus-visible")).waitFor();
  assert.isTrue(await field.evaluate((el) => el.matches(":focus-visible")));
  return field;
};

const journey = async (app: ElectronApplication, output: SignInOutput, elsewhere: boolean) => {
  const lang = elsewhere ? "en" : "cs";

  const openedChat = await app.evaluateHandle(({ app, webContents }) => {
    // Observe both shared and per-account partitions without opening either in the test.
    const isChat = (wc: Electron.WebContents) =>
      /[/\\]lazurio-chat(?:-account-v1-[0-9a-f]+)?$/u.test(wc.session.storagePath ?? "");
    const opened = {
      count: webContents.getAllWebContents().filter(isChat).length,
    };
    app.on("web-contents-created", (_event, wc) => {
      if (isChat(wc)) opened.count++;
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
  const address = await output.nextAddress(elsewhere ? "sign-in-offered" : "system-browser", 1);
  assert.isTrue(localUrl(address).origin === new URL(issuer).origin);
  assert.isTrue(await primary.isDisabled());
  assert.isTrue(await secondary.isDisabled());
  assert.strictEqual(await page.evaluate(() => document.body.dataset["attempts"]), "1");
  if (elsewhere) {
    assert.isTrue(localUrl(address).searchParams.get("prompt") === "login");
    assert.strictEqual(output.count(), 1);
    await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
    assert.isTrue((await app.evaluate(({ clipboard }) => clipboard.readText())) === address);
    const field = await focusedReturnField(page);
    const original = await field.evaluateHandle((el) => el);
    assert.strictEqual(await field.getAttribute("inputmode"), "url");
    await capture(page, "en-focused", 390);
    for (const submit of ["click", "keyboard"]) {
      await fillReturn(page, `invalid-${submit}`);
      if (submit === "click")
        await page.getByRole("button", { name: "Finish the sign-in" }).click();
      else await field.press("Enter");
      await page.getByRole("alert").waitFor();
      // React commits the alert before its effect can restore focus after the disabled state.
      // Wait for the same input without moving focus or accepting a replacement field.
      await page.waitForFunction(
        (input) =>
          input.matches(':enabled[aria-invalid="true"]') && document.activeElement === input,
        original,
      );
      assert.isTrue(await field.evaluate((el) => el === document.activeElement));
    }
    await original.dispose();
    assert.strictEqual(await field.getAttribute("aria-invalid"), "true");
    const errorId = await page.getByRole("alert").getAttribute("id");
    assert.isTrue(Boolean(errorId));
    assert.strictEqual(await field.getAttribute("aria-describedby"), errorId);
    await capture(page, "en-invalid", 390);
    await submitReturn(page, await authorize(address));
  } else {
    assert.strictEqual(output.count(), 1);
    await browserReturn(deniedReturn(address), true);
    await bounded("denial and return to idle", denied(page));
    assert.isTrue(await primary.isEnabled());
    await primary.click();
    const retry = await output.nextAddress("system-browser", 2);
    assert.isTrue(retry !== address);
    await browserReturn(await authorize(retry), false);
  }
  assert.strictEqual(output.count(), elsewhere ? 1 : 2);
  // Existing follow-up reads the network directory. Its 503 is not a new sign-in.
  const strip = await bounded("network strip", localPage(app, "view=unified-topbar"));
  await strip.locator('[data-network-step="not-read"]').waitFor({ state: "attached" });
  await signedInPanel(page);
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

const clipboardFailure = async (app: ElectronApplication, output: SignInOutput) => {
  const page = await sample(app, "en", "copy-error");
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await capture(page, "en-dark", 1280);
  await page.getByRole("button", { name: "Copy sign-in link" }).press("Enter");
  const address = await output.nextAddress("sign-in-offered", 1);
  await page.getByRole("alert").filter({ hasText: "Could not copy" }).waitFor();
  await capture(page, "en-copy-error-dark", 390);
  await page.getByRole("button", { name: "Copy again" }).press("Enter");
  await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
  assert.strictEqual(await page.getByRole("alert").count(), 0);
  assert.strictEqual(await page.evaluate(() => document.body.dataset["attempts"]), "1");
  assert.isTrue((await app.evaluate(({ clipboard }) => clipboard.readText())) === address);
  await checkBorders(page, "dark");
  await capture(page, "en-copied-dark", 390);
  await checkBorders(page, "light");
  await focusedReturnField(page);
};

// Keep the bridge paused until both clicks have run in one task. The first call
// must win even when no main-process status has arrived to disable the buttons.
const simultaneous = async (app: ElectronApplication, output: SignInOutput, elsewhere: boolean) => {
  const page = await sample(app, "en", "paired");
  const route = elsewhere ? "sign-in-offered" : "system-browser";
  let previous: string | undefined;
  for (const attempt of [1, 2]) {
    const label = `${route} attempt ${attempt}`;
    const calls = await bounded(
      `${label} clicks`,
      page.evaluate((otherFirst) => {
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
      }, elsewhere),
    );
    assert.strictEqual(calls, String(attempt), label);
    await page.locator(".first-run__actions button:disabled").nth(1).waitFor();
    assert.strictEqual(await page.locator(".first-run__actions button:disabled").count(), 2);
    assert.strictEqual(output.count(), attempt - 1, label);
    await bounded(
      `${label} release`,
      page.evaluate(() => {
        if (document.body.dataset["held"] !== "true") throw new Error("Sign-in was not held");
        document.dispatchEvent(new Event("continue-sign-in"));
      }),
    );
    const address = await output.nextAddress(route, attempt);
    assert.isTrue(address !== previous, label);
    previous = address;
    assert.isTrue(localUrl(address).origin === new URL(issuer).origin, label);
    assert.strictEqual(localUrl(address).searchParams.has("prompt"), elsewhere);
    assert.isTrue(
      await bounded(
        `${label} active`,
        page.evaluate(async () => {
          const status = await window.lazurio.status();
          return status.signingIn === true && status.signInCopyable;
        }),
      ),
      label,
    );
    const back = attempt === 1 ? deniedReturn(address) : await authorize(address);
    if (elsewhere) {
      await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
      await submitReturn(page, back);
    } else {
      await browserReturn(back, attempt === 1);
    }
    if (attempt === 1) await bounded("denial and return to idle", denied(page));
  }
  await signedInPanel(page);
  assert.strictEqual(output.count(), 2);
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
  it("submits a valid return twice in one task without a second call or a false alert", () =>
    withApp(true, doubleSubmit, true));
  it("copies the other browser's link and accepts only its own return", () =>
    withApp(true, (app, output) => journey(app, output, true), true));
});
