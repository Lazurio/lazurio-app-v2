// End-to-end: the unified window's 0248 frame (EnvironmentFrame.ts, screens 07 and 08 of
// docs/prototype/unified-window). Around a Team Environment the person shares it is blue, around
// someone else's (a record that says `access: service`) red, and around one's own there is none:
// the window's background in the frame's tone, the views inset by its width, its label in the bar.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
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

const launch = async (
  record: Readonly<Record<string, unknown>>,
  others: ReadonlyArray<Readonly<Record<string, unknown>>> = [],
) => {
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
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          apps: ["launchpad", "t3code"],
          state: "active",
          ...record,
        },
        ...others,
      ]),
    },
  });
  const partition = await auth.signIn(running);
  await auth.waitForChatMounted(running, partition);
  return running;
};

// The unified window once its top bar has its state: the background, the top bar's place, and the
// label the bar shows; each ask is a round trip until the bar has loaded.
const framed = async (running: ElectronApplication, frame: boolean) => {
  for (;;) {
    const seen = await running.evaluate(async ({ BaseWindow }, withFrame) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .includes("view=unified-topbar"),
        ),
      );
      const topbar = window?.contentView.children.find(
        (child): child is Electron.WebContentsView =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar"),
      );
      if (window === undefined || topbar === undefined || topbar.webContents.isLoading())
        return null;
      const label = (await topbar.webContents.executeJavaScript(
        `document.querySelector(".unified-frame")?.textContent ?? null`,
        true,
      )) as string | null;
      // The bar's state arrives after its page loaded.
      if (withFrame !== (label !== null)) return null;
      return {
        background: window.getBackgroundColor().toLowerCase(),
        topbar: topbar.getBounds(),
        label,
      };
    }, frame);
    if (seen !== null) return seen;
  }
};

describe("the unified window's 0248 frame", () => {
  it("is blue around a Team Environment the person shares", async () => {
    app = await launch({ kind: "team", baseHost: "team-01.example.lazurio.io" });
    const seen = await framed(app, true);
    assert.strictEqual(seen.background, "#3e63dd");
    assert.strictEqual(seen.topbar.x, 3);
    assert.strictEqual(seen.topbar.y, 3);
    assert.match(seen.label ?? "", /^(Shared|Sdílené)·/u);
  });

  it("is red around someone else's Environment, when its record says so", async () => {
    app = await launch({ kind: "work", baseHost: "work-07.example.lazurio.io", access: "service" });
    const seen = await framed(app, true);
    assert.strictEqual(seen.background, "#e5484d");
    assert.strictEqual(seen.topbar.x, 3);
    assert.match(seen.label ?? "", /^(Someone else's Environment|Cizí Prostředí)·/u);
  });

  it("is none around the person's own Work Environment", async () => {
    app = await launch({ kind: "work", baseHost: "work-07.example.lazurio.io" });
    const seen = await framed(app, false);
    assert.strictEqual(seen.topbar.x, 0);
    assert.strictEqual(seen.topbar.y, 0);
    assert.isNull(seen.label);
  });

  it("follows the switcher's choice in a window already open", async () => {
    app = await launch({ kind: "work", baseHost: "work-07.example.lazurio.io" }, [
      {
        id: "00000000-0000-4000-8000-0000000e0002",
        kind: "team",
        baseHost: "team-01.example.lazurio.io",
        apps: ["launchpad", "t3code"],
        state: "active",
      },
    ]);
    // The person's own Work Environment first: no frame.
    assert.strictEqual((await framed(app, false)).topbar.x, 0);
    // Domů lists Work, then Team: the top bar opens the switcher, moves to Team and chooses it.
    await app.evaluate(async ({ webContents }) => {
      const bar = webContents
        .getAllWebContents()
        .find((each) => each.getURL().includes("view=unified-topbar"));
      await bar?.executeJavaScript(
        `(async () => {
          await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
          await window.lazurio.shell.command({ _tag: "SwitcherMove", by: 1 });
          await window.lazurio.shell.command({ _tag: "SwitcherChoose" });
        })()`,
        true,
      );
    });
    const seen = await framed(app, true);
    assert.strictEqual(seen.background, "#3e63dd");
    assert.strictEqual(seen.topbar.x, 3);
    assert.match(seen.label ?? "", /^(Shared|Sdílené)·/u);
  });
});
