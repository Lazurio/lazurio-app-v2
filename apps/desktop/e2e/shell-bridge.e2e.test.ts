// End-to-end: the shell's bridge of the unified window (ShellBridge.ts, round 6) answers only the
// window's top bar, and only with Native Chat's flag. The app's other local page asks in vain, and
// neither Chat's window nor the right panel's page has the bridge: the panel's real Launchpad page,
// loaded through the fake tailnet helper, has none. Choosing another Environment moves the panel.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the node's cue.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server is the Launchpads.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const A = "launchpad.env-a.e2e.lazurio.io";
const B = "launchpad.env-b.e2e.lazurio.io";

let auth: FakeAuthHarness;
let app: ElectronApplication | undefined;
let userData: string | undefined;
let pageServer: NodeHttps.Server;
let control: NodeHttp.Server;
let upstream = "";
let runningUrl = "";

beforeAll(async () => {
  auth = await startFakeAuth();
  // Each Launchpad's page names its host, so the test sees which Environment the panel shows.
  const { cert, key } = selfSigned([A, B]);
  pageServer = NodeHttps.createServer({ cert, key }, (request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>${request.headers.host ?? ""}</title><p>launchpad</p>`);
  });
  await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
  const page = pageServer.address();
  if (page === null || typeof page === "string") throw new Error("no page server");
  upstream = `127.0.0.1:${page.port}`;
  // The node runs at once.
  control = NodeHttp.createServer((_request, response) => response.end());
  await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
  const cue = control.address();
  if (cue === null || typeof cue === "string") throw new Error("no control server");
  runningUrl = `http://127.0.0.1:${cue.port}/running`;
});

afterAll(async () => {
  await auth.close();
  await new Promise<void>((resolve) => pageServer.close(() => resolve()));
  await new Promise<void>((resolve) => control.close(() => resolve()));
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

const launch = (nativeChat: boolean) => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  delete env["LAZURIO_APP_NATIVE_CHAT"];
  return _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      // The Launchpads' run-time certificate, this launch only.
      "--ignore-certificate-errors",
      ...(nativeChat ? ["--show-native-chat"] : []),
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_NODE: process.execPath,
      LAZURIO_APP_E2E_TAILNET_HELPER: NodePath.resolve(
        import.meta.dirname,
        "fake-tailnet-helper.ts",
      ),
      LAZURIO_FAKE_RUNNING_URL: runningUrl,
      LAZURIO_FAKE_UPSTREAM: upstream,
      LAZURIO_APP_DEV_TAILNETS: JSON.stringify([
        {
          tailnet: "e2e",
          controlUrl: "https://headscale.e2e.lazurio.invalid",
          hostname: "e2e-app",
          domains: ["e2e.lazurio.io"],
        },
      ]),
      ...(nativeChat
        ? {
            LAZURIO_APP_NATIVE_CHAT: "true",
            LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
            LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
              environment("00000000-0000-4000-8000-0000000e0001", "env-a"),
              environment("00000000-0000-4000-8000-0000000e0002", "env-b"),
            ]),
          }
        : {}),
    },
  });
};

// Runs a script in the loaded page whose address holds `part`, and gives its result; each ask is a
// round trip until the page is there.
const inPage = async (running: ElectronApplication, part: string, script: string) => {
  for (;;) {
    const result = await running.evaluate(
      async ({ webContents }, [wanted, code]): Promise<{ found: boolean; value?: unknown }> => {
        const page = webContents
          .getAllWebContents()
          .find((each) => each.getURL().includes(wanted) && !each.isLoading());
        if (page === undefined) return { found: false };
        return { found: true, value: await page.executeJavaScript(code, true) };
      },
      [part, script] as const,
    );
    if (result.found) return result.value;
  }
};

// The main window's column: Chat's bundle has the same address in its own session.
const askFromColumn = (running: ElectronApplication) =>
  running.evaluate(async ({ session, webContents }) => {
    const page = webContents
      .getAllWebContents()
      .find(
        (each) =>
          each.getURL() === "lazurio-app://shell/index.html" &&
          each.session === session.defaultSession,
      );
    return page?.executeJavaScript(
      `window.lazurio.shell.getState().then(() => "answered", () => "refused")`,
      true,
    );
  });

const ASK_STATE = `window.lazurio?.shell === undefined ? "no bridge" : window.lazurio.shell.getState().then((state) => ({ switcher: typeof state.switcher, panel: state.panel.open }), () => "refused")`;
// A loaded page's origin and title, and whether it has the app's bridge or Chat's former one.
const PAGE = `({ origin: location.origin, title: document.title, bridge: typeof window.lazurio, chatBridge: typeof window.lazurioChat })`;

describe("the shell's bridge", () => {
  it("answers the unified window's top bar alone; Chat and the panel's page have none", async () => {
    app = await launch(true);
    const chatPartition = await auth.signIn(app);
    await auth.waitForChatMounted(app, chatPartition);
    assert.deepStrictEqual(await inPage(app, "view=unified-topbar", ASK_STATE), {
      switcher: "object",
      panel: false,
    });
    // The app's own column is a local page too, but no top bar of the unified window.
    await columnPage(app);
    assert.strictEqual(await askFromColumn(app), "refused");
    // Chat's window, once its page has loaded, has its own preload, without either bridge.
    let chat: unknown = null;
    while (chat === null) {
      chat = await app.evaluate(
        ({ session, webContents }, [partition, script]) => {
          const page = webContents
            .getAllWebContents()
            .find(
              (each) =>
                each.session === session.fromPartition(partition) &&
                each.getURL() !== "" &&
                !each.isLoading(),
            );
          return page === undefined ? null : page.executeJavaScript(script, true);
        },
        [
          chatPartition,
          `({ bridge: typeof window.lazurio, chatBridge: typeof window.lazurioChat })`,
        ] as const,
      );
    }
    assert.deepStrictEqual(chat, { bridge: "undefined", chatBridge: "undefined" });
    // The top bar's toggle opens the right panel on the first Environment's Launchpad: loaded, at
    // that origin, without the bridge.
    await inPage(
      app,
      "view=unified-topbar",
      `(document.querySelector('[data-action="panel-toggle"]').click(), "asked")`,
    );
    assert.deepStrictEqual(await inPage(app, `https://${A}/`, PAGE), {
      origin: `https://${A}`,
      title: A,
      bridge: "undefined",
      chatBridge: "undefined",
    });
    assert.deepStrictEqual(await inPage(app, "view=unified-topbar", ASK_STATE), {
      switcher: "object",
      panel: true,
    });
    // The toggle says the panel shows once the bar has its state.
    for (;;) {
      const pressed = await inPage(
        app,
        "view=unified-topbar",
        `document.querySelector('[data-action="panel-toggle"]').getAttribute("aria-pressed")`,
      );
      if (pressed === "true") break;
    }
    // Choosing the other Environment (Domů: Env a, then Env b) moves the open panel to its page.
    await inPage(
      app,
      "view=unified-topbar",
      `(async () => {
        await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
        await window.lazurio.shell.command({ _tag: "SwitcherMove", by: 1 });
        await window.lazurio.shell.command({ _tag: "SwitcherChoose" });
        return "chosen";
      })()`,
    );
    assert.deepStrictEqual(await inPage(app, `https://${B}/`, PAGE), {
      origin: `https://${B}`,
      title: B,
      bridge: "undefined",
      chatBridge: "undefined",
    });
    // The earlier Environment's page is gone.
    assert.strictEqual(
      await app.evaluate(
        ({ webContents }, host) =>
          webContents
            .getAllWebContents()
            .filter((each) => !each.isDestroyed() && each.getURL().includes(host)).length,
        A,
      ),
      0,
    );
  });

  it("answers only the unified top bar without switcher or panel toggle when Native Chat's flag is off, and refuses the column", async () => {
    app = await launch(false);
    await columnPage(app);
    assert.strictEqual(await askFromColumn(app), "refused");
    assert.deepStrictEqual(
      await inPage(
        app,
        "view=unified-topbar",
        `window.lazurio.shell.getState().then((state) => ({ switcher: "switcher" in state, panel: state.panel.open, toggles: "toggles" in state.panel, frame: state.frame }))`,
      ),
      { switcher: false, panel: false, toggles: false, frame: null },
    );
    // The bar draws neither control, which would do nothing here.
    assert.deepStrictEqual(
      await inPage(
        app,
        "view=unified-topbar",
        `({ switcher: document.querySelector('[data-action="environment-switcher"]') !== null, toggle: document.querySelector('[data-action="panel-toggle"]') !== null })`,
      ),
      { switcher: false, toggle: false },
    );
  });
});
