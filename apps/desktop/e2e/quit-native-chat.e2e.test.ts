// End-to-end: a quit with Native Chat and Agent Desktop's window open ends as one quit (#26). While
// the program ends, its parts end last-started first, and Agent Desktop's window closes after the
// program's own "window-all-closed" listener went: Electron would then start a second quit by
// itself, which the start's hold (holdQuit, main.ts) keeps waiting and says as "quit-held". The app
// keeps a listener to its end, so no second quit comes.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { removeUserData, temporaryUserData } from "./user-data.ts";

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
    const running = await launch();
    app = running;
    const output: Array<string> = [];
    running.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    // The unified window is up with Native Chat's view in it: its top bar and Chat's page loaded.
    for (;;) {
      const open = await running.evaluate(({ session, webContents }) => {
        const chat = session.fromPartition("persist:lazurio-chat");
        const loaded = webContents.getAllWebContents().filter((each) => !each.isLoading());
        return (
          loaded.some((each) => each.getURL().includes("view=unified-topbar")) &&
          loaded.some((each) => each.session === chat && each.getURL() !== "")
        );
      });
      if (open) break;
    }
    // Agent Desktop's window from the View menu: the window that closes last while the program ends.
    await running.evaluate(({ Menu }) => {
      const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []);
      items?.find((item) => item.label === "Agent Desktop…")?.click();
    });
    for (;;) {
      const count = await running.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
      if (count >= 2) break;
    }
    const process = running.process();
    await running.close();
    app = undefined;
    // The app ended by itself, not by a crash after its own end began.
    assert.strictEqual(process.exitCode, 0);
    // The quit went through the program's own end, and nothing quit a second time meanwhile.
    const restarts = NodePath.join(userData ?? "", "e2e-restarts");
    assert.include(NodeFS.readFileSync(restarts, "utf8"), "ends before-quit");
    assert.notInclude(output.join(""), "lazurio-app-e2e quit-held");
  });
});
