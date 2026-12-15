// End-to-end: Agent Desktop's switch in its window (docs/adr/0006, contract v3 in the app), which
// --show-agent-desktop opens at the start, as a coordinator does over SSH.
// The person adds the Environment the main window shows, turns its switch on, signs in in the
// "system's browser" (the test follows the address the app hands over), and the app gives the
// Device helper a hand-over from Lazurio Auth. A fake Lazurio Auth on the loopback, a fake Device
// helper (src/main/fake-device-helper.ts, "v3") and a local HTTPS server for the Environment's
// Lazurio play the rest; --host-resolver-rules and --ignore-certificate-errors are this test's, not
// the app's. Nothing reaches the network.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test removes the permission guide's file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Plain HTTP and HTTPS servers play Lazurio Auth and the Environment.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays the Environment's Lazurio.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its fixture on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { agentDesktopStarts } from "./agent-desktop-quit.ts";
import { selfSigned } from "./certificate.ts";
import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const ENVIRONMENT_HOST = "launchpad.e2e.lazurio.io";
const ENVIRONMENT = `https://${ENVIRONMENT_HOST}`;
// The names the Environment's Lazurio gives in shell.json; its address alone would give "E2e".
const ENVIRONMENT_NAME = "Testovací Prostředí Žofie";
const ORGANIZATION_NAME = "Ukázková Organizace";
// The page's session cookie, which the read of shell.json carries as the page's own requests do.
const SESSION_COOKIE = "lazurio_e2e_session=e2e-cookie-value";
// Each request for shell.json: its cookie and whether it had an Authorization header.
const shellReads: Array<{ readonly cookie: string; readonly authorization: boolean }> = [];

let launchpad: NodeHttps.Server;
let auth: NodeHttp.Server;
let issuer: string;
let userData: string;
let app: ElectronApplication;
let shell: Page;
// The main window's status column, hidden unless shown.
let column: Page;
let launchpadPort = 0;
const output: Array<string> = [];
// What the fake Lazurio Auth saw: each hand-over's origin, and each hand-over it gave.
const handOverOrigins: Array<string> = [];
const handOversGiven: Array<string> = [];
let signIns = 0;

const randomPart = (bytes: number): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

// The nonce of each authorization, by its code, for the ID token the code buys.
const nonces = new Map<string, string>();
const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
// An unsigned ID token: the app takes it straight from the token endpoint over TLS, so it checks
// its claims, not a signature (AuthClient).
const idToken = (nonce: string) => {
  return [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: "lazurio-app",
      azp: "lazurio-app",
      sub: "e2e-person",
      nonce,
      // Fixed: issued in the past and valid far ahead, whatever the runner's clock says.
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");
};

// An unsigned access token as Auth narrows it: a refresh with exactly scope=lazurio-device-entry
// answers that scope and its one audience (HumanAndMachine-ai/Auth docs/device-channel-entry.md).
const accessToken = (scope: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: scope === "lazurio-device-entry" ? "lazurio-device-entry" : "account",
      azp: "lazurio-app",
      sub: "e2e-person",
      scope,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");
// Check 2 of device-hand-over: exactly the scope lazurio-device-entry and its one audience.
const takesHandOver = (authorization: string | undefined) => {
  const token = (authorization ?? "").replace(/^Bearer /u, "");
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
      readonly scope?: string;
      readonly aud?: string;
    };
    return claims.scope === "lazurio-device-entry" && claims.aud === "lazurio-device-entry";
  } catch {
    return false;
  }
};

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

// Lazurio Auth for the app's public client: discovery, the authorization's redirect, the token
// endpoint, revocation and the Device hand-over.
const serveAuth = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const url = new URL(request.url ?? "/", issuer);
  const path = url.pathname.replace(new URL(issuer).pathname, "");
  const body = await readBody(request);
  switch (`${request.method} ${path}`) {
    case "GET /.well-known/openid-configuration":
      return json(response, 200, {
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
      });
    case "GET /protocol/openid-connect/auth": {
      signIns += 1;
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      const code = `code-${randomPart(8)}`;
      nonces.set(code, url.searchParams.get("nonce") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("iss", issuer);
      response.writeHead(302, { location: back.toString() });
      response.end();
      return;
    }
    case "POST /protocol/openid-connect/token": {
      const form = new URLSearchParams(body);
      const nonce = nonces.get(form.get("code") ?? "");
      return json(response, 200, {
        ...(form.get("grant_type") === "authorization_code" && nonce !== undefined
          ? { id_token: idToken(nonce) }
          : {}),
        access_token: accessToken(form.get("scope") ?? "openid lazurio-device-entry"),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: `refresh-${randomPart(16)}`,
        scope: form.get("scope") ?? "openid lazurio-device-entry",
        grant: form.get("grant_type"),
      });
    }
    case "POST /protocol/openid-connect/revoke":
      response.writeHead(200);
      response.end();
      return;
    case "POST /lazurio-agent-entry/device-hand-over": {
      if (!takesHandOver(request.headers.authorization)) {
        return json(response, 401, { error: "unauthorized" });
      }
      const origin = (JSON.parse(body) as { readonly origin?: string }).origin ?? "";
      handOverOrigins.push(origin);
      if (origin !== ENVIRONMENT) return json(response, 404, {});
      const handOver = randomPart(32);
      handOversGiven.push(handOver);
      return json(response, 200, { handOver, expiresIn: 60 });
    }
    default:
      response.writeHead(404);
      response.end();
  }
};

let registerStart: ReturnType<typeof agentDesktopStarts>;
let current: ReturnType<typeof registerStart>;
// A rejected launch leaves app pointing at the last process Playwright returned.
let attached: typeof current;

// Vitest can time out while the body is still awaiting Playwright. Capture synchronously,
// before another test can close the same app or launch again with the same profile.
beforeEach(({ signal, onTestFailed }) => {
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    process.stderr.write(`agent-desktop snapshot ${current.snapshot()}\n`);
  };
  signal.addEventListener("abort", report, { once: true });
  onTestFailed(report);
  return () => signal.removeEventListener("abort", report);
});

const closeApp = async () => {
  const start = attached;
  current = start;
  start.phase = "close";
  try {
    await app.close();
    start.phase = "closed";
  } catch (error) {
    throw start.failure(error);
  }
};

const startApp = (fakeHelperSettings: Record<string, string>) => {
  const rules = [`MAP ${ENVIRONMENT_HOST} 127.0.0.1:${launchpadPort}`, "MAP * ~NOTFOUND"];
  return _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--show-agent-desktop",
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `${ENVIRONMENT}/settings/tools`,
      LAZURIO_APP_E2E_NODE: process.execPath,
      LAZURIO_APP_E2E_DEVICE_HELPER: NodePath.resolve(
        import.meta.dirname,
        "..",
        "src",
        "main",
        "fake-device-helper.ts",
      ),
      LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
      // The first start connects; the second ends at once and needs a new hand-over, whose start
      // is refused because the utility is paired.
      LAZURIO_FAKE_DEVICE_OUTCOMES: "connected,needs-hand-over,refused:agent_desktop_paired",
      ...fakeHelperSettings,
    },
  });
};

const launch = async (fakeHelperSettings: Record<string, string> = {}) => {
  const start = registerStart(attached);
  current = start;
  output.length = 0;
  try {
    app = await startApp(fakeHelperSettings);
    attached = start;
    start.child = app.process();
    start.phase = "first window";
    app.process().stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output.push(text);
      start.observe(text);
    });
    await app.firstWindow();
    // Every switch lives in the Agent Desktop window, which --show-agent-desktop opens before the
    // column: the column is found by its address.
    start.phase = "Agent Desktop";
    shell = await localPage(app, "view=agent-desktop");
    start.phase = "column";
    column = await columnPage(app);
    start.phase = "test";
  } catch (error) {
    throw start.failure(error);
  }
};

beforeAll(async () => {
  const { cert, key } = selfSigned([ENVIRONMENT_HOST]);
  launchpad = NodeHttps.createServer({ cert, key }, (request, response) => {
    request.resume();
    if (request.url === "/.lazurio/shell.json") {
      shellReads.push({
        cookie: request.headers.cookie ?? "",
        authorization: request.headers.authorization !== undefined,
      });
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(
        JSON.stringify({
          schema: "lazurio.shell.v1",
          current: "env-e2e",
          environments: [
            {
              id: "env-e2e",
              label: "e2e",
              kind: "work",
              organizations: ["ukazkova"],
              assignee: "e2e-person",
              name: ENVIRONMENT_NAME,
            },
          ],
          organizations: [
            { slug: "ukazkova", name: ORGANIZATION_NAME, avatar: null, dashboard: null },
          ],
        }),
      );
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${SESSION_COOKIE}; Path=/; Secure; HttpOnly; SameSite=Lax`,
    });
    response.end(`<!doctype html><title>Launchpad</title><p id="launchpad">launchpad</p>`);
  });
  await new Promise<void>((resolve) => launchpad.listen(0, "127.0.0.1", resolve));
  const launchpadAddress = launchpad.address();
  if (launchpadAddress === null || typeof launchpadAddress === "string") throw new Error("no port");
  launchpadPort = launchpadAddress.port;

  auth = NodeHttp.createServer((request, response) => {
    serveAuth(request, response).catch(() => {
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  const authAddress = auth.address();
  if (authAddress === null || typeof authAddress === "string") throw new Error("no port");
  issuer = `http://127.0.0.1:${authAddress.port}/realms/workspace`;

  userData = temporaryUserData();
  registerStart = agentDesktopStarts(userData);
  await launch();
});

afterAll(async () => {
  if (app !== undefined) await closeApp();
  removeUserData(userData);
  for (const server of [launchpad, auth]) {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
});

// Resolves with the address the app handed to the system's browser after the given mark.
const handedToBrowser = (from: number): Promise<string> =>
  new Promise((resolve) => {
    const check = () => {
      const match = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from));
      if (match?.[1] === undefined) return;
      app.process().stdout?.off("data", check);
      resolve(match[1]);
    };
    app.process().stdout?.on("data", check);
    check();
  });
const mark = () => output.join("").length;

// The notices of this launch, as the app keeps them: one at the start may come before the test
// listens to its output.
const notices = async (): Promise<string> =>
  (
    (await app.evaluate(() => Reflect.get(globalThis, "lazurioAppE2eNotices"))) as Array<string>
  ).join("\n");

// Resolves once the app has given the notice, which may come a moment after the window shows the
// state it is about.
const noticed = (text: string) => expect.poll(notices).toContain(text);

const environmentRow = () => shell.locator(`[data-device-switch="${ENVIRONMENT}"]`);
const inPhase = (phase: string, state?: string) =>
  shell
    .locator(
      `[data-device-switch="${ENVIRONMENT}"][data-switch-phase="${phase}"]${
        state === undefined ? "" : `[data-state="${state}"]`
      }`,
    )
    .waitFor();
const section = () => shell.locator('section[data-device-state="ready"]');

// Runs a script in the remote view's page, from the main process, once it shows the Environment.
const inRemotePage = (script: string): Promise<unknown> =>
  app.evaluate(async ({ BaseWindow }, code) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    const contents = view.webContents;
    if (contents.isLoading() || contents.getURL() === "") {
      await new Promise<void>((resolve) => contents.once("did-stop-loading", () => resolve()));
    }
    return contents.executeJavaScript(code, true);
  }, script);

const screenshot = async (name: string) => {
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory === undefined || directory === "") return;
  await shell
    .locator("section[data-device-state]")
    .screenshot({ path: NodePath.join(directory, name) });
};

describe("Agent Desktop's switch", () => {
  it("offers to add the Environment the main window shows, signed out and with no switch", async () => {
    await section().waitFor();
    await shell.locator('[data-device-account="signed-out"]').waitFor();
    await shell.locator(`[data-device-add="${ENVIRONMENT}"]`).waitFor();
    await shell.locator('[data-device-environments="none"]').waitFor();
    // The window says plainly what a switch turns on: full control, the mouse and keyboard too, and
    // that the agent works with whatever window is on top.
    assert.match(
      await shell.locator("[data-device-lead]").innerText(),
      /full control of this computer.*mouse.*keyboard.*whatever window is on top|plné ovládání tohoto počítače.*myší.*klávesnici.*zrovna navrchu/su,
    );
    const calls = await shell.evaluate(() => Object.keys(window.lazurio.device).toSorted());
    assert.deepStrictEqual(calls, [
      "addEnvironment",
      "answerPermissionGuide",
      "askScreenRecording",
      "checkScreenCapture",
      "getState",
      "openPermissionSettings",
      "openWindow",
      "removeEnvironment",
      "restartApp",
      "setSwitch",
      "signOut",
      "stop",
      "subscribe",
    ]);
    // Off a Mac no permission shows, and none can be opened.
    assert.strictEqual(await shell.locator("[data-device-permissions]").count(), 0);
  });

  // The Agent Desktop window has no menu (DevicePanel). On Windows and Linux a menu bar sits inside
  // the window, and Electron's isMenuBarVisible reports it (views: the root view's menu bar); the
  // app has a menu of its own that would show there. macOS has no menu bar in a window at all.
  // Read only: removing the menu here would hide what the test looks for.
  const agentDesktopMenu = async () => {
    const mac = (await shell.evaluate(() => navigator.platform)).startsWith("Mac");
    return app.evaluate(({ BaseWindow, Menu }, onMac) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents.getURL().includes("view=agent-desktop"),
        ),
      );
      if (window === undefined) throw new Error("no Agent Desktop window");
      return {
        appMenu: (Menu.getApplicationMenu()?.items.length ?? 0) > 0,
        menuBar: !onMac && window.isMenuBarVisible() ? "shown" : "none",
      };
    }, mac);
  };

  it("gives the Agent Desktop window no menu, also after the app builds its menu again", async () => {
    assert.deepStrictEqual(await agentDesktopMenu(), { appMenu: true, menuBar: "none" });
    // Showing and hiding the status column builds the app's menu again (Menu.setApplicationMenu),
    // which on Windows and Linux sets it on every window.
    await column.evaluate(() => window.lazurio.setStatusPanel(true));
    assert.deepStrictEqual(await agentDesktopMenu(), { appMenu: true, menuBar: "none" });
    await column.evaluate(() => window.lazurio.setStatusPanel(false));
    assert.deepStrictEqual(await agentDesktopMenu(), { appMenu: true, menuBar: "none" });
  });

  it("gives the Environment's page no way to the switches", async () => {
    const reached = await inRemotePage(
      `[location.origin, typeof window.lazurio, typeof globalThis.ipcRenderer, typeof globalThis.require, Object.getOwnPropertyNames(window).filter((name) => /lazurio|ipc|electron/iu.test(name))]`,
    );
    assert.deepStrictEqual(reached, [ENVIRONMENT, "undefined", "undefined", "undefined", []]);
  });

  it("adds the Environment with its switch off, named as its Lazurio names it", async () => {
    const before = shellReads.length;
    await shell.locator('[data-action="device-add"]').click();
    await inPhase("off", "off");
    // The app reads shell.json once, as the main window's page does: its cookie, no token.
    await environmentRow().locator(".ad__env-name strong", { hasText: ENVIRONMENT_NAME }).waitFor();
    assert.strictEqual(
      await environmentRow().locator(".ad__env-name small").innerText(),
      ORGANIZATION_NAME,
    );
    assert.deepStrictEqual(shellReads.slice(before), [
      { cookie: SESSION_COOKIE, authorization: false },
    ]);
    assert.strictEqual(await shell.locator("[data-device-add]").count(), 0);
    assert.strictEqual(await environmentRow().locator("[data-switch-problem]").count(), 0);
    // An Off switch says so in a word; what turning it on does sits behind the window's "?".
    assert.match(
      await environmentRow().locator("[data-row-state]").innerText(),
      /^(Off|Vypnuto)$/u,
    );
    await shell.locator(".ad__head .ad__help summary").click();
    assert.match(
      await shell.locator(".ad__head .ad__help p").innerText(),
      /works the way you do.*Stop|pracuje jako vy.*Zastavit/su,
    );
    await shell.locator(".ad__head .ad__help summary").click();
  });

  it("signs in in the browser when the switch goes on, then starts the channel with a hand-over", async () => {
    const from = mark();
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("signing-in");
    // The system's browser: it follows Lazurio Auth's redirect back to the app's loopback.
    const address = await handedToBrowser(from);
    assert.isTrue(address.startsWith(`${issuer}/protocol/openid-connect/auth?`));
    // For another browser or profile, the row offers the very address; the window never gets it.
    const copy = environmentRow().locator('[data-action="device-copy-sign-in"]');
    await copy.click();
    await environmentRow()
      .locator('[data-action="device-copy-sign-in"]', { hasText: /^(Copied|Zkopírováno)$/u })
      .waitFor();
    assert.strictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), address);
    const waiting = JSON.stringify(await shell.evaluate(() => window.lazurio.device.getState()));
    assert.include(waiting, '"signInCopyable":true');
    assert.notInclude(waiting, address);
    assert.notInclude(await shell.content(), address);
    // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
    const back = await fetch(address);
    assert.strictEqual(back.status, 200);
    await inPhase("channel", "connected");
    // The sign-in is over, and its address with it.
    await copy.waitFor({ state: "detached" });
    await shell.locator('[data-device-account="signed-in"]').waitFor();
    assert.strictEqual(signIns, 1);
    assert.deepStrictEqual(handOverOrigins, [ENVIRONMENT]);
    assert.isTrue(await environmentRow().locator('[data-action="device-switch"]').isChecked());
    // The hand-over reaches neither the window's state nor the app's output.
    const state = JSON.stringify(await shell.evaluate(() => window.lazurio.device.getState()));
    for (const handOver of handOversGiven) {
      assert.notInclude(state, handOver);
      assert.isFalse(output.join("").includes(handOver));
    }
    await screenshot("integration-section.png");
  });

  it("stops the channel when the switch goes off", async () => {
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("off", "off");
    // The channel stops before the consent is revoked, so the row may show off a moment before it
    // shows unchecked.
    await environmentRow().locator('[data-action="device-switch"][aria-checked="false"]').waitFor();
  });

  it("asks for a new hand-over after NeedsHandOver, and goes off with the reason after Refused", async () => {
    await environmentRow().locator('[data-action="device-switch"]').click();
    // The app also sends StopChannel, so the helper forgets the channel; the reason stays with the
    // switch.
    await environmentRow().locator("[data-switch-problem]").waitFor();
    await inPhase("off", "off");
    // No second sign-in: the session from before still holds.
    assert.strictEqual(signIns, 1);
    assert.deepStrictEqual(handOverOrigins, [ENVIRONMENT, ENVIRONMENT, ENVIRONMENT]);
    const problem = environmentRow().locator("[data-switch-problem]");
    assert.match(
      await problem.locator(".ad__problem-text").innerText(),
      /old Lazurio Agent Desktop|starého Lazurio Agent Desktopu/u,
    );
    assert.strictEqual(await problem.getAttribute("data-switch-problem"), "agent_desktop_paired");
    // The outcome of this attempt, with its time: the cause may be gone before the next one.
    const at = Number(
      await problem.locator("[data-switch-problem-at]").getAttribute("data-switch-problem-at"),
    );
    assert.isTrue(Number.isSafeInteger(at) && at > 0);
    assert.match(
      await problem.locator("[data-switch-problem-at]").innerText(),
      /^(As of|Stav z) \d{1,2}:\d{2}/u,
    );
    // How to fix it: three steps, the utility's keychain entries among them.
    await problem.locator("[data-switch-fix] summary").click();
    const steps = await problem.locator("[data-switch-fix] ol").innerText();
    assert.match(steps, /Uninstall|odinstalujte/u);
    assert.match(steps, /io\.lazurio\.agent-desktop/u);
    await screenshot("integration-section-refused.png");
  });

  it("signs out of the app's Lazurio account", async () => {
    await shell.locator('[data-action="device-sign-out"]').click();
    await shell.locator('[data-device-account="signed-out"]').waitFor();
    await inPhase("off");
  });

  it("takes the sign-in's address away when the switch goes off before the sign-in ends", async () => {
    const from = mark();
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("signing-in");
    await handedToBrowser(from);
    const copy = environmentRow().locator('[data-action="device-copy-sign-in"]');
    await copy.waitFor();
    assert.match(
      await environmentRow().locator("[data-sign-in-elsewhere] p").innerText(),
      /default browser|výchozím prohlížeči/u,
    );
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("off");
    await copy.waitFor({ state: "detached" });
    assert.notInclude(
      JSON.stringify(await shell.evaluate(() => window.lazurio.device.getState())),
      "signInCopyable",
    );
  });

  // Last: it restarts the app. A switch the person left on goes on again by itself; signed out,
  // it opens no browser, goes off with its reason and tells the person (docs/adr/0006).
  it("keeps the added Environment and its switch across a restart, and says why it is off", async () => {
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("signing-in");
    await closeApp();
    // The app's output starts anew with each launch.
    await launch();
    const from = 0;
    await section().waitFor();
    await shell
      .locator(`[data-device-switch="${ENVIRONMENT}"] [data-switch-problem="signed-out"]`)
      .waitFor();
    // The notice says the consent stays: the switch is still on and connects again at the next
    // start, never that it is off.
    await noticed("Agent Desktop did not connect to the Environment");
    const notice = await notices();
    assert.include(notice, "Its switch stays on until you turn it off");
    assert.notInclude(notice, "switch is off");
    assert.isFalse(output.join("").slice(from).includes("system-browser"));
    assert.strictEqual(await shell.locator("[data-device-add]").count(), 0);
    // Off with its problem, the switch still shows the consent, which lasts until revoked.
    // A function: each launch has a page of its own.
    const toggle = () => environmentRow().locator('[data-action="device-switch"]');
    assert.strictEqual(await toggle().getAttribute("aria-checked"), "true");

    // On a Mac without its permissions, the consent shows too, with the permissions.
    await closeApp();
    await launch({ LAZURIO_APP_E2E_MAC_PERMISSIONS: "accessibility:denied,screen:denied" });
    await section().waitFor();
    await permissions().waitFor();
    await noticed("Agent Desktop does not connect to the Environment");
    assert.strictEqual(await toggle().getAttribute("aria-checked"), "true");

    // Without a Device helper (here one that cannot start), the Environment, its consent and the
    // account still show, a notice says why it does not connect, and the switch revokes it.
    await closeApp();
    await launch({ LAZURIO_APP_E2E_DEVICE_HELPER: "/nonexistent/fake-device-helper.ts" });
    await shell.locator('section[data-device-state="failed"]').waitFor();
    await noticed("Agent Desktop did not connect to the Environment");
    assert.strictEqual(await toggle().getAttribute("aria-checked"), "true");
    await shell.locator('[data-device-account="signed-out"]').waitFor();
    // One click revokes it, with no sign-in and no channel.
    await toggle().click();
    await shell
      .locator(
        `[data-device-switch="${ENVIRONMENT}"] [data-action="device-switch"][aria-checked="false"]`,
      )
      .waitFor();
    assert.isFalse(output.join("").includes("system-browser"));

    // Revoked, the switch stays off after the next start.
    await closeApp();
    await launch();
    await section().waitFor();
    await inPhase("off", "off");
    assert.strictEqual(await environmentRow().locator("[data-switch-problem]").count(), 0);
    await environmentRow().locator('[data-action="device-more"]').click();
    await environmentRow().locator('[data-action="device-remove"]').click();
    await shell.locator('[data-device-environments="none"]').waitFor();
    await shell.locator(`[data-device-add="${ENVIRONMENT}"]`).waitFor();
  });

  // Hides or minimizes the window and waits until it shows again ("show" after a hide, "restore"
  // after a minimize). The listener is in place before the action: on Windows the app restores
  // the window from within the minimize. A window that never comes back fails by the timeout.
  const backInView = (how: "hide" | "minimize") =>
    app.evaluate(async ({ BaseWindow }, action) => {
      const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      if (window === undefined) return false;
      await new Promise<void>((resolve) => {
        if (action === "hide") {
          window.once("show", () => resolve());
          window.hide();
        } else {
          window.once("restore", () => resolve());
          window.minimize();
        }
      });
      return window.isVisible() && !window.isMinimized();
    }, how);

  // It restarts the app with an agent that works as soon as its channel opens: the bar with Stop
  // shows over the page while the work lasts (docs/adr/0006: Stop is never hidden while an agent
  // works), and the status column, a surface for support, never opens by itself (Matěj, 2026-11-23).
  it("shows the bar with Stop while an agent works, and never opens the status column for it", async () => {
    await closeApp();
    await launch({ LAZURIO_FAKE_DEVICE_OUTCOMES: "working" });
    await shell.locator('[data-action="device-add"]').click();
    const from = mark();
    await environmentRow().locator('[data-action="device-switch"]').click();
    // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
    await fetch(await handedToBrowser(from));
    await inPhase("channel", "working");
    const bar = await localPage(app, "view=unified-topbar");
    await bar.locator('[data-strip-label="agent"] [data-action="device-stop"]').waitFor();
    // The strip's label says that an agent works; the window names the Environment as its Lazurio
    // does, and the row says nothing of the work, which the window's head says with Stop.
    assert.match(
      await bar.locator('[data-strip-label="agent"]').innerText(),
      /Agent working|Agent pracuje/u,
    );
    assert.strictEqual(await shell.locator(".ad__working small").innerText(), ENVIRONMENT_NAME);
    assert.strictEqual(await environmentRow().locator("[data-row-state]").count(), 0);
    const columnShown = () =>
      app.evaluate(({ BaseWindow }) => {
        const local = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null)
          ?.contentView.children[0];
        return local?.getVisible() === true && (local?.getBounds().width ?? 0) > 0;
      });
    // The label says that an agent works, with Stop; the column stays hidden.
    await column.evaluate(() => window.lazurio.status());
    assert.isFalse(await columnShown());
    // The person may still open it from View → App status, and hide it again, while the agent works.
    await app.evaluate(({ Menu }) => {
      const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []);
      items?.find((item) => item.accelerator === "CmdOrCtrl+Shift+D")?.click();
    });
    await column.evaluate(() => window.lazurio.status());
    assert.isTrue(await columnShown());
    await column.locator('[data-action="status-hide"]:not([disabled])').click();
    await column.evaluate(() => window.lazurio.status());
    assert.isFalse(await columnShown());
    // Closing the window, as with its X, keeps it shown while the agent works.
    const shownAfterClose = await app.evaluate(({ BaseWindow }) => {
      const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      window?.close();
      return window?.isVisible() === true;
    });
    assert.isTrue(shownAfterClose);
    assert.isFalse(await columnShown());
    await bar.locator('[data-action="device-stop"]').waitFor();
    // Hidden or minimized while the agent works, it shows again. Under Xvfb no window manager
    // minimizes a window, so Linux checks the hide only; Windows and macOS check both.
    assert.isTrue(await backInView("hide"));
    const linux = (await shell.evaluate(() => navigator.platform)).startsWith("Linux");
    if (!linux) assert.isTrue(await backInView("minimize"));
    // Once the work ends, the label goes and Hide works again.
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("off");
    await bar.locator('[data-strip-label="agent"]').waitFor({ state: "detached" });
    assert.isFalse(await columnShown());
    await environmentRow().locator('[data-action="device-more"]').click();
    await environmentRow().locator('[data-action="device-remove"]').click();
    await shell.locator('[data-device-environments="none"]').waitFor();
    // The next test signs in again.
    await shell.locator('[data-action="device-sign-out"]').click();
    await shell.locator('[data-device-account="signed-out"]').waitFor();
  });

  // Resolves once the app's output after the mark has the line.
  const said = (from: number, line: string): Promise<void> =>
    new Promise((resolve) => {
      const check = () => {
        if (!output.join("").slice(from).includes(`${line}\n`)) return;
        app.process().stdout?.off("data", check);
        resolve();
      };
      app.process().stdout?.on("data", check);
      check();
    });
  // Allows a simulated permission of macOS, as the person does in System Settings.
  const allow = (kind: "accessibility" | "screen") =>
    app.evaluate((_electron, which) => {
      Reflect.set(Reflect.get(globalThis, "lazurioAppE2eMacPermissions") ?? {}, which, true);
    }, kind);
  const permissions = () => shell.locator("[data-device-permissions]");

  const PANE = "x-apple.systempreferences:com.apple.preference.security";

  // It restarts the app as on a Mac without Accessibility and Screen Recording (docs/adr/0006,
  // point 6): the first start offers the guide, and after Not now the switch stays off and the
  // window leads through both, one step and one main button at a time.
  it("keeps the switch off on a Mac without its permissions, and leads through them one at a time", async () => {
    await closeApp();
    await launch({ LAZURIO_APP_E2E_MAC_PERMISSIONS: "accessibility:denied,screen:denied" });
    // The first start on a Mac offers the guide; Not now puts it away, for later starts too.
    await shell.locator('[data-device-permissions="offer"]').waitFor();
    await permissions().locator('[data-action="device-guide-later"]').click();
    await permissions().waitFor({ state: "detached" });
    await shell.locator('[data-action="device-add"]').click();
    await inPhase("off", "off");
    const signInsBefore = signIns;
    const handOversBefore = handOverOrigins.length;
    const from = mark();
    await environmentRow().locator('[data-action="device-switch"]').click();
    await shell.locator('[data-device-permissions="accessibility"]').waitFor();
    // The switch stayed off: no sign-in, no hand-over, nothing for the system's browser.
    await inPhase("off", "off");
    assert.isFalse(await environmentRow().locator('[data-action="device-switch"]').isChecked());
    assert.strictEqual(signIns, signInsBefore);
    assert.strictEqual(handOverOrigins.length, handOversBefore);
    assert.isFalse(output.join("").slice(from).includes("system-browser"));
    // One main button; the help for a row kept for another build is folded away.
    assert.strictEqual(await permissions().locator(".ad__primary").count(), 1);
    assert.match(
      (await permissions().locator('[data-permission-note="other-build"]').textContent()) ?? "",
      /remove it with −, and add it again with \+|odeberte ji tlačítkem − a přidejte znovu tlačítkem \+/u,
    );
    // The window sends only a kind; the main process refuses any other, and any other answer.
    const refused = await shell.evaluate(async () => {
      const results: Array<string> = [];
      for (const kind of ["camera", "x-apple.systempreferences:evil", ""]) {
        try {
          // @ts-expect-error -- A kind the bridge does not know, as a page that misbehaves sends it.
          await window.lazurio.device.openPermissionSettings(kind);
          results.push("opened");
        } catch {
          results.push("refused");
        }
      }
      try {
        // @ts-expect-error -- An answer the bridge does not know.
        await window.lazurio.device.answerPermissionGuide("finished");
        results.push("answered");
      } catch {
        results.push("refused");
      }
      return results;
    });
    assert.deepStrictEqual(refused, ["refused", "refused", "refused", "refused"]);
    // No restart before Screen Recording was asked for.
    const restartRefused = await shell.evaluate(() =>
      window.lazurio.device.restartApp().then(
        () => "restarted",
        () => "refused",
      ),
    );
    assert.strictEqual(restartRefused, "refused");
    assert.isFalse(output.join("").slice(from).includes("system-browser"));
    assert.isFalse(output.join("").slice(from).includes("lazurio-app-e2e restart"));

    // Accessibility: the button lists the app with no question and opens its pane.
    let opened = mark();
    await permissions().locator('[data-action="device-open-settings"]').click();
    await said(opened, `lazurio-app-e2e system-browser ${PANE}?Privacy_Accessibility`);
    assert.isTrue(output.join("").slice(opened).includes("lazurio-app-e2e enlist accessibility\n"));
    // Allowed in System Settings: the window reads it again by itself and goes on.
    await allow("accessibility");
    await shell.locator('[data-device-permissions="screen-ask"]').waitFor();
    // Screen Recording: Continue asks macOS, whose own question leads to the pane; the window opens
    // nothing itself.
    opened = mark();
    await permissions().locator('[data-action="device-ask-screen"]').click();
    await said(opened, "lazurio-app-e2e enlist screen");
    await shell.locator('[data-device-permissions="screen-asked"]').waitFor();
    assert.isFalse(output.join("").slice(opened).includes("system-browser"));
    assert.strictEqual(await permissions().locator(".ad__primary").count(), 0);
    // The fallbacks: the pane when macOS's question did not show, and the restart after Later.
    opened = mark();
    await permissions()
      .locator('[data-permission-fallback="no-question"] [data-action="device-open-settings"]')
      .click();
    await said(opened, `lazurio-app-e2e system-browser ${PANE}?Privacy_ScreenCapture`);
    const restarted = mark();
    await permissions().locator('[data-action="device-restart"]').click();
    await said(restarted, "lazurio-app-e2e restart");
    // Both allowed: the steps go, and the switch stays off until the person turns it on.
    await allow("screen");
    await permissions().waitFor({ state: "detached" });
    await inPhase("off", "off");
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("signing-in");
    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("off");
    await environmentRow().locator('[data-action="device-more"]').click();
    await environmentRow().locator('[data-action="device-remove"]').click();
    await shell.locator('[data-device-environments="none"]').waitFor();
  });

  // A first start on a Mac whose person sets the permissions up, with the restarts macOS asks for.
  it("guides a first start on a Mac through both permissions and goes on after each restart", async () => {
    await closeApp();
    NodeFS.rmSync(NodePath.join(userData, "permission-guide.json"), { force: true });
    await launch({ LAZURIO_APP_E2E_MAC_PERMISSIONS: "accessibility:denied,screen:denied" });
    await shell.locator('[data-device-permissions="offer"]').waitFor();
    // The offer asks macOS nothing.
    assert.isFalse(output.join("").includes("lazurio-app-e2e enlist"));
    assert.isFalse(output.join("").includes("system-browser"));
    await permissions().locator('[data-action="device-guide-start"]').click();
    await shell.locator('[data-device-permissions="accessibility"]').waitFor();
    await allow("accessibility");
    await shell.locator('[data-device-permissions="screen-ask"]').waitFor();
    const asked = mark();
    await permissions().locator('[data-action="device-ask-screen"]').click();
    await said(asked, "lazurio-app-e2e enlist screen");
    await shell.locator('[data-device-permissions="screen-asked"]').waitFor();

    // As after macOS's Quit & Reopen without the switch on: the guide goes on, and since macOS
    // asks only once, the window's own button to the pane leads now.
    await closeApp();
    await launch({ LAZURIO_APP_E2E_MAC_PERMISSIONS: "accessibility:granted,screen:denied" });
    await shell.locator('[data-device-permissions="screen-asked"]').waitFor();
    assert.match(
      await permissions().locator(".ad__primary").innerText(),
      /^(Open System Settings|Otevřít Nastavení systému)$/u,
    );

    // And with it on: the guide's own capture, which macOS may ask about, before done. One that did
    // not go through (Open System Settings, or the question closed) can be tried again.
    await closeApp();
    await launch({ LAZURIO_APP_E2E_MAC_PERMISSIONS: "accessibility:granted,screen:granted" });
    await shell.locator('[data-device-permissions="capture-check"]').waitFor();
    await app.evaluate(() => {
      Reflect.set(globalThis, "lazurioAppE2eCapture", false);
    });
    let tried = mark();
    await permissions().locator('[data-action="device-check-capture"]').click();
    await said(tried, "lazurio-app-e2e capture");
    await permissions().locator('[data-permission-capture="failed"]').waitFor();
    await app.evaluate(() => {
      Reflect.set(globalThis, "lazurioAppE2eCapture", true);
    });
    tried = mark();
    await permissions().locator('[data-action="device-check-capture"]').click();
    await said(tried, "lazurio-app-e2e capture");
    await shell.locator('[data-device-permissions="done"]').waitFor();
    await permissions().locator('[data-action="device-guide-done"]').click();
    await permissions().waitFor({ state: "detached" });
    await closeApp();
    await launch({ LAZURIO_APP_E2E_MAC_PERMISSIONS: "accessibility:denied,screen:denied" });
    await section().waitFor();
    assert.strictEqual(await permissions().count(), 0);
  });

  // Last: it restarts the app with a Device helper that never answers StopChannel.
  it("ends the Device helper when it does not confirm a switch's stop, and says Off only then", async () => {
    await closeApp();
    await launch({ LAZURIO_FAKE_DEVICE_STOP: "silent" });
    await shell.locator('[data-action="device-add"]').click();
    const from = mark();
    await environmentRow().locator('[data-action="device-switch"]').click();
    // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
    await fetch(await handedToBrowser(from));
    await inPhase("channel", "connected");
    const pid: unknown = await app.evaluate(() =>
      Reflect.get(Reflect.get(globalThis, "lazurioAppE2eHelperPids") ?? {}, "lazurio-device"),
    );
    if (typeof pid !== "number") return assert.fail("the app named no PID of its Device helper");

    await environmentRow().locator('[data-action="device-switch"]').click();
    await inPhase("stopping");
    // Until the helper's end is confirmed, the switch never says Off and takes no click.
    assert.isTrue(await environmentRow().locator('[data-action="device-switch"]').isDisabled());
    await environmentRow().locator("[data-switch-problem]").waitFor();
    await inPhase("off");
    assert.isFalse(isAlive(pid));
    const problem = await environmentRow().locator("[data-switch-problem]").innerText();
    assert.match(problem, /was ended|byl ukončen/u);
    // The helper cannot be reached any more; it confirmed that every agent's work ended.
    await shell
      .locator('[data-device-state="lost"] [data-device-problem="lost-confirmed"]')
      .waitFor();
    assert.strictEqual(await shell.locator('[data-action="device-stop"]').count(), 0);
    await screenshot("stop-not-confirmed.png");
  });

  // Last: it restarts the app, signed in from the test before, with a Device helper that does not
  // start. The section still shows the app's real account and signs it out.
  it("shows and signs out the app's account when the Device helper failed", async () => {
    await closeApp();
    await launch({
      LAZURIO_APP_E2E_DEVICE_HELPER: NodePath.resolve(import.meta.dirname, "no-such-helper.ts"),
    });
    const failed = shell.locator('section[data-device-state="failed"]');
    await failed.locator('[data-device-account="signed-in"]').waitFor();
    await failed.locator('[data-action="device-sign-out"]').click();
    await failed.locator('[data-device-account="signed-out"]').waitFor();
    await screenshot("failed-helper-signed-out.png");
  });
});

// Signal 0 checks that the process exists and ends nothing.
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
