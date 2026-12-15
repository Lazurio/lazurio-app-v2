// End-to-end (Round 7.2): the unified right panel stays closed when the catalog is empty (never
// loading Overview / RemoteUrl), routes async `window.open("about:blank")` in-panel, shows the
// `Waiting` cover with `WindowIpc` routing, and exposes `bubbleRoom` over `ShellBridge`.

// @effect-diagnostics-next-line nodeBuiltinImport:off - Switch file for fake tailnet helper.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - HTTP control server and request types.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Local HTTPS server playing Overview & apps.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the desktop app path on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const BROKEN = "https://broken.env.example.lazurio.io/";
const OVERVIEW = "https://overview.example.lazurio.io/";
const ENV_LAUNCHPAD = "https://launchpad.env-work-01.example.lazurio.io/";
const ENV_STAGING = "https://notes.env-work-01.example.lazurio.io/";
const HOSTS = [
  "overview.example.lazurio.io",
  "launchpad.env-work-01.example.lazurio.io",
  "notes.env-work-01.example.lazurio.io",
];
const COOKIE = "__Secure-lazurio-workspace=panel-e2e";
const OVERVIEW_COOKIE_NAME = "__Secure-lazurio-overview";

let server: NodeHttps.Server;
let serverPort = 0;
let flakyAllowed = true;
let rules: ReadonlyArray<string> = [];
let userData: string;
let app: ElectronApplication;
const requests: Array<string> = [];

const serve = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  request.resume();
  const host = request.headers.host ?? "";
  const path = new URL(request.url ?? "/", `https://${host}`).pathname;
  if (path === "/favicon.ico") {
    response.writeHead(404);
    response.end();
    return;
  }
  requests.push(`${host}${path} ${request.headers.cookie ?? "-"}`);
  if (path === "/flaky") {
    if (!flakyAllowed) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Flaky</title><p>recovered</p>`);
    return;
  }
  if (host.startsWith("launchpad.")) {
    const envDomain = host.replace(/^launchpad\./u, "");
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${COOKIE}; Domain=${envDomain}; Path=/; Secure; HttpOnly; SameSite=Lax`,
    });
    response.end(`<!doctype html><title>Launchpad</title>
<a id="broken" href="${BROKEN}">broken</a>
<a id="flaky" href="/flaky">flaky</a>
<script>
  window.startThenOpen = (address, delayMs = 50) => {
    const tab = window.open("about:blank", "_blank");
    if (tab === null) return "null";
    tab.opener = null;
    setTimeout(() => { tab.location.href = address; }, delayMs);
    return "opened";
  };
</script>`);
    return;
  }
  if (host.startsWith("overview.")) {
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${OVERVIEW_COOKIE_NAME}=overview-only; Path=/; Secure; HttpOnly; SameSite=Lax`,
    });
    response.end(`<!doctype html><title>${host}</title><p>${host}</p>`);
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>${host}</title><p>${host}</p>`);
};

beforeAll(async () => {
  const { cert, key } = selfSigned(HOSTS);
  server = NodeHttps.createServer({ cert, key }, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  serverPort = address.port;
  rules = [...HOSTS.map((host) => `MAP ${host} 127.0.0.1:${address.port}`), "MAP * ~NOTFOUND"];
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--show-native-chat",
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_REMOTE_URL: OVERVIEW,
    },
  });
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

const unifiedPanelViews = (target: ElectronApplication = app) =>
  target.evaluate(({ BaseWindow, session }) => {
    const window = BaseWindow.getAllWindows().find((each) =>
      each.contentView.children.some(
        (child) =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar"),
      ),
    );
    if (window === undefined) return [];
    const chat = session.fromPartition("persist:lazurio-chat");
    return window.contentView.children
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .filter(
        (view) =>
          view.webContents.session !== session.defaultSession && view.webContents.session !== chat,
      )
      .map((view) => view.webContents.getURL());
  });

const unifiedWaitingCount = (target: ElectronApplication = app) =>
  target.evaluate(({ BaseWindow }) => {
    const window = BaseWindow.getAllWindows().find((each) =>
      each.contentView.children.some(
        (child) =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar"),
      ),
    );
    if (window === undefined) return 0;
    return window.contentView.children
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .filter((view) => view.getVisible() && view.webContents.getURL().includes("#waiting")).length;
  });

// Keep the event history on the original view. A replacement can show the same address.
const observeReturn = (target: ElectronApplication) =>
  target.evaluateHandle(
    ({ BaseWindow, session }, { launchpad, overview }) => {
      // Inspect attached sessions only. Never open the retired shared Chat partition.
      const chatPartition = /[/\\]lazurio-chat(?:-account-v1-[0-9a-f]{64})?[/\\]*$/u;
      const locate = () => {
        const views = BaseWindow.getAllWindows()
          .map((window) =>
            window.contentView.children.filter(
              (child): child is Electron.WebContentsView =>
                "webContents" in child &&
                !(child as Electron.WebContentsView).webContents.isDestroyed(),
            ),
          )
          .find((children) =>
            children.some((view) => view.webContents.getURL().includes("view=unified-topbar")),
          );
        const panels = views?.filter(
          ({ webContents }) =>
            webContents.session !== session.defaultSession &&
            !chatPartition.test(webContents.session.getStoragePath() ?? ""),
        );
        const covers = views?.filter(
          (view) => view.getVisible() && view.webContents.getURL().includes("#waiting"),
        ).length;
        return { panels, covers };
      };
      const initial = locate().panels;
      const original = initial?.[0];
      if (original === undefined || initial?.length !== 1)
        throw new Error("Expected one Environment panel before First");
      const contents = original.webContents;
      const partition = contents.session;
      const events = new Set<string>();
      const start = ({ isMainFrame }: Electron.WebContentsDidStartNavigationEventParams) => {
        if (isMainFrame) events.add("start");
      };
      const fail = (
        _event: unknown,
        _code: number,
        _message: string,
        _url: string,
        main: boolean,
      ) => {
        if (main) events.add("fail");
      };
      const commit = () => events.add("commit");
      const finish = () => events.add("finish");
      const stop = () => events.add("stop");
      contents.on("did-start-navigation", start);
      contents.on("did-navigate", commit);
      contents.on("did-finish-load", finish);
      contents.on("did-stop-loading", stop);
      contents.on("did-fail-load", fail);
      return {
        read: () => {
          const { panels, covers } = locate();
          const panel = panels?.[0];
          const address = panel?.webContents.getURL() ?? "";
          const destination =
            address === launchpad
              ? "launchpad"
              : address.startsWith(overview)
                ? "overview"
                : address === ""
                  ? "empty"
                  : "other";
          return {
            events: [...events],
            destroyed: contents.isDestroyed(),
            covers,
            panels: panels?.length ?? "no-window",
            sameView: panel === original && panel.webContents === contents,
            sameSession: panel?.webContents.session === partition,
            visible: panel?.getVisible(),
            loading: panel?.webContents.isLoadingMainFrame(),
            destination,
          };
        },
        detach: () => {
          contents.off("did-start-navigation", start);
          contents.off("did-navigate", commit);
          contents.off("did-finish-load", finish);
          contents.off("did-stop-loading", stop);
          contents.off("did-fail-load", fail);
        },
      };
    },
    { launchpad: ENV_LAUNCHPAD, overview: OVERVIEW },
  );

describe("unified right panel host (Round 7.2)", () => {
  it("keeps the right panel closed and never loads Overview when the catalog is empty", async () => {
    const bar = await localPage(app, "view=unified-topbar");

    // 1. ShellBridge serves bubbleRoom directly (no TABS_* dependency).
    const initialShell = await bar.evaluate(() => window.lazurio.shell.getState());
    assert.strictEqual(initialShell.panel.open, false);
    assert.isAbove(initialShell.bubbleRoom ?? 0, 0);

    const requestsBefore = requests.length;
    const overviewHitsBefore = requests.filter((entry) =>
      entry.startsWith("overview.example.lazurio.io/"),
    ).length;

    // 2. With an empty catalog, PanelToggle leaves the panel closed and never loads Overview.
    await bar.evaluate(() => window.lazurio.shell.command({ _tag: "PanelToggle" }));
    // Drain main-process Effect/microtask settlement via IPC round-trips before asserting.
    await bar.evaluate(() => window.lazurio.shell.command({ _tag: "SwitcherClose" }));
    const afterToggle = await bar.evaluate(() => window.lazurio.shell.getState());
    assert.strictEqual(afterToggle.panel.open, false);
    assert.deepStrictEqual(await unifiedPanelViews(app), []);
    assert.strictEqual(await unifiedWaitingCount(app), 0);
    assert.strictEqual(
      requests.filter((entry) => entry.startsWith("overview.example.lazurio.io/")).length,
      overviewHitsBefore,
    );
    assert.strictEqual(requests.length, requestsBefore);
  });

  it.each([
    { label: "own", catalogAccess: "assignee", expectedFrame: "none" },
    { label: "service", catalogAccess: "service", expectedFrame: "red" },
  ] as const)(
    "keeps a catalog $label Environment panel on its own Launchpad on First page, never Overview",
    async ({ catalogAccess, expectedFrame }) => {
      const envUserData = temporaryUserData();
      const env = { ...process.env };
      delete env["ELECTRON_RUN_AS_NODE"];
      const envApp = await _electron.launch({
        args: [
          NodePath.resolve(import.meta.dirname, ".."),
          "--show-native-chat",
          `--host-resolver-rules=${rules.join(", ")}`,
          "--ignore-certificate-errors",
        ],
        chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
        env: {
          ...env,
          LAZURIO_APP_E2E: "true",
          LAZURIO_APP_E2E_USER_DATA: envUserData,
          LAZURIO_APP_NATIVE_CHAT: "true",
          LAZURIO_APP_E2E_REMOTE_URL: OVERVIEW,
          LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
            {
              id: "00000000-0000-4000-8000-0000000e0002",
              kind: "work",
              access: catalogAccess,
              baseHost: "env-work-01.example.lazurio.io",
              apps: ["launchpad", "t3code"],
              state: "active",
            },
          ]),
        },
      });
      const panelUrl = () =>
        envApp.evaluate(({ BaseWindow, session }) => {
          const window = BaseWindow.getAllWindows().find((each) =>
            each.contentView.children.some(
              (child) =>
                "webContents" in child &&
                (child as Electron.WebContentsView).webContents
                  .getURL()
                  .includes("view=unified-topbar"),
            ),
          );
          if (window === undefined) return "";
          const chat = session.fromPartition("persist:lazurio-chat");
          const panel = window.contentView.children
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .find(
              (view) =>
                view.webContents.session !== session.defaultSession &&
                view.webContents.session !== chat,
            );
          return panel !== undefined && !panel.webContents.isLoadingMainFrame()
            ? panel.webContents.getURL()
            : "";
        });
      try {
        const bar = await localPage(envApp, "view=unified-topbar");
        await expect
          .poll(() => bar.locator(".unified-topbar").getAttribute("data-frame"))
          .toBe(expectedFrame);
        await bar.evaluate(() => window.lazurio.shell.command({ _tag: "PanelToggle" }));
        await expect.poll(panelUrl).toBe(ENV_LAUNCHPAD);

        // Opening an Environment in the right panel must not overwrite the main addable state.
        assert.isNull((await bar.evaluate(() => window.lazurio.device.getState())).addable);
        const overviewHitsBefore = requests.filter((entry) =>
          entry.startsWith("overview.example.lazurio.io/"),
        ).length;

        // Async window.open("about:blank") + location.href stays inside the panel with its cookie.
        const opened = await envApp.evaluate(async ({ BaseWindow, session }, target) => {
          const window = BaseWindow.getAllWindows().find((each) =>
            each.contentView.children.some(
              (child) =>
                "webContents" in child &&
                (child as Electron.WebContentsView).webContents
                  .getURL()
                  .includes("view=unified-topbar"),
            ),
          );
          const chat = session.fromPartition("persist:lazurio-chat");
          const panel = window?.contentView.children
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .find(
              (view) =>
                view.webContents.session !== session.defaultSession &&
                view.webContents.session !== chat,
            );
          return (await panel?.webContents.executeJavaScript(
            `window.startThenOpen(${JSON.stringify(target)}, 50)`,
            true,
          )) as string;
        }, ENV_STAGING);
        assert.strictEqual(opened, "opened");
        await expect.poll(panelUrl).toBe(ENV_STAGING);
        assert.include(requests, `notes.env-work-01.example.lazurio.io/ ${COOKIE}`);

        // Back navigation returns to the Environment's Launchpad.
        await envApp.evaluate(({ BaseWindow, session }) => {
          const window = BaseWindow.getAllWindows().find((each) =>
            each.contentView.children.some(
              (child) =>
                "webContents" in child &&
                (child as Electron.WebContentsView).webContents
                  .getURL()
                  .includes("view=unified-topbar"),
            ),
          );
          const chat = session.fromPartition("persist:lazurio-chat");
          const panel = window?.contentView.children
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .find(
              (view) =>
                view.webContents.session !== session.defaultSession &&
                view.webContents.session !== chat,
            );
          panel?.webContents.navigationHistory.goBack();
        });
        await expect.poll(panelUrl).toBe(ENV_LAUNCHPAD);

        const clickedBroken = await envApp.evaluate(async ({ BaseWindow, session }) => {
          const window = BaseWindow.getAllWindows().find((each) =>
            each.contentView.children.some(
              (child) =>
                "webContents" in child &&
                (child as Electron.WebContentsView).webContents
                  .getURL()
                  .includes("view=unified-topbar"),
            ),
          );
          const chat = session.fromPartition("persist:lazurio-chat");
          const panel = window?.contentView.children
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .find(
              (view) =>
                view.webContents.session !== session.defaultSession &&
                view.webContents.session !== chat,
            );
          return (await panel?.webContents.executeJavaScript(
            `(() => { const link = document.getElementById("broken"); if (link === null) return "missing"; link.click(); return "clicked"; })()`,
            true,
          )) as string;
        });
        assert.strictEqual(clickedBroken, "clicked");
        await expect.poll(() => unifiedWaitingCount(envApp), { timeout: 10_000 }).toBe(1);

        const cover = await localPage(envApp, "problem=failed");
        const retryButton = cover.locator('[data-action="page-retry"]');
        const firstButton = cover.locator('[data-action="page-first"]');
        await retryButton.waitFor({ state: "visible" });
        await firstButton.waitFor({ state: "visible" });
        assert.match(await retryButton.innerText(), /Try again|Zkusit znovu/u);
        // Cover in an Environment panel must never promise Overview; it returns to the Environment.
        assert.match(await firstButton.innerText(), /Back to the Environment|Zpět na Prostředí/u);
        assert.strictEqual(
          (await cover.evaluate(() => window.lazurio.status())).page.outcome,
          "failed",
        );

        const probe = await observeReturn(envApp);
        try {
          const before = requests.length;
          await firstButton.click();
          await expect
            .poll(async () => {
              const sample = await probe.evaluate((observer) => observer.read());
              if (
                sample.panels === 1 &&
                sample.sameView &&
                sample.sameSession &&
                sample.visible &&
                !sample.loading &&
                sample.destination === "launchpad"
              )
                return "returned";
              const hits = (url: string) => {
                const prefix = new URL(url).host + "/";
                return requests.slice(before).filter((entry) => entry.startsWith(prefix)).length;
              };
              return JSON.stringify({
                ...sample,
                launchpadHits: hits(ENV_LAUNCHPAD),
                overviewHits: hits(OVERVIEW),
              });
            })
            .toBe("returned");
        } finally {
          await probe.evaluate((observer) => observer.detach());
          await probe.dispose();
        }
        await expect.poll(() => unifiedWaitingCount(envApp)).toBe(0);
        assert.strictEqual(
          requests.filter((entry) => entry.startsWith("overview.example.lazurio.io/")).length,
          overviewHitsBefore,
        );
        // The Environment panel's session must never hold Overview cookies.
        const cookieAudit = await envApp.evaluate(async ({ BaseWindow, session }, cookieName) => {
          const window = BaseWindow.getAllWindows().find((each) =>
            each.contentView.children.some(
              (child) =>
                "webContents" in child &&
                (child as Electron.WebContentsView).webContents
                  .getURL()
                  .includes("view=unified-topbar"),
            ),
          );
          const chat = session.fromPartition("persist:lazurio-chat");
          const panel = window?.contentView.children
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .find(
              (view) =>
                view.webContents.session !== session.defaultSession &&
                view.webContents.session !== chat,
            );
          const panelCookies =
            panel === undefined ? [] : await panel.webContents.session.cookies.get({});
          return {
            panelHasOverviewCookie: panelCookies.some(
              (cookie) =>
                cookie.name === cookieName ||
                (cookie.domain ?? "").includes("overview.example.lazurio.io"),
            ),
          };
        }, OVERVIEW_COOKIE_NAME);
        assert.isFalse(cookieAudit.panelHasOverviewCookie);
      } finally {
        await envApp.close();
        removeUserData(envUserData);
      }
    },
  );

  it("shows Try again on an Environment panel waiting for its tailnet and reloads on F5 from the Waiting cover", async () => {
    const control = NodeHttp.createServer((_request, response) => response.end());
    await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
    const controlAddress = control.address();
    if (controlAddress === null || typeof controlAddress === "string") {
      throw new Error("no control address");
    }
    const envUserData = temporaryUserData();
    const refuse = NodePath.join(envUserData, "refuse-tunnels");
    NodeFS.writeFileSync(refuse, "");
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    const envApp = await _electron.launch({
      args: [
        NodePath.resolve(import.meta.dirname, ".."),
        "--show-native-chat",
        `--host-resolver-rules=MAP overview.example.lazurio.io 127.0.0.1:${serverPort}`,
        "--ignore-certificate-errors",
      ],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: envUserData,
        LAZURIO_APP_NATIVE_CHAT: "true",
        LAZURIO_APP_E2E_REMOTE_URL: OVERVIEW,
        LAZURIO_APP_E2E_NODE: process.execPath,
        LAZURIO_APP_E2E_TAILNET_HELPER: NodePath.resolve(
          import.meta.dirname,
          "fake-tailnet-helper.ts",
        ),
        LAZURIO_FAKE_RUNNING_URL: `http://127.0.0.1:${controlAddress.port}/running`,
        LAZURIO_FAKE_UPSTREAM: `127.0.0.1:${serverPort}`,
        LAZURIO_FAKE_REFUSE_WHILE: refuse,
        LAZURIO_APP_DEV_TAILNETS: JSON.stringify([
          {
            tailnet: "e2e",
            controlUrl: "https://headscale.e2e.lazurio.invalid",
            hostname: "e2e-app",
            domains: ["env-work-01.example.lazurio.io"],
          },
        ]),
        LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
          {
            id: "00000000-0000-4000-8000-0000000e0002",
            kind: "work",
            access: "assignee",
            baseHost: "env-work-01.example.lazurio.io",
            apps: ["launchpad", "t3code"],
            state: "active",
          },
        ]),
      },
    });
    const panelUrl = () =>
      envApp.evaluate(({ BaseWindow, session }) => {
        const window = BaseWindow.getAllWindows().find((each) =>
          each.contentView.children.some(
            (child) =>
              "webContents" in child &&
              (child as Electron.WebContentsView).webContents
                .getURL()
                .includes("view=unified-topbar"),
          ),
        );
        if (window === undefined) return "";
        const chat = session.fromPartition("persist:lazurio-chat");
        const panel = window.contentView.children
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find(
            (view) =>
              view.webContents.session !== session.defaultSession &&
              view.webContents.session !== chat,
          );
        return panel !== undefined && !panel.webContents.isLoadingMainFrame()
          ? panel.webContents.getURL()
          : "";
      });
    try {
      const bar = await localPage(envApp, "view=unified-topbar");
      await expect
        .poll(
          async () =>
            (await bar.evaluate(() => window.lazurio.status())).tailnets.find(
              (each) => each.tailnet === "e2e",
            )?.state,
          { timeout: 10_000 },
        )
        .toBe("running");

      await bar.evaluate(() => window.lazurio.shell.command({ _tag: "PanelToggle" }));
      await expect.poll(() => unifiedWaitingCount(envApp), { timeout: 10_000 }).toBe(1);

      // Waiting cover on an Environment panel must show Retry ("Try again"), never Overview.
      const waitingCover = await localPage(envApp, "problem=waiting");
      await waitingCover.locator('main[data-waiting-step="unreachable"]').waitFor();
      assert.strictEqual(await waitingCover.locator('[data-action="page-first"]').count(), 0);
      const retryButton = waitingCover.locator('[data-action="page-retry"]');
      await retryButton.waitFor({ state: "visible" });
      assert.match(await retryButton.innerText(), /Try again|Zkusit znovu/u);

      // Unblocking the tunnel and clicking Try again loads the Environment's Launchpad.
      NodeFS.unlinkSync(refuse);
      await retryButton.click();
      await expect.poll(panelUrl, { timeout: 10_000 }).toBe(ENV_LAUNCHPAD);
      await expect.poll(() => unifiedWaitingCount(envApp), { timeout: 10_000 }).toBe(0);

      // A failed subpage shows the failed cover (no auto-retry); F5 on the cover reloads it.
      flakyAllowed = false;
      const clickedFlaky = await envApp.evaluate(async ({ BaseWindow, session }) => {
        const window = BaseWindow.getAllWindows().find((each) =>
          each.contentView.children.some(
            (child) =>
              "webContents" in child &&
              (child as Electron.WebContentsView).webContents
                .getURL()
                .includes("view=unified-topbar"),
          ),
        );
        const chat = session.fromPartition("persist:lazurio-chat");
        const panel = window?.contentView.children
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find(
            (view) =>
              view.webContents.session !== session.defaultSession &&
              view.webContents.session !== chat,
          );
        return (await panel?.webContents.executeJavaScript(
          `(() => { const link = document.getElementById("flaky"); if (link === null) return "missing"; link.click(); return "clicked"; })()`,
          true,
        )) as string;
      });
      assert.strictEqual(clickedFlaky, "clicked");
      await expect.poll(() => unifiedWaitingCount(envApp), { timeout: 10_000 }).toBe(1);

      const failedCover = await localPage(envApp, "problem=failed");
      await failedCover.locator('[data-action="page-retry"]').waitFor({ state: "visible" });
      flakyAllowed = true;
      // Send F5 as a real Electron input event (like view-navigation.e2e.test.ts) so
      // `before-input-event` fires on the Waiting cover's webContents.
      await envApp.evaluate(({ BaseWindow }) => {
        const window = BaseWindow.getAllWindows().find((each) =>
          each.contentView.children.some(
            (child) =>
              "webContents" in child &&
              (child as Electron.WebContentsView).webContents
                .getURL()
                .includes("view=unified-topbar"),
          ),
        );
        const waiting = window?.contentView.children
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find((view) => view.getVisible() && view.webContents.getURL().includes("#waiting"));
        if (waiting === undefined) throw new Error("no visible Waiting cover in unified window");
        waiting.webContents.sendInputEvent({ type: "keyDown", keyCode: "F5" });
      });

      await expect.poll(panelUrl, { timeout: 10_000 }).toBe(`${ENV_LAUNCHPAD}flaky`);
      await expect.poll(() => unifiedWaitingCount(envApp), { timeout: 10_000 }).toBe(0);
    } finally {
      flakyAllowed = true;
      await envApp.close();
      removeUserData(envUserData);
      control.closeAllConnections();
      await new Promise<void>((resolve) => control.close(() => resolve()));
    }
  });

  it("starts directly on Overview in the single unified window when LAZURIO_APP_NATIVE_CHAT is off", async () => {
    const defaultUserData = temporaryUserData();
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    delete env["LAZURIO_APP_NATIVE_CHAT"];
    const defaultApp = await _electron.launch({
      args: [
        NodePath.resolve(import.meta.dirname, ".."),
        `--host-resolver-rules=${rules.join(", ")}`,
        "--ignore-certificate-errors",
      ],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: defaultUserData,
        LAZURIO_APP_E2E_REMOTE_URL: OVERVIEW,
      },
    });
    try {
      const bar = await localPage(defaultApp, "view=unified-topbar");
      await expect
        .poll(async () => (await bar.evaluate(() => window.lazurio.status())).page.outcome)
        .toBe("shown");
      const shellState = await bar.evaluate(() => window.lazurio.shell.getState());
      assert.strictEqual(shellState.panel.open, true);
      assert.isNull(shellState.frame);
      // Without Native Chat the bar gets neither a switcher nor the panel's toggle to draw.
      assert.isUndefined(shellState.switcher);
      assert.isUndefined(shellState.panel.toggles);
      const summary = await defaultApp.evaluate(({ BaseWindow, webContents }) => ({
        windows: BaseWindow.getAllWindows().length,
        hasChat: webContents
          .getAllWebContents()
          .some((wc) =>
            (wc.session.getStoragePath() ?? "").replaceAll("\\", "/").endsWith("/lazurio-chat"),
          ),
      }));
      assert.deepStrictEqual(summary, { windows: 1, hasChat: false });
    } finally {
      await defaultApp.close();
      removeUserData(defaultUserData);
    }
  });
});
