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

import { NARROW_STATUS_WIDTH } from "../src/main/UnifiedLayout.ts";
import { selfSigned } from "./certificate.ts";
import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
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
let auth: FakeAuthHarness;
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
  auth = await startFakeAuth();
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
      LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_REMOTE_URL: OVERVIEW,
    },
  });
  await auth.signIn(app);
});

afterAll(async () => {
  await app?.close();
  await auth?.close();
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
    return window.contentView.children
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .filter(
        (view) =>
          view.webContents.session !== session.defaultSession &&
          !(view.webContents.session.getStoragePath() ?? "")
            .replaceAll("\\", "/")
            .includes("/lazurio-chat"),
      )
      .map((view) => view.webContents.getURL());
  });

const unifiedWaitingCount = async (
  target: ElectronApplication = app,
  record?: (sample: string) => void,
) => {
  const result = await target.evaluate(
    ({ BaseWindow, session }, narrowAt) => {
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .includes("view=unified-topbar"),
        ),
      );
      if (window === undefined) return { count: 0, sample: "no-window" };
      const views = window.contentView.children.filter(
        (child): child is Electron.WebContentsView => "webContents" in child,
      );
      const count = views.filter(
        (view) => view.getVisible() && view.webContents.getURL().includes("#waiting"),
      ).length;
      if (narrowAt === undefined || count === 1) return { count };

      // Only the first Environment wait needs to distinguish a hidden cover from a missing one.
      const live = views.filter((view) => !view.webContents.isDestroyed());
      const panels = live.filter(
        ({ webContents }) =>
          webContents.session !== session.defaultSession &&
          !/[/\\]lazurio-chat(?:-account-v1-[0-9a-f]{64})?[/\\]*$/u.test(
            webContents.session.getStoragePath() ?? "",
          ),
      );
      const loading = panels.some((view) => view.webContents.isLoadingMainFrame());
      const shown = panels.some((view) => view.getVisible());
      const hidden = live.filter(
        (view) => !view.getVisible() && view.webContents.getURL().includes("#waiting"),
      ).length;
      const narrow = window.getContentBounds().width < narrowAt;
      return {
        count,
        sample: `panels=${panels.length} loading=${loading} shown=${shown} hiddenCovers=${hidden} narrow=${narrow}`,
      };
    },
    record === undefined ? undefined : NARROW_STATUS_WIDTH,
  );
  if (result.sample !== undefined) record?.(result.sample);
  return result.count;
};

type PanelStep = "toggle" | "staged" | "back" | "first";

// Toggle creates the view asynchronously. Bind it at attachment, before loadRemote and even
// before the first poll. A blank popup is never attached and must not become the staged target.
const observePanel = (target: ElectronApplication) =>
  target.evaluateHandle(
    ({ BaseWindow, session }, { launchpad, staging, overview, broken }) => {
      const chatPartition = /[/\\]lazurio-chat(?:-account-v1-[0-9a-f]{64})?[/\\]*$/u;
      const viewsOf = (window: Electron.BaseWindow) =>
        window.contentView.children.filter(
          (child): child is Electron.WebContentsView =>
            "webContents" in child &&
            !(child as Electron.WebContentsView).webContents.isDestroyed(),
        );
      const isTopbar = (view: Electron.WebContentsView) =>
        view.webContents.session === session.defaultSession &&
        view.webContents.getURL().includes("view=unified-topbar");
      const host = BaseWindow.getAllWindows().find((window) => viewsOf(window).some(isTopbar));
      if (!host) throw new Error("No unified window before Toggle");
      const root = host.contentView;
      const isPanel = ({ webContents }: Electron.WebContentsView) =>
        webContents.session !== session.defaultSession &&
        !chatPartition.test(webContents.session.getStoragePath() ?? "");
      const classify = (url: string) => {
        if (url === launchpad) return "launchpad";
        if (url === staging) return "staging";
        if (url === broken) return "broken";
        if (url.startsWith(overview)) return "overview";
        return url === "" ? "empty" : "other";
      };
      // A new navigation start must not erase a main-frame failure in this step.
      const events = new Set<string>();
      let failure: "broken" | "unexpected" | undefined;
      const start = (event: Electron.WebContentsDidStartNavigationEventParams) => {
        if (!event.isMainFrame) return;
        events.add("start-" + classify(event.url));
      };
      const fail = (
        _event: unknown,
        _code: number,
        _message: string,
        url: string,
        main: boolean,
      ) => {
        if (!main) return;
        failure = url === broken && failure === undefined ? "broken" : "unexpected";
        events.add("fail-" + classify(url));
      };
      const commit = () => events.add("commit");
      const finish = () => events.add("finish");
      const stop = () => events.add("stop");
      let original: Electron.WebContentsView | undefined;
      let contents: Electron.WebContents | undefined;
      let partition: Electron.Session | undefined;
      // As in coverIs, intercept this instance only and restore the original method.
      const add = root.addChildView;
      const descriptor = Object.getOwnPropertyDescriptor(root, "addChildView");
      const restore = () => {
        if (descriptor) Object.defineProperty(root, "addChildView", descriptor);
        else Reflect.deleteProperty(root, "addChildView");
      };
      root.addChildView = (...args) => {
        add.apply(root, args);
        const panel = viewsOf(host).find((view) => view === args[0] && isPanel(view));
        if (!panel) return;
        restore();
        original = panel;
        contents = panel.webContents;
        partition = contents.session;
        contents.on("did-start-navigation", start);
        contents.on("did-navigate", commit);
        contents.on("did-finish-load", finish);
        contents.on("did-stop-loading", stop);
        contents.on("did-fail-load", fail);
      };

      const read = () => {
        const attached =
          BaseWindow.getAllWindows().includes(host) &&
          !host.isDestroyed() &&
          host.contentView === root
            ? viewsOf(host)
            : [];
        const views = attached.some(isTopbar) ? attached : undefined;
        const panels = views?.filter(isPanel);
        const panel = panels?.[0];
        return {
          events: [...events],
          failed: failure !== undefined,
          failure,
          attached: original !== undefined,
          destroyed: contents?.isDestroyed(),
          covers: views?.filter(
            (view) => view.getVisible() && view.webContents.getURL().includes("#waiting"),
          ).length,
          panels: panels?.length ?? "no-window",
          sameView: panel !== undefined && panel === original && panel.webContents === contents,
          sameSession: panel !== undefined && panel.webContents.session === partition,
          visible: panel?.getVisible(),
          loading: panel?.webContents.isLoadingMainFrame(),
          destination: classify(panel?.webContents.getURL() ?? ""),
        };
      };
      const reason = (state: ReturnType<typeof read>, step: PanelStep | "broken") => {
        if (state.panels !== 1) return "panel-count";
        if (!state.sameView) return "view-changed";
        if (!state.sameSession) return "session-changed";
        if (step === "broken") {
          // A failed navigation need not commit. Check the failed request, not getURL().
          if (state.failure !== "broken") return "unexpected-failure";
          if (state.covers !== 1) return "missing-cover";
          return state.visible ? "panel-not-hidden" : "settled";
        }
        if (state.failed) return "main-frame-failed";
        if (!state.visible) return "hidden";
        if (state.loading) return "loading";
        const expected = step === "staged" ? "staging" : "launchpad";
        return state.destination === expected ? "settled" : "wrong-target";
      };
      const inspect = (step: PanelStep | "broken") => {
        const state = read();
        return { ...state, transition: step, reason: reason(state, step) };
      };
      const current = (step: PanelStep | "broken") => {
        const state = inspect(step);
        if (!contents || state.reason !== "settled") throw new Error(JSON.stringify(state));
        if (step === "first" && state.covers !== 0)
          throw new Error(JSON.stringify({ ...state, reason: "still-covered" }));
        // First is audited on both sides of the asynchronous cookie read. Never reset it.
        if (step !== "first") {
          events.clear();
          failure = undefined;
        }
        return contents;
      };
      return {
        inspect,
        current,
        detach: () => {
          if (!original) restore();
          contents?.off("did-start-navigation", start);
          contents?.off("did-navigate", commit);
          contents?.off("did-finish-load", finish);
          contents?.off("did-stop-loading", stop);
          contents?.off("did-fail-load", fail);
        },
      };
    },
    { launchpad: ENV_LAUNCHPAD, staging: ENV_STAGING, overview: OVERVIEW, broken: BROKEN },
  );

const expectPanel = async (
  probe: Awaited<ReturnType<typeof observePanel>>,
  transition: PanelStep,
  before: number,
) => {
  // Toggle and the deferred popup can both commit before the main frame finishes loading.
  const options =
    transition === "toggle" || transition === "staged" ? { timeout: 10_000 } : undefined;
  await expect
    .poll(async () => {
      const sample = await probe.evaluate((observer, step) => observer.inspect(step), transition);
      if (sample.reason === "settled") return "settled";
      const hits = (url: string) => {
        const prefix = new URL(url).host + "/";
        return requests.slice(before).filter((entry) => entry.startsWith(prefix)).length;
      };
      return JSON.stringify({
        ...sample,
        launchpadHits: hits(ENV_LAUNCHPAD),
        stagingHits: hits(ENV_STAGING),
        overviewHits: hits(OVERVIEW),
      });
    }, options)
    .toBe("settled");
};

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
          LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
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
      let probe: Awaited<ReturnType<typeof observePanel>> | undefined;
      try {
        await auth.signIn(envApp);
        const bar = await localPage(envApp, "view=unified-topbar");
        await expect
          .poll(() => bar.locator(".unified-topbar").getAttribute("data-frame"))
          .toBe(expectedFrame);
        probe = await observePanel(envApp);
        const beforeToggle = requests.length;
        await bar.evaluate(() => window.lazurio.shell.command({ _tag: "PanelToggle" }));
        await expectPanel(probe, "toggle", beforeToggle);

        // Opening an Environment in the right panel must not overwrite the main addable state.
        assert.isNull((await bar.evaluate(() => window.lazurio.device.getState())).addable);
        const overviewHitsBefore = requests.filter((entry) =>
          entry.startsWith("overview.example.lazurio.io/"),
        ).length;

        // Async window.open("about:blank") + location.href stays inside the panel with its cookie.
        const beforeStaged = requests.length;
        const opened = await probe.evaluate(
          async (panel, target) =>
            (await panel
              .current("toggle")
              .executeJavaScript(`window.startThenOpen(${JSON.stringify(target)}, 50)`, true)) ===
            "opened",
          ENV_STAGING,
        );
        assert.isTrue(opened);
        await expectPanel(probe, "staged", beforeStaged);
        assert.isTrue(requests.includes(`notes.env-work-01.example.lazurio.io/ ${COOKIE}`));

        // Back navigation returns to the Environment's Launchpad.
        const beforeBack = requests.length;
        await probe.evaluate((panel) => panel.current("staged").navigationHistory.goBack());
        await expectPanel(probe, "back", beforeBack);

        const clickedBroken = await probe.evaluate(
          async (panel) =>
            (await panel
              .current("back")
              .executeJavaScript(
                `(() => { const link = document.getElementById("broken"); if (link === null) return "missing"; link.click(); return "clicked"; })()`,
                true,
              )) === "clicked",
        );
        assert.isTrue(clickedBroken);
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

        await probe.evaluate((panel) => {
          panel.current("broken");
        });
        const beforeFirst = requests.length;
        await firstButton.click();
        await expectPanel(probe, "first", beforeFirst);
        await expect.poll(() => unifiedWaitingCount(envApp)).toBe(0);
        assert.strictEqual(
          requests.filter((entry) => entry.startsWith("overview.example.lazurio.io/")).length,
          overviewHitsBefore,
        );
        // The Environment panel's session must never hold Overview cookies.
        const cookieAudit = await probe.evaluate(async (panel, cookieName) => {
          const panelCookies = await panel.current("first").session.cookies.get({});
          panel.current("first");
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
        try {
          await probe?.evaluate((panel) => panel.detach());
          await probe?.dispose();
        } finally {
          await envApp.close();
          removeUserData(envUserData);
        }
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
        LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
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
        const panel = window.contentView.children
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find(
            (view) =>
              view.webContents.session !== session.defaultSession &&
              !(view.webContents.session.getStoragePath() ?? "")
                .replaceAll("\\", "/")
                .includes("/lazurio-chat"),
          );
        return panel !== undefined && !panel.webContents.isLoadingMainFrame()
          ? panel.webContents.getURL()
          : "";
      });
    try {
      await auth.signIn(envApp);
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
      let last = "no-sample";
      const remember = (sample: string) => {
        last = sample;
      };
      try {
        await expect.poll(() => unifiedWaitingCount(envApp, remember), { timeout: 10_000 }).toBe(1);
      } catch (error) {
        if (error instanceof Error) error.message += ` (waiting: ${last})`;
        throw error;
      }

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
        const panel = window?.contentView.children
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find(
            (view) =>
              view.webContents.session !== session.defaultSession &&
              !(view.webContents.session.getStoragePath() ?? "")
                .replaceAll("\\", "/")
                .includes("/lazurio-chat"),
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
        .poll(async () => (await bar.evaluate(() => window.lazurio.status())).page.outcome, {
          timeout: 10_000,
        })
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
            (wc.session.getStoragePath() ?? "").replaceAll("\\", "/").includes("/lazurio-chat"),
          ),
      }));
      assert.deepStrictEqual(summary, { windows: 1, hasChat: false });
    } finally {
      await defaultApp.close();
      removeUserData(defaultUserData);
    }
  });
});
