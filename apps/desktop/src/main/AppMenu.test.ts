import { assert, describe, it } from "@effect/vitest";

import { messages } from "../ui/messages.ts";
import { aboutDetail, menuTemplate, readyVersion, type MenuItem } from "./AppMenu.ts";

const actions = (calls: Array<string>) => ({
  toggleStatus: () => calls.push("status"),
  openAgentDesktop: () => calls.push("agent-desktop"),
  reloadPage: () => calls.push("reload"),
  goBack: () => calls.push("back"),
  goForward: () => calls.push("forward"),
  newTab: () => calls.push("new-tab"),
  closeTab: () => calls.push("close-tab"),
  nextTab: () => calls.push("next-tab"),
  previousTab: () => calls.push("previous-tab"),
  moveTabLeft: () => calls.push("move-tab-left"),
  moveTabRight: () => calls.push("move-tab-right"),
  about: () => calls.push("about"),
  checkUpdates: () => calls.push("check-updates"),
});

const labels = (items: ReadonlyArray<MenuItem>) => items.map((item) => item.label);

describe("AppMenu.menuTemplate", () => {
  it("names Edit, View and Help in the app's language, and View holds the app's status", () => {
    const calls: Array<string> = [];
    const menu = menuTemplate({
      text: messages.cs.menu,
      appName: "Lazurio App",
      platform: "win32",
      statusShown: false,
      canGoBack: true,
      canGoForward: false,
      tabsOpen: false,
      readyVersion: null,
      actions: actions(calls),
    });
    assert.deepStrictEqual(labels(menu), ["Úpravy", "Zobrazit", "Nápověda"]);
    const view = menu[1]?.submenu ?? [];
    const status = view[0];
    assert.deepStrictEqual(
      [status?.label, status?.type, status?.checked, status?.accelerator],
      ["Stav aplikace", "checkbox", false, "CmdOrCtrl+Shift+D"],
    );
    for (const item of view) item.click?.();
    for (const item of menu[2]?.submenu ?? []) item.click?.();
    assert.deepStrictEqual(labels(menu[2]?.submenu ?? []), [
      "O aplikaci Lazurio App",
      "Zkontrolovat aktualizace…",
    ]);
    assert.deepStrictEqual(calls, [
      "status",
      "agent-desktop",
      "back",
      "forward",
      "reload",
      "about",
      "check-updates",
    ]);
    // Back and Forward with their keys, enabled only where the page's history goes.
    assert.deepStrictEqual(
      view.slice(3, 5).map((item) => [item.label, item.accelerator, item.enabled]),
      [
        ["Zpět", "Alt+Left", true],
        ["Vpřed", "Alt+Right", false],
      ],
    );
  });

  it("ticks the status item while the column shows, and gives a Mac the app's own menu first", () => {
    const menu = menuTemplate({
      text: messages.en.menu,
      appName: "Lazurio App",
      platform: "darwin",
      statusShown: true,
      canGoBack: false,
      canGoForward: false,
      tabsOpen: false,
      readyVersion: null,
      actions: actions([]),
    });
    assert.deepStrictEqual(labels(menu), ["Lazurio App", "Edit", "View"]);
    // No Hide on a Mac: the window never hides while an agent works.
    assert.notInclude(
      menu.flatMap((item) => item.submenu ?? []).map((item) => item.role),
      "hide",
    );
    assert.isTrue(menu[2]?.submenu?.[0]?.checked);
    assert.deepStrictEqual(
      menu[2]?.submenu?.slice(3, 5).map((item) => item.accelerator),
      ["Cmd+[", "Cmd+]"],
    );
  });

  it("lists the tabs' items with their keys once the window has tabs", () => {
    const calls: Array<string> = [];
    const menu = menuTemplate({
      text: messages.cs.menu,
      appName: "Lazurio App",
      platform: "linux",
      statusShown: false,
      canGoBack: false,
      canGoForward: false,
      tabsOpen: true,
      readyVersion: null,
      actions: actions(calls),
    });
    const tabs = (menu[1]?.submenu ?? []).slice(-6);
    assert.deepStrictEqual(
      tabs.map((item) => [item.label, item.accelerator, item.registerAccelerator]),
      [
        ["Nová záložka", "CmdOrCtrl+T", false],
        ["Zavřít záložku", "CmdOrCtrl+W", false],
        ["Další záložka", "Ctrl+Tab", false],
        ["Předchozí záložka", "Ctrl+Shift+Tab", false],
        ["Přesunout záložku doleva", "Ctrl+Shift+PageUp", false],
        ["Přesunout záložku doprava", "Ctrl+Shift+PageDown", false],
      ],
    );
    for (const item of tabs) item.click?.();
    assert.deepStrictEqual(calls, [
      "new-tab",
      "close-tab",
      "next-tab",
      "previous-tab",
      "move-tab-left",
      "move-tab-right",
    ]);
  });

  it("offers Check for updates after About, and the ready version's restart instead", () => {
    const options = {
      appName: "Lazurio App",
      statusShown: false,
      canGoBack: false,
      canGoForward: false,
      tabsOpen: false,
      actions: actions([]),
    };
    const mac = menuTemplate({
      ...options,
      text: messages.en.menu,
      platform: "darwin",
      readyVersion: null,
    });
    assert.deepStrictEqual(labels(mac[0]?.submenu ?? []).slice(0, 2), [
      "About Lazurio App",
      "Check for updates…",
    ]);
    const ready = menuTemplate({
      ...options,
      text: messages.cs.menu,
      platform: "win32",
      readyVersion: "0.1.12",
    });
    assert.deepStrictEqual(labels(ready[2]?.submenu ?? []), [
      "O aplikaci Lazurio App",
      "Restartovat a aktualizovat na 0.1.12",
    ]);
  });
});

describe("AppMenu.readyVersion", () => {
  it("names the version only while an update is ready", () => {
    assert.strictEqual(readyVersion({ phase: "ready", version: "0.1.12" }), "0.1.12");
    assert.isNull(readyVersion({ phase: "downloading", version: "0.1.12" }));
    assert.isNull(readyVersion({ phase: "installing", version: "0.1.12" }));
    assert.isNull(readyVersion({ phase: "idle" }));
  });
});

describe("AppMenu.aboutDetail", () => {
  it("shows the whole version, and says in words that a nightly is one", () => {
    assert.strictEqual(
      aboutDetail(messages.cs.menu, "0.1.11", "win32"),
      "Verze 0.1.11. Stav aplikace ukáže Zobrazit → Stav aplikace (Ctrl+Shift+D).",
    );
    assert.strictEqual(
      aboutDetail(messages.cs.menu, "0.1.12-nightly.20261201.116", "linux"),
      "Verze 0.1.12-nightly.20261201.116. Noční (zkušební) verze. Stav aplikace ukáže Zobrazit → Stav aplikace (Ctrl+Shift+D).",
    );
    assert.strictEqual(
      aboutDetail(messages.en.menu, "0.1.12-nightly.20261201.116", "win32"),
      "Version 0.1.12-nightly.20261201.116. Nightly (preview) build. View → App status (Ctrl+Shift+D) shows the app's status.",
    );
  });

  it("names the status column's key as the person presses it: Cmd on a Mac, Ctrl elsewhere", () => {
    assert.strictEqual(
      aboutDetail(messages.en.menu, "0.1.12", "darwin"),
      "Version 0.1.12. View → App status (Cmd+Shift+D) shows the app's status.",
    );
    assert.strictEqual(
      aboutDetail(messages.cs.menu, "0.1.12", "darwin"),
      "Verze 0.1.12. Stav aplikace ukáže Zobrazit → Stav aplikace (Cmd+Shift+D).",
    );
    assert.include(aboutDetail(messages.en.menu, "0.1.12", "linux"), "(Ctrl+Shift+D)");
  });

  it("includes Native Chat in View only when openNativeChat action is provided", () => {
    const calls: Array<string> = [];
    const withoutFlag = menuTemplate({
      text: messages.cs.menu,
      appName: "Lazurio App",
      platform: "linux",
      statusShown: false,
      canGoBack: false,
      canGoForward: false,
      tabsOpen: false,
      readyVersion: null,
      actions: actions(calls),
    });
    const viewWithout = withoutFlag[1]?.submenu ?? [];
    assert.notInclude(labels(viewWithout), messages.cs.menu.nativeChat);

    const withFlag = menuTemplate({
      text: messages.cs.menu,
      appName: "Lazurio App",
      platform: "linux",
      statusShown: false,
      canGoBack: false,
      canGoForward: false,
      tabsOpen: false,
      readyVersion: null,
      actions: {
        ...actions(calls),
        openNativeChat: () => calls.push("native-chat"),
      },
    });
    const viewWith = withFlag[1]?.submenu ?? [];
    assert.include(labels(viewWith), messages.cs.menu.nativeChat);
    const chatItem = viewWith.find((item) => item.label === messages.cs.menu.nativeChat);
    chatItem?.click?.();
    assert.deepStrictEqual(calls, ["native-chat"]);
  });
});
