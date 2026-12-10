// End-to-end: the Agent Desktop window shows each sample state of its panel, in Czech and English,
// light and dark (AgentDesktopFixtures, served to the end-to-end tests alone). With
// LAZURIO_APP_E2E_SCREENSHOTS set, the window's page is captured as <state>-<lang>-<theme>.png.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes the screenshots to disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its folder.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const STATES = [
  "empty",
  "empty-hint",
  "off",
  "signing-in",
  "connecting",
  "connected",
  "working",
  "stopping",
  "reconnecting",
  "error-paired",
  "error-unknown-environment",
  "not-turned-on",
  "not-member",
  "signing-in-two",
  "error-device-not-approved",
  "permissions-offer",
  "permissions-missing",
  "permissions-screen-asked",
  "permissions-capture-failed",
  "permissions-done",
  "worst",
] as const;

let userData: string;
let app: ElectronApplication;

beforeAll(async () => {
  userData = temporaryUserData();
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--show-agent-desktop"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: { ...process.env, LAZURIO_APP_E2E: "true", LAZURIO_APP_E2E_USER_DATA: userData },
  });
  await localPage(app, "view=agent-desktop");
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
});

// Shows the state in the Agent Desktop window and gives what the page shows and its picture.
const show = (state: string, lang: string, theme: "light" | "dark") =>
  app.evaluate(
    async ({ webContents }, { query, dark }) => {
      const contents = webContents
        .getAllWebContents()
        .find((each) => each.getURL().includes("view=agent-desktop"));
      if (contents === undefined) throw new Error("no Agent Desktop window");
      // The theme as the page's media query sees it: Xvfb gives Chromium no system theme.
      if (!contents.debugger.isAttached()) contents.debugger.attach();
      await contents.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
      });
      await contents.loadURL(`lazurio-app://shell/index.html?${query}`);
      const shown = (await contents.executeJavaScript(
        `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve({
          state: document.querySelector("[data-device-state]")?.getAttribute("data-device-state") ?? null,
          dark: matchMedia("(prefers-color-scheme: dark)").matches,
          width: innerWidth,
        }))))`,
      )) as { state: string | null; dark: boolean; width: number };
      const image = await contents.capturePage();
      return { ...shown, png: image.toPNG().toString("base64") };
    },
    {
      query: new URLSearchParams({ view: "agent-desktop-fixtures", state, lang }).toString(),
      dark: theme === "dark",
    },
  );

describe("Agent Desktop's panel in its sample states", () => {
  it("shows every state in the window, in both languages and themes", async () => {
    const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
    for (const lang of ["cs", "en"] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const state of STATES) {
          const shown = await show(state, lang, theme);
          assert.strictEqual(shown.state, "ready", `${state} ${lang} ${theme}`);
          assert.strictEqual(shown.dark, theme === "dark");
          if (directory !== undefined && directory !== "") {
            NodeFS.writeFileSync(
              NodePath.join(directory, `${state}-${lang}-${theme}.png`),
              Buffer.from(shown.png, "base64"),
            );
          }
        }
      }
    }
  });

  it("names an Environment, not its address, and keeps the address in the row's menu", async () => {
    const page = await localPage(app, "view=agent-desktop");
    await show("off", "en", "light");
    const row = page.locator("[data-device-switch]");
    assert.strictEqual(await row.locator(".ad__env-name strong").innerText(), "Bob");
    assert.strictEqual(await row.locator(".ad__env-name small").innerText(), "Ukázková Organizace");
    assert.notInclude(await row.locator(".ad__env-row").innerText(), "launchpad.");
    await row.locator('[data-action="device-more"]').click();
    assert.include(await row.locator(".ad__menu code").innerText(), "launchpad.lazurio-bob");
    assert.strictEqual(await row.locator('[role="switch"]').getAttribute("aria-checked"), "false");
  });

  it("takes the names its Lazurio gave, else the address's, and leaves the working row unlabelled", async () => {
    const page = await localPage(app, "view=agent-desktop");
    await show("worst", "cs", "light");
    const rows = page.locator("[data-device-switch]");
    assert.deepStrictEqual(await rows.locator(".ad__env-name strong").allInnerTexts(), [
      "Bartoloměj Nejneobhospodařovávatelnější-Dlouhý, finanční oddělení a čtvrtletní reporting",
      "Zákaznická podpora – Žluťoučký kůň úpěl ďábelské ódy",
      // No names from its Lazurio: the name from its address.
      "X",
    ]);
    // Only an Organization its Lazurio named has a line; an address's label is no name.
    assert.deepStrictEqual(await rows.locator(".ad__env-name small").allInnerTexts(), [
      "Ukázková Organizace pro zkoušku nejdelších názvů, s. r. o., odštěpný závod Morava",
    ]);
    // The agent's work is in the head with Stop; the other rows keep their state.
    assert.strictEqual(await rows.nth(0).locator("[data-row-state]").count(), 0);
    assert.strictEqual(
      await rows.nth(1).locator("[data-row-state]").getAttribute("data-row-state"),
      "error",
    );
    assert.strictEqual(
      await rows.nth(2).locator("[data-row-state]").getAttribute("data-row-state"),
      "off",
    );
    assert.include(
      await page.locator(".ad__working small").innerText(),
      "Bartoloměj Nejneobhospodařovávatelnější",
    );
    // A problem of another day says its date with the time.
    assert.match(
      await rows.nth(1).locator("[data-switch-problem-at]").innerText(),
      /^Stav z \d{1,2}\. \d{1,2}\.( \d{4})? \d{1,2}:\d{2}$/u,
    );
    // Nothing runs out of the window sideways.
    assert.isTrue(
      await page.evaluate(
        () => (document.scrollingElement?.scrollWidth ?? 0) <= document.documentElement.clientWidth,
      ),
    );
  });

  it("shows macOS's permissions one step and one main button at a time, within the window", async () => {
    const page = await localPage(app, "view=agent-desktop");
    const block = page.locator("[data-device-permissions]");
    // Nothing runs out of the window sideways, and the buttons keep their text on one line.
    const fits = async () => {
      assert.isTrue(
        await page.evaluate(
          () =>
            (document.scrollingElement?.scrollWidth ?? 0) <= document.documentElement.clientWidth,
        ),
      );
      for (const box of await block
        .locator("button")
        .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height))) {
        assert.isBelow(box, 40);
      }
    };
    for (const lang of ["cs", "en"] as const) {
      const cs = lang === "cs";
      await show("permissions-offer", lang, "light");
      assert.strictEqual(await block.getAttribute("data-device-permissions"), "offer");
      assert.deepStrictEqual(await block.locator("button").allInnerTexts(), [
        cs ? "Nastavit" : "Set up",
        cs ? "Teď ne" : "Not now",
      ]);
      assert.strictEqual(await block.locator(".ad__primary").count(), 1);
      await fits();

      await show("permissions-missing", lang, "dark");
      assert.strictEqual(await block.getAttribute("data-device-permissions"), "accessibility");
      assert.strictEqual(
        await block.locator(".ad__perm-step").innerText(),
        cs ? "Krok 1 ze 3" : "Step 1 of 3",
      );
      // macOS's own names: the pane, and the app as its list names it.
      assert.match(
        await block.locator(".ad__perm-text").innerText(),
        cs
          ? /V části Zpřístupnění zapněte Lazurio App/u
          : /Under Accessibility, switch on Lazurio App/u,
      );
      assert.strictEqual(
        await block.locator(".ad__primary").innerText(),
        cs ? "Otevřít Nastavení systému" : "Open System Settings",
      );
      // The help is folded: a missing row, and one kept for another build.
      assert.isFalse(
        await block
          .locator("[data-permission-help]")
          .evaluate((d) => (d as HTMLDetailsElement).open),
      );
      assert.match(
        (await block.locator('[data-permission-note="other-build"]').textContent()) ?? "",
        cs ? /tlačítkem −.*tlačítkem \+/su : /with −.*with \+/su,
      );
      // A standard account: macOS asks for an administrator, whom the person may have to ask.
      assert.match(
        (await block.locator('[data-permission-note="administrator"]').textContent()) ?? "",
        cs ? /jméno a heslo správce.*spravuje/su : /administrator's name and password.*manages/su,
      );
      await fits();

      await show("permissions-screen-asked", lang, "light");
      assert.strictEqual(await block.getAttribute("data-device-permissions"), "screen-asked");
      assert.strictEqual(
        await block.locator("[data-permission-question]").innerText(),
        cs
          ? "V okně Macu zvolte Otevřít Nastavení systému."
          : "In your Mac's window, choose Open System Settings.",
      );
      assert.match(
        await block.locator(".ad__perm-text:not([data-permission-question])").innerText(),
        cs
          ? /Záznam obrazovky a systémového zvuku.*Ukončit a znovu spustit/su
          : /Screen & System Audio Recording.*Quit & Reopen/su,
      );
      // macOS's question may be up: the window has no main button, only its fallbacks.
      assert.strictEqual(await block.locator(".ad__primary").count(), 0);
      assert.deepStrictEqual(await block.locator(".ad__quiet").allInnerTexts(), [
        cs ? "Otevřít Nastavení systému" : "Open System Settings",
        cs ? "Znovu otevřít Lazurio App" : "Reopen Lazurio App",
      ]);
      await fits();

      await show("permissions-capture-failed", lang, "light");
      assert.strictEqual(await block.getAttribute("data-device-permissions"), "capture-check");
      assert.strictEqual(
        await block.locator(".ad__perm-step").innerText(),
        cs ? "Krok 3 ze 3" : "Step 3 of 3",
      );
      // What the Mac asks and which of its buttons to choose, said before the question shows.
      assert.match(
        await block.locator(".ad__perm-text").first().innerText(),
        cs
          ? /obejít výběr soukromého okna.*zvuku.*zvolte v jeho okně Povolit/su
          : /bypass the private window picker.*audio.*choose Allow/su,
      );
      assert.strictEqual(
        await block.locator(".ad__primary").innerText(),
        cs ? "Vyzkoušet" : "Try it",
      );
      assert.match(
        await block.locator('[data-permission-capture="failed"]').innerText(),
        cs
          ? /Otevřít Nastavení systému.*vraťte se sem.*Vyzkoušet/su
          : /Open System Settings.*come back here.*Try it again/su,
      );
      await fits();

      await show("permissions-done", lang, "dark");
      assert.strictEqual(await block.getAttribute("data-device-permissions"), "done");
      assert.deepStrictEqual(await block.locator("button").allInnerTexts(), [
        cs ? "Hotovo" : "Done",
      ]);
      assert.strictEqual(await block.locator("[data-permission-help]").count(), 0);
      await fits();
    }
  });

  // Auth's `forbidden` hides its cause on purpose, so only the Admin knows it; for a holder who
  // is no active member Auth says so, and the row says that cause. Both are calm, with no retry.
  it.each([
    ["not-turned-on", "cs", "Nepřipojeno", /^Lazurio tomuto účtu .* Proč, ví Admin Organizace\.$/u],
    ["not-turned-on", "en", "Not connected", /^Lazurio does not let .* knows why\.$/u],
    ["not-member", "cs", "Nepřipojeno", /^Váš účet teď není aktivním členem .*Prostředí\.$/u],
    ["not-member", "en", "Not connected", /^Your account is not an active member .*now\.$/u],
  ] as const)("says calmly why Lazurio refused (%s, %s)", async (state, lang, word, sentence) => {
    const page = await localPage(app, "view=agent-desktop");
    await show(state, lang, "light");
    const row = page.locator("[data-device-switch]");
    assert.strictEqual(await row.locator('[data-row-state="not-on"]').innerText(), word);
    const problem = row.locator('.ad__problem[data-quiet="true"][role="status"]');
    assert.match(await problem.locator(".ad__problem-text").innerText(), sentence);
    assert.strictEqual(await problem.locator("[data-switch-problem-at]").count(), 0);
    assert.strictEqual(await problem.locator('[data-action="device-retry"]').count(), 0);
  });

  it("offers the one sign-in's address once, under the first switch that waits for it", async () => {
    const page = await localPage(app, "view=agent-desktop");
    await show("signing-in-two", "en", "light");
    const rows = page.locator("[data-device-switch]");
    assert.strictEqual(await rows.count(), 2);
    assert.strictEqual(await rows.nth(0).locator("[data-sign-in-elsewhere]").count(), 1);
    assert.strictEqual(await rows.nth(1).locator("[data-sign-in-elsewhere]").count(), 0);
  });

  it("says from when a problem is, in each language", async () => {
    const page = await localPage(app, "view=agent-desktop");
    await show("error-paired", "cs", "light");
    assert.match(
      await page.locator("[data-switch-problem-at]").innerText(),
      /^Stav z \d{1,2}:\d{2}$/u,
    );
    await show("error-paired", "en", "dark");
    assert.match(
      await page.locator("[data-switch-problem-at]").innerText(),
      /^As of \d{1,2}:\d{2}/u,
    );
    // Only a problem has a time.
    await show("off", "en", "light");
    assert.strictEqual(await page.locator("[data-switch-problem-at]").count(), 0);
  });

  it("explains directly how to add an Environment when none is open, at a readable width", async () => {
    const page = await localPage(app, "view=agent-desktop");
    for (const [lang, title, hint] of [
      [
        "cs",
        "Zatím žádné Prostředí",
        "Otevřete své Prostředí v hlavním okně a tady se objeví tlačítko Přidat toto Prostředí.",
      ],
      [
        "en",
        "No Environment yet",
        "Open your Environment in the main window, and Add this Environment will appear here.",
      ],
    ] as const) {
      await show("empty-hint", lang, "light");
      const empty = page.locator('[data-device-environments="none"]');
      assert.strictEqual(await empty.locator(".ad__empty-title").innerText(), title);
      assert.strictEqual(await empty.locator("details").count(), 0);
      const hintNode = empty.locator('[data-device-add="none"]');
      assert.isTrue(await hintNode.isVisible());
      assert.strictEqual(await hintNode.innerText(), hint);
    }
    const previousSize = await app.evaluate(({ BaseWindow }) => {
      const win = BaseWindow.getAllWindows().find((each) => each.getParentWindow() !== null);
      if (win === undefined) return null;
      const size = win.getSize();
      win.setSize(1280, 800);
      return size;
    });
    await page.waitForFunction(() => innerWidth > 1000);
    const widths = await page.evaluate(() => ({
      lead: document.querySelector("[data-device-lead]")?.getBoundingClientRect().width ?? Infinity,
      hint:
        document.querySelector('[data-device-add="none"]')?.getBoundingClientRect().width ??
        Infinity,
    }));
    assert.isAtMost(widths.lead, 560);
    assert.isAtMost(widths.hint, 560);
    if (previousSize !== null) {
      await app.evaluate(({ BaseWindow }, size) => {
        const win = BaseWindow.getAllWindows().find((each) => each.getParentWindow() !== null);
        win?.setSize(size[0] ?? 360, size[1] ?? 540);
      }, previousSize);
    }
  });

  // The window has no menu of its own (DevicePanel.removeMenu): Chromium's editing keys still copy.
  it("copies the technical details with Copy and with the copy keys", async () => {
    const page = await localPage(app, "view=agent-desktop");
    await show("error-paired", "en", "light");
    const problem = page.locator("[data-switch-problem]");
    await problem.locator(".ad__technical summary").click();
    await problem.locator('[data-action="device-copy"]').click();
    const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.include(copied, "agent_desktop_paired");
    assert.include(copied, "io.lazurio.agent-desktop");
    await app.evaluate(({ clipboard }) => clipboard.writeText(""));
    await problem.locator(".ad__copyable pre").selectText();
    // The platform's own copy keys: Cmd+C on a Mac, through the app menu's Edit role.
    await page.keyboard.press("ControlOrMeta+C");
    assert.include(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
      "agent_desktop_paired",
    );
  });
});
