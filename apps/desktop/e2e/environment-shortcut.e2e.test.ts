// End-to-end: with Native Chat on, the main process takes Cmd+Shift+E (Ctrl+Shift+E elsewhere)
// before Chat's page and the app's own pages, which never see it (EnvironmentShortcut.ts); with
// Native Chat off, the pages keep it.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let auth: FakeAuthHarness;
let app: ElectronApplication | undefined;
let userData: string | undefined;
const output: Array<string> = [];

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
      ...(nativeChat
        ? { LAZURIO_APP_NATIVE_CHAT: "true", LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer }
        : {}),
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  return app;
};

const SHELL_ENTRY = "lazurio-app://shell/index.html";
type TargetPage = "column" | "chat";

const waitForChatPage = (running: ElectronApplication, partition: string) =>
  running.evaluate(async ({ app: electronApp, session, webContents }, chatPartition) => {
    const chatSession = session.fromPartition(chatPartition);
    const findChat = () =>
      webContents
        .getAllWebContents()
        .find((each) => !each.isDestroyed() && each.session === chatSession);
    const chat =
      findChat() ??
      (await new Promise<Electron.WebContents>((resolve) => {
        const onCreated = (_event: Electron.Event, contents: Electron.WebContents) => {
          if (!contents.isDestroyed() && contents.session === chatSession) {
            electronApp.off("web-contents-created", onCreated);
            resolve(contents);
          }
        };
        electronApp.on("web-contents-created", onCreated);
      }));
    if (chat.isLoading() || !chat.getURL().startsWith("lazurio-app://shell/index.html")) {
      await new Promise<void>((resolve) => {
        const onFinish = () => {
          if (chat.getURL().startsWith("lazurio-app://shell/index.html")) {
            chat.off("did-finish-load", onFinish);
            resolve();
          }
        };
        chat.on("did-finish-load", onFinish);
      });
    }
    return { id: chat.id, url: chat.getURL() };
  }, partition);

// Sends Cmd/Ctrl+Shift and a key to the page identified by both its Electron session and URL, as a
// person types it there, and gives the keys its page saw.
const typedIn = (
  running: ElectronApplication,
  target: TargetPage,
  keyCode: string,
  command: "control" | "meta",
  chatPartition?: string,
) =>
  running.evaluate(
    async ({ session, webContents }, [kind, entry, key, modifier, partition]) => {
      const expectedSession =
        kind === "chat" ? session.fromPartition(partition ?? "") : session.defaultSession;
      const page = webContents
        .getAllWebContents()
        .find(
          (each) =>
            !each.isDestroyed() &&
            each.session === expectedSession &&
            (kind === "chat" ? each.getURL().startsWith(entry) : each.getURL() === entry),
        );
      if (page === undefined) throw new Error(`no ${kind} page at ${entry}`);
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
    [target, SHELL_ENTRY, keyCode, command, chatPartition] as const,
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
      const partition = await auth.signIn(running);
      const chat = await waitForChatPage(running, partition);
      assert.isTrue(chat.url.startsWith(SHELL_ENTRY));
      assert.notInclude(await typedIn(running, "chat", "E", command, partition), "KeyE");
      assert.notInclude(await typedIn(running, "column", "E", command, partition), "KeyE");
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
      assert.include(await typedIn(running, "column", "E", command), "KeyE");
      assert.strictEqual(logged("Environment switcher opened"), 0);
    }),
  );
});
