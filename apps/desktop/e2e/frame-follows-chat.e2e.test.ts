// End-to-end: the 0248 frame and the switcher follow the Environment of the thread open in Chat
// (Matěj, 2026-12-11). Chat reports it through its bridge (`reportActiveEnvironment`, Lazurio/t3code
// #361); the app keeps only a listed id, falls back to the right panel's Environment without one,
// and a choice in the switcher asks Chat to open that Environment (`onOpenEnvironmentRequest`).
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { removeUserData, temporaryUserData } from "./user-data.ts";

const OWN = "00000000-0000-4000-8000-0000000e0001";
const TEAM = "00000000-0000-4000-8000-0000000e0002";
const SERVICED = "00000000-0000-4000-8000-0000000e0003";

let app: ElectronApplication | undefined;
let userData: string | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (userData !== undefined) removeUserData(userData);
  userData = undefined;
});

const launch = () => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  return _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        {
          id: OWN,
          kind: "work",
          baseHost: "env-own.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
        },
        {
          id: TEAM,
          kind: "team",
          baseHost: "env-team.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
        },
        {
          id: SERVICED,
          kind: "team",
          baseHost: "env-serviced.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
          access: "service",
        },
      ]),
    },
  });
};

// A script's awaited result in a page once it has loaded: the top bar, or Chat's own page.
const inPage = async (
  running: ElectronApplication,
  where: "bar" | "chat",
  script: string,
): Promise<unknown> => {
  for (;;) {
    const result = await running.evaluate(
      async ({ session, webContents }, [target, code]) => {
        const chatSession = session.fromPartition("persist:lazurio-chat");
        const page = webContents
          .getAllWebContents()
          .find((each) =>
            target === "chat"
              ? each.session === chatSession && each.getURL() !== "" && !each.isLoading()
              : each.getURL().includes("view=unified-topbar") && !each.isLoading(),
          );
        if (page === undefined) return { found: false } as const;
        return {
          found: true,
          value: (await page.executeJavaScript(code, true)) as unknown,
        } as const;
      },
      [where, script] as const,
    );
    if (result.found) return result.value;
  }
};

// The bar's state once `ready` holds for it.
const barWhen = async (
  running: ElectronApplication,
  ready: (state: { name: string | null; tone: string | null }) => boolean,
) => {
  for (;;) {
    const state = (await inPage(
      running,
      "bar",
      `window.lazurio.shell.getState().then((state) => ({
        name: state.switcher?.current?.name ?? null,
        tone: state.frame?.tone ?? null,
      }))`,
    )) as { name: string | null; tone: string | null };
    if (ready(state)) return state;
  }
};

// What the unified window itself draws once `ready` holds: its background (the 0248 frame's
// colour) and the frame's label in the top bar's page, not the bar's state recomputed on request.
const drawnWhen = async (
  running: ElectronApplication,
  ready: (drawn: { background: string; label: string | null }) => boolean,
) => {
  for (;;) {
    const drawn = await running.evaluate(async ({ BaseWindow }) => {
      const isTopbar = (child: unknown): child is Electron.WebContentsView =>
        typeof child === "object" &&
        child !== null &&
        "webContents" in child &&
        (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar");
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(isTopbar),
      );
      const topbar = window?.contentView.children.find(isTopbar);
      if (window === undefined || topbar === undefined || topbar.webContents.isLoading())
        return null;
      const label = (await topbar.webContents.executeJavaScript(
        `document.querySelector(".unified-frame")?.textContent ?? null`,
        true,
      )) as string | null;
      return { background: window.getBackgroundColor().toLowerCase(), label };
    });
    if (drawn !== null && ready(drawn)) return drawn;
  }
};

const BLUE = "#3e63dd";
const RED = "#e5484d";

const report = (running: ElectronApplication, environmentId: string | null) =>
  inPage(
    running,
    "chat",
    `(window.lazurioDesktopHost.reportActiveEnvironment(${JSON.stringify(environmentId)}), true)`,
  );

describe("the 0248 frame and the switcher with Chat's open thread", () => {
  it("follow the listed Environment Chat reports, and a choice asks Chat to open one", async () => {
    const running = await launch();
    app = running;
    // Before Chat reports anything: the right panel's Environment, the catalog's first, the
    // person's own Work Environment, so no frame.
    const before = await barWhen(running, (state) => state.name !== null);
    assert.isNull(before.tone);
    await drawnWhen(running, (drawn) => drawn.label === null);
    // Chat's thread is in the Team Environment: the bar names it and the window draws blue.
    await report(running, TEAM);
    const team = await barWhen(running, (state) => state.tone === "blue");
    assert.notStrictEqual(team.name, before.name);
    await drawnWhen(
      running,
      (drawn) => drawn.background === BLUE && /^(Shared|Sdílené)·/u.test(drawn.label ?? ""),
    );
    // Then in someone else's Environment: red, labelled as foreign.
    await report(running, SERVICED);
    const serviced = await barWhen(running, (state) => state.tone === "red");
    await drawnWhen(
      running,
      (drawn) =>
        drawn.background === RED &&
        /^(Someone else's Environment|Cizí Prostředí)·/u.test(drawn.label ?? ""),
    );
    const sameAs = (expected: typeof before) => (state: typeof before) =>
      state.name === expected.name && state.tone === expected.tone;
    // An id the catalog does not list is not kept: the panel's Environment shows again.
    await report(running, "00000000-0000-4000-8000-00000000dead");
    await barWhen(running, sameAs(before));
    await drawnWhen(running, (drawn) => drawn.label === null);
    // Back in the Team Environment, then no thread open: the panel's Environment again.
    await report(running, TEAM);
    await barWhen(running, sameAs(team));
    await drawnWhen(running, (drawn) => drawn.background === BLUE);
    await report(running, null);
    await barWhen(running, sameAs(before));
    await drawnWhen(running, (drawn) => drawn.label === null);
    // A choice in the switcher asks Chat to open exactly the Environment chosen.
    const idOf = new Map([
      [team.name, TEAM],
      [serviced.name, SERVICED],
      [before.name, OWN],
    ]);
    await inPage(
      running,
      "chat",
      `(window.__opened = [], window.lazurioDesktopHost.onOpenEnvironmentRequest((id) => window.__opened.push(id)), true)`,
    );
    await inPage(
      running,
      "bar",
      `(async () => {
        await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
        await window.lazurio.shell.command({ _tag: "SwitcherMove", by: 1 });
        await window.lazurio.shell.command({ _tag: "SwitcherChoose" });
        return true;
      })()`,
    );
    const chosen = await barWhen(running, (state) => state.name !== before.name);
    const expected = idOf.get(chosen.name);
    assert.isDefined(expected);
    for (;;) {
      const opened = (await inPage(running, "chat", "window.__opened")) as ReadonlyArray<string>;
      if (opened.length === 0) continue;
      assert.deepStrictEqual(opened, [expected]);
      break;
    }
  });
});
