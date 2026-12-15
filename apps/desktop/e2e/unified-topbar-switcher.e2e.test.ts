// End-to-end: the unified window's Environment switcher (EnvironmentSwitch.tsx, round 6, screen 06).
// Its shortcut, typed in Chat, opens the dialog in the top bar with the keys in its search; the
// arrows and Enter choose the right panel's Environment, the button names it, and Chat gets the keys back. A
// search without a match says so, and Escape closes the dialog.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let auth: FakeAuthHarness;
let app: ElectronApplication | undefined;
let userData: string | undefined;

beforeAll(async () => {
  auth = await startFakeAuth();
});

afterAll(async () => {
  await auth.close();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (userData !== undefined) removeUserData(userData);
  userData = undefined;
});

const environment = (id: string, slug: string) => ({
  id,
  kind: "work",
  baseHost: `${slug}.e2e.lazurio.io`,
  apps: ["launchpad", "t3code"],
  state: "active",
});

const launch = async () => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  const running = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        environment("00000000-0000-4000-8000-0000000e0001", "env-a"),
        environment("00000000-0000-4000-8000-0000000e0002", "env-b"),
      ]),
    },
  });
  const partition = await auth.signIn(running);
  await auth.waitForChatMounted(running, partition);
  return { running, partition };
};

// The script's result in the top bar once `ready` holds there; each ask is a round trip.
const inBarWhen = async (running: ElectronApplication, ready: string, script: string) => {
  for (;;) {
    const result = await running.evaluate(
      async ({ webContents }, [condition, code]) => {
        const bar = webContents
          .getAllWebContents()
          .find((each) => each.getURL().includes("view=unified-topbar") && !each.isLoading());
        if (bar === undefined) return { found: false } as const;
        const value: unknown = await bar.executeJavaScript(
          `(${condition}) ? { found: true, value: (${code}) } : { found: false }`,
          true,
        );
        return value as { readonly found: boolean; readonly value?: unknown };
      },
      [ready, script] as const,
    );
    if (result.found) return result.value;
  }
};

// An async script's result in the top bar, awaited there (inBarWhen's value is not awaited).
const inBarAsync = async (running: ElectronApplication, script: string): Promise<unknown> => {
  for (;;) {
    const result = await running.evaluate(async ({ webContents }, code) => {
      const bar = webContents
        .getAllWebContents()
        .find((each) => each.getURL().includes("view=unified-topbar") && !each.isLoading());
      if (bar === undefined) return { found: false } as const;
      return { found: true, value: (await bar.executeJavaScript(code, true)) as unknown } as const;
    }, script);
    if (result.found) return result.value;
  }
};

// Keys as a person presses them, in Chat's page or in the top bar.
const press = (
  running: ElectronApplication,
  where: "chat" | "bar",
  keyCode: string,
  modifiers: ReadonlyArray<"control" | "meta" | "shift"> = [],
  chatPartition?: string,
) =>
  running.evaluate(
    ({ session, webContents }, [target, key, held, partition]) => {
      const chatSession = partition === undefined ? null : session.fromPartition(partition);
      const page = webContents
        .getAllWebContents()
        .find((each) =>
          target === "chat"
            ? each.session === chatSession && each.getURL() !== "" && !each.isLoading()
            : each.getURL().includes("view=unified-topbar"),
        );
      if (page === undefined) return false;
      page.sendInputEvent({ type: "keyDown", keyCode: key, modifiers: [...held] });
      page.sendInputEvent({ type: "keyUp", keyCode: key, modifiers: [...held] });
      return true;
    },
    [where, keyCode, modifiers, chatPartition] as const,
  );

const chatFocused = (running: ElectronApplication, chatPartition: string) =>
  running.evaluate(({ session, webContents }, partition) => {
    const chatSession = session.fromPartition(partition);
    return webContents
      .getAllWebContents()
      .some((each) => each.session === chatSession && each.isFocused());
  }, chatPartition);

// Whether the window gave the keys to the top bar's page and took them from Chat's, as
// `switcherShown` does (UnifiedWindow.ts): a page's own `document.hasFocus()` does not tell.
const keysInBar = (running: ElectronApplication, chatPartition: string) =>
  running.evaluate(({ session, webContents }, partition) => {
    const chatSession = session.fromPartition(partition);
    const all = webContents.getAllWebContents();
    const bar = all.find((each) => each.getURL().includes("view=unified-topbar"));
    return (
      bar?.isFocused() === true &&
      !all.some((each) => each.session === chatSession && each.isFocused())
    );
  }, chatPartition);

const DIALOG_OPEN = `document.querySelector('[data-bubble="switcher"]') !== null`;
const SEARCH_FOCUSED = `document.hasFocus() && document.activeElement?.classList.contains("switcher__search") === true`;
const ROWS = `[...document.querySelectorAll(".switcher__row-name")].map((each) => each.textContent)`;
const NAME = `document.querySelector(".unified-switch__name")?.textContent ?? ""`;

describe("the unified window's Environment switcher", () => {
  it.effect(
    "opens from Chat with its shortcut, chooses with the keys, and gives Chat the keys back",
    () =>
      Effect.flatMap(HostProcess.Platform, (platform) =>
        Effect.promise(async () => {
          const command = platform === "darwin" ? "meta" : "control";
          const { running, partition } = await launch();
          app = running;
          await inBarWhen(running, `document.querySelector(".unified-switch") !== null`, "true");
          // Chat's page holds the keys, as when a person types there.
          for (;;) {
            const pressed = await running.evaluate(({ session, webContents }, chatPartition) => {
              const page = webContents
                .getAllWebContents()
                .find(
                  (each) =>
                    each.session === session.fromPartition(chatPartition) &&
                    each.getURL() !== "" &&
                    !each.isLoading(),
                );
              page?.focus();
              return page?.isFocused() === true;
            }, partition);
            if (pressed) break;
          }
          while (!(await press(running, "chat", "E", [command, "shift"], partition))) {
            // Chat's page is not there yet.
          }
          // The dialog lists both Environments, with the keys in its search.
          const rows = (await inBarWhen(
            running,
            `${DIALOG_OPEN} && ${SEARCH_FOCUSED}`,
            ROWS,
          )) as ReadonlyArray<string>;
          assert.strictEqual(rows.length, 2);
          assert.isTrue(await keysInBar(running, partition));
          const second = rows[1] ?? "";
          // Down and Enter choose the second row: the dialog closes and the button names it.
          await press(running, "bar", "Down");
          await inBarWhen(
            running,
            `document.querySelector('.switcher__row[data-cursor="true"]')?.dataset.switcherIndex === "1"`,
            "true",
          );
          await press(running, "bar", "Return");
          assert.strictEqual(
            await inBarWhen(running, `!(${DIALOG_OPEN}) && (${NAME}) !== ""`, NAME),
            second,
          );
          while (!(await chatFocused(running, partition))) {
            // Chat gets the keys back once the dialog closed.
          }
          // A click on the button opens it again; a search without a match says so, Escape closes.
          await inBarWhen(
            running,
            "true",
            `(document.querySelector(".unified-switch").click(), true)`,
          );
          await inBarWhen(running, `${DIALOG_OPEN} && ${SEARCH_FOCUSED}`, "true");
          // An input method's own arrows and Enter pick its candidate: the cursor stays and nothing
          // is chosen. The state is asked after the keys, so it answers after anything they sent.
          assert.deepStrictEqual(
            await inBarAsync(
              running,
              `(async () => {
                const search = document.querySelector(".switcher__search");
                for (const key of ["ArrowDown", "Enter"]) {
                  search.dispatchEvent(
                    new KeyboardEvent("keydown", { key, isComposing: true, bubbles: true }),
                  );
                }
                const state = await window.lazurio.shell.getState();
                return { open: state.switcher.open, cursor: state.switcher.cursor };
              })()`,
            ),
            { open: true, cursor: 0 },
          );
          const typeInBar = (text: string) =>
            running.evaluate(({ webContents }, typed) => {
              webContents
                .getAllWebContents()
                .find((each) => each.getURL().includes("view=unified-topbar"))
                ?.insertText(typed);
            }, text);
          // A search takes as much as the main process takes, so the rows follow what it shows.
          await typeInBar("x".repeat(250));
          await inBarWhen(
            running,
            `document.querySelector(".switcher__search").value.length > 0`,
            "true",
          );
          assert.deepStrictEqual(
            await inBarAsync(
              running,
              `(async () => {
                const shown = document.querySelector(".switcher__search").value.length;
                const state = await window.lazurio.shell.getState();
                return { shown, taken: state.switcher.query.length };
              })()`,
            ),
            { shown: 200, taken: 200 },
          );
          await inBarWhen(
            running,
            "true",
            `(document.querySelector(".switcher__search").select(), true)`,
          );
          await typeInBar("zzz");
          assert.isTrue(
            await inBarWhen(
              running,
              `document.querySelector(".switcher__empty") !== null`,
              `document.querySelectorAll(".switcher__row").length === 0`,
            ),
          );
          await press(running, "bar", "Escape");
          assert.strictEqual(await inBarWhen(running, `!(${DIALOG_OPEN})`, NAME), second);
          // At the window's least width the dialog stays inside it, its close button and rows in reach,
          // once its opening has run.
          await running.evaluate(({ BaseWindow }) => {
            for (const window of BaseWindow.getAllWindows()) {
              if (window.contentView.children.length >= 2) {
                window.setMinimumSize(100, 100);
                window.setContentSize(390, 700);
              }
            }
          });
          await inBarWhen(running, "window.innerWidth === 390", "true");
          // With both controls drawn the bar still fits: the strip keeps its 96 px, and the switcher
          // and the panel's toggle stay in reach (unified-topbar-narrow holds it with "?" too).
          const bar = await inBarWhen(
            running,
            "true",
            `(() => {
              const reached = (selector) => {
                const element = document.querySelector(selector);
                if (element === null) return false;
                const at = element.getBoundingClientRect();
                const hit = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2);
                return hit !== null && element.contains(hit) && at.left >= 0 && at.right <= window.innerWidth;
              };
              return {
                overflow: document.documentElement.scrollWidth > window.innerWidth,
                strip: document.querySelector(".tabs__strip").getBoundingClientRect().width >= 96,
                switcher: reached('[data-action="environment-switcher"]'),
                toggle: reached('[data-action="panel-toggle"]'),
              };
            })()`,
          );
          assert.deepStrictEqual(bar, {
            overflow: false,
            strip: true,
            switcher: true,
            toggle: true,
          });
          await inBarWhen(
            running,
            "true",
            `(document.querySelector(".unified-switch").click(), true)`,
          );
          const fits = await inBarWhen(
            running,
            `${DIALOG_OPEN} && document.getAnimations().length === 0`,
            `(() => {
              const box = document.querySelector('[data-bubble="switcher"]').getBoundingClientRect();
              const reached = (selector) => {
                const element = document.querySelector(selector);
                const at = element.getBoundingClientRect();
                const hit = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2);
                return hit !== null && element.contains(hit);
              };
              return {
                inside: box.left >= 8 && box.right <= window.innerWidth - 8,
                close: reached('[data-bubble="switcher"] [data-action="environment-switcher-close"]'),
                row: reached('[data-switcher-index="1"]'),
              };
            })()`,
          );
          assert.deepStrictEqual(fits, { inside: true, close: true, row: true });
        }),
      ),
  );
});
