// End-to-end: with Native Chat on, the main process takes Cmd+Shift+E (Ctrl+Shift+E elsewhere)
// before Chat's page and the app's own pages, which never see it (EnvironmentShortcut.ts); with
// Native Chat off, the pages keep it.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let app: ElectronApplication | undefined;
let userData: string | undefined;
const output: Array<string> = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (userData !== undefined) removeUserData(userData);
  userData = undefined;
  output.length = 0;
});

const launch = async (nativeChat: boolean) => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  delete env["LAZURIO_APP_NATIVE_CHAT"];
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      ...(nativeChat ? { LAZURIO_APP_NATIVE_CHAT: "true" } : {}),
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  return app;
};

const COLUMN = "lazurio-app://shell/index.html";
const CHAT = "lazurio-app://shell/index.html?view=native-chat";

// Sends Cmd/Ctrl+Shift and a key to the page at `address`, as a person types it there, and gives
// the keys its page saw.
const typedIn = (
  running: ElectronApplication,
  address: string,
  keyCode: string,
  command: "control" | "meta",
) =>
  running.evaluate(
    async ({ webContents }, [wanted, key, modifier]) => {
      const page = webContents.getAllWebContents().find((each) => each.getURL() === wanted);
      if (page === undefined) throw new Error(`no page ${wanted}`);
      await page.executeJavaScript(
        `window.seenKeys = []; window.addEventListener("keydown", (event) => window.seenKeys.push(event.code), true);`,
        true,
      );
      page.sendInputEvent({ type: "keyDown", keyCode: key, modifiers: [modifier, "shift"] });
      page.sendInputEvent({ type: "keyUp", keyCode: key, modifiers: [modifier, "shift"] });
      // A key the page does get, after the one under test: once it arrives, the first one has too.
      page.sendInputEvent({ type: "keyDown", keyCode: "F", modifiers: [modifier, "shift"] });
      return (await page.executeJavaScript(
        `new Promise((resolve) => { const wait = () => window.seenKeys.includes("KeyF") ? resolve(window.seenKeys) : requestAnimationFrame(wait); wait(); })`,
        true,
      )) as ReadonlyArray<string>;
    },
    [address, keyCode, command] as const,
  );

const withCommandKey = (body: (command: "control" | "meta") => Promise<void>) =>
  Effect.flatMap(HostProcess.Platform, (platform) =>
    Effect.promise(() => body(platform === "darwin" ? "meta" : "control")),
  );

const logged = (line: string) => output.join("").split(line).length - 1;

// Resolves once the app has written the line to its standard output `times` times.
const loggedTimes = (running: ElectronApplication, line: string, times: number): Promise<void> =>
  new Promise((resolve) => {
    const check = () => {
      if (logged(line) < times) return;
      running.process().stdout?.off("data", check);
      resolve();
    };
    running.process().stdout?.on("data", check);
    check();
  });

describe("the Environment switcher's shortcut", () => {
  it.effect("goes to the main process, never to Chat's page or the app's own pages", () =>
    withCommandKey(async (command) => {
      const running = await launch(true);
      await columnPage(running);
      await localPage(running, "view=native-chat");
      assert.notInclude(await typedIn(running, CHAT, "E", command), "KeyE");
      assert.notInclude(await typedIn(running, COLUMN, "E", command), "KeyE");
      // The first opens the switcher's dialog, the second closes it.
      await loggedTimes(running, "Environment switcher closed", 1);
      assert.strictEqual(logged("Environment switcher opened"), 1);
      assert.strictEqual(logged("Environment switcher closed"), 1);
    }),
  );

  it.effect("stays the pages' own while Native Chat is off", () =>
    withCommandKey(async (command) => {
      const running = await launch(false);
      await columnPage(running);
      assert.include(await typedIn(running, COLUMN, "E", command), "KeyE");
      assert.strictEqual(logged("Environment switcher opened"), 0);
    }),
  );
});
