// End-to-end: dictation in Chat (PagePermissions.mayUseMicrophone). With Native Chat on, the pinned
// Chat bundle in the verified account’s partition gets the microphone and nothing else; the app's own page at
// the same origin in defaultSession gets neither. Chromium's fake device stands in for a microphone,
// so a granted request gives a stream and a refused one NotAllowedError.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let auth: FakeAuthHarness;
let app: ElectronApplication | undefined;
let userData: string | undefined;

beforeAll(async () => {
  auth = await startFakeAuth();
});

afterAll(async () => {
  await app?.close();
  if (userData !== undefined) removeUserData(userData);
  await auth.close();
});

// In the page of the session `partition` at the app's origin: what getUserMedia gives for the
// constraints, and what the permission check says of the microphone and the camera.
const asked = (running: ElectronApplication, partition: string | null) =>
  running.evaluate(async ({ app: electronApp, session, webContents }, wanted) => {
    const loaded = () =>
      webContents
        .getAllWebContents()
        .find(
          (contents) =>
            (wanted === null ? session.defaultSession : session.fromPartition(wanted)) ===
              contents.session &&
            contents.getURL().startsWith("lazurio-app://shell/") &&
            !contents.isLoading(),
        );
    let page = loaded();
    // Until the page has loaded: any page's next stop of loading, or a page made meanwhile.
    while (page === undefined) {
      await new Promise<void>((resolve) => {
        const watch = (contents: Electron.WebContents) =>
          contents.once("did-stop-loading", () => resolve());
        webContents.getAllWebContents().forEach(watch);
        electronApp.once("web-contents-created", (_event, contents) => watch(contents));
      });
      page = loaded();
    }
    return (await page.executeJavaScript(
      `(async () => {
          const media = (constraints) => navigator.mediaDevices.getUserMedia(constraints).then(
            (stream) => { stream.getTracks().forEach((track) => track.stop()); return "granted"; },
            (error) => error.name,
          );
          const state = (name) => navigator.permissions.query({ name }).then((s) => s.state, (e) => e.name);
          return {
            audio: await media({ audio: true }),
            video: await media({ video: true }),
            both: await media({ audio: true, video: true }),
            microphone: await state("microphone"),
            camera: await state("camera"),
          };
        })()`,
      true,
    )) as Record<string, string>;
  }, partition);

describe("dictation in Chat", () => {
  it("gives the Chat bundle the microphone alone, and the app's own page nothing", async () => {
    userData = temporaryUserData();
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    app = await _electron.launch({
      args: [
        NodePath.resolve(import.meta.dirname, ".."),
        "--show-native-chat",
        "--use-fake-device-for-media-stream",
      ],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
        LAZURIO_APP_NATIVE_CHAT: "true",
      },
    });
    await columnPage(app);
    const chatPartition = await auth.signIn(app);

    assert.deepStrictEqual(await asked(app, chatPartition), {
      audio: "granted",
      video: "NotAllowedError",
      both: "NotAllowedError",
      microphone: "granted",
      camera: "denied",
    });
    assert.deepStrictEqual(await asked(app, null), {
      audio: "NotAllowedError",
      video: "NotAllowedError",
      both: "NotAllowedError",
      microphone: "denied",
      camera: "denied",
    });
  });
});
