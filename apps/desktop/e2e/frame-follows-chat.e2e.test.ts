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
    // Before Chat reports anything: the right panel's Environment, the catalog's first.
    const before = await barWhen(running, (state) => state.name !== null);
    // Chat's thread is in the other Environment: the bar names it and the frame follows it.
    await report(running, TEAM);
    const team = await barWhen(running, (state) => state.name !== before.name);
    assert.notStrictEqual(team.tone, before.tone);
    const sameAs = (expected: typeof before) => (state: typeof before) =>
      state.name === expected.name && state.tone === expected.tone;
    // An id the catalog does not list is not kept: the panel's Environment shows again.
    await report(running, "00000000-0000-4000-8000-00000000dead");
    await barWhen(running, sameAs(before));
    // Back in the Team Environment, then no thread open: the panel's Environment again.
    await report(running, TEAM);
    await barWhen(running, sameAs(team));
    await report(running, null);
    await barWhen(running, sameAs(before));
    // A choice in the switcher asks Chat to open that Environment.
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
    for (;;) {
      const opened = (await inPage(running, "chat", "window.__opened")) as ReadonlyArray<string>;
      if (opened.length === 0) continue;
      assert.strictEqual(opened.length, 1);
      assert.include([OWN, TEAM], opened[0]);
      break;
    }
  });
});
