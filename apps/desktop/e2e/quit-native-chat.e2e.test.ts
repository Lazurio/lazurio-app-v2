// End-to-end: a quit with Native Chat and Agent Desktop's window open ends as one quit (#26). While
// the program ends, its parts end last-started first, and Agent Desktop's window closes after the
// program's own "window-all-closed" listener went: Electron would then start a second quit by
// itself, which the start's hold (holdQuit, main.ts) keeps waiting and says as "quit-held". The app
// keeps a listener to its end, so no second quit comes.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { observeClose } from "./native-chat-close.ts";
import { closeOrTell, reportAndStop, withinStage } from "./quit-state.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let auth: FakeAuthHarness;
let child: ReturnType<ElectronApplication["process"]> | undefined;
let userData: string | undefined;
// The stage the test is at, and what it saw there: a failure names it (#73). No address, path or
// data of the person: only flags, counts, the quit's step names and fixed process roles.
let stage = "";
let seen: Record<string, boolean | number> = {};
const output: Array<string> = [];
let closeReported = false;
let closeTrace: ReturnType<typeof observeClose> | undefined;
const onOutput = (chunk: Buffer) => output.push(chunk.toString("utf8"));

beforeAll(async () => {
  auth = await startFakeAuth();
});

afterAll(async () => {
  await auth.close();
});

afterEach((context) => {
  if (context.task.result?.state === "fail") {
    const details = `quit-native-chat stopped at: ${stage}\nseen: ${JSON.stringify(seen)}`;
    if (closeReported) process.stderr.write(`${details}\n`);
    else reportAndStop(details, { child, userData, output, closeTrace: closeTrace ?? (() => "") });
  }
  child?.stdout?.off("data", onOutput);
  closeTrace = undefined;
  child = undefined;
  if (userData !== undefined) removeUserData(userData);
  userData = undefined;
  stage = "";
  seen = {};
  output.length = 0;
  closeReported = false;
});

const launch = () => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  return _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    timeout: 10_000,
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_NODE: process.execPath,
      LAZURIO_APP_E2E_DEVICE_HELPER: NodePath.resolve(
        import.meta.dirname,
        "..",
        "src",
        "main",
        "fake-device-helper.ts",
      ),
      LAZURIO_FAKE_DEVICE_AGENT_FILE: NodePath.join(userData, "agent"),
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          kind: "work",
          baseHost: "quit-01.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
        },
      ]),
    },
  });
};

describe("a quit with Native Chat and Agent Desktop's window open", () => {
  it("ends as one quit: its windows close without starting a second, held one", async () => {
    // Stage bounds sum to 55 s inside Vitest's 60 s test limit without extending it (#73).
    stage = "launching the app";
    const running = await launch().catch((error: unknown) => {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error("quit-native-chat: launching the app did not end within 10000 ms");
      }
      throw new Error("quit-native-chat: launching the app failed");
    });
    child = running.process();
    child.stdout?.on("data", onOutput);
    // The unified window is up with Native Chat's view in it: its top bar and Chat's page loaded.
    stage = "waiting for the top bar and Chat's page";
    let partition: string | undefined;
    await withinStage("quit-native-chat", stage, 15_000, async () => {
      partition ??= await auth.signIn(running).catch(() => {
        throw new Error("quit-native-chat: test sign-in failed");
      });
      const open = await running.evaluate(({ session, webContents }, chatPartition) => {
        const chat = session.fromPartition(chatPartition);
        const loaded = webContents.getAllWebContents().filter((each) => !each.isLoading());
        return {
          pages: webContents.getAllWebContents().length,
          topbar: loaded.some((each) => each.getURL().includes("view=unified-topbar")),
          chat: loaded.some((each) => each.session === chat && each.getURL() !== ""),
        };
      }, partition);
      seen = open;
      return open.topbar && open.chat ? true : undefined;
    });
    // Agent Desktop's window from the View menu: the window that closes last while the program ends.
    // A menu without the item fails here, not as a wait for a window that never comes.
    stage = "opening Agent Desktop from the menu";
    const menu = await withinStage("quit-native-chat", stage, 5_000, () =>
      running.evaluate(({ Menu }) => {
        const applicationMenu = Menu.getApplicationMenu();
        const items = applicationMenu?.items.flatMap((item) => item.submenu?.items ?? []) ?? [];
        const item = items.find((each) => each.label === "Agent Desktop…");
        const state = {
          hasMenu: applicationMenu !== null,
          menuItems: items.length,
          agentDesktopFound: item !== undefined,
          agentDesktopEnabled: item?.enabled ?? false,
          agentDesktopVisible: item?.visible ?? false,
        };
        if (state.agentDesktopFound && state.agentDesktopEnabled && state.agentDesktopVisible) {
          item?.click();
        }
        return state;
      }),
    );
    seen = { ...seen, ...menu };
    assert.isTrue(
      menu.agentDesktopFound && menu.agentDesktopEnabled && menu.agentDesktopVisible,
      "quit-native-chat: opening Agent Desktop from the menu: the menu has an enabled Agent Desktop… item",
    );
    stage = "waiting for Agent Desktop's window";
    await withinStage("quit-native-chat", stage, 5_000, async () => {
      const windows = await running.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
      seen = { ...seen, windows };
      return windows >= 2 ? true : undefined;
    });
    // A close that does not end says so and the quit's steps, and fails by name.
    stage = "closing the app";
    closeTrace = observeClose(child);
    await closeOrTell(running, {
      closeTrace,
      name: `quit-native-chat (${stage})`,
      child,
      userData,
      output,
      within: 20_000,
      onReported: () => {
        closeReported = true;
      },
    });
    closeTrace("resolved");
    stage = "checking the quit's outcome";
    // The app ended by itself, not by a crash after its own end began.
    assert.strictEqual(child.exitCode, 0);
    // The quit went through the program's own end, and nothing quit a second time meanwhile.
    const restarts = NodePath.join(userData ?? "", "e2e-restarts");
    let beforeQuit: boolean;
    try {
      beforeQuit = NodeFS.readFileSync(restarts, "utf8").includes("ends before-quit");
    } catch {
      throw new Error("quit-native-chat: could not read quit steps");
    }
    assert.isTrue(beforeQuit, "missing before-quit");
    assert.isFalse(output.join("").includes("lazurio-app-e2e quit-held"), "a second quit was held");
  });
});
