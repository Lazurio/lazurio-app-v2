// End-to-end: the main window's single remote view (no multi-tab strip). A Lazurio page that
// opens a module's app (`target="_blank"`) navigates inside the same remote view with the existing
// session and Back/Forward history preserved; foreign links open in the system browser; clipboard
// permissions, right-click Copy, and download notifications stay intact.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads files downloaded by the app.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - HTTP request/response types for test server.
import type * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Local HTTPS server playing Lazurio sites.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the desktop app path on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const LAUNCHPAD = "https://launchpad.env.example.lazurio.io/";
const STAGING = "https://notes.env.example.lazurio.io/";
const PROD = "https://notes.example.lazurio.app/";
const HOSTS = [
  "launchpad.env.example.lazurio.io",
  "notes.env.example.lazurio.io",
  "notes.example.lazurio.app",
];
const COOKIE = "__Secure-lazurio-workspace=e2e";
const LONG = `${"quarterly-report-of-the-environment-".repeat(3)}final.md`;

let server: NodeHttps.Server;
let userData: string;
let downloads: string;
let app: ElectronApplication;
const output: Array<string> = [];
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
  if (host.startsWith("launchpad.") && path.startsWith("/files/")) {
    const name = path.slice("/files/".length);
    response.writeHead(200, {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
    });
    response.end(`# ${name}\n`);
    return;
  }
  if (host.startsWith("launchpad.")) {
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${COOKIE}; Domain=env.example.lazurio.io; Path=/; Secure; HttpOnly; SameSite=Lax`,
    });
    response.end(`<!doctype html><title>Launchpad</title>
<a id="prod" target="_blank" rel="noopener noreferrer" href="${PROD}">PROD</a>
<a id="staging" target="_blank" rel="noopener noreferrer" href="${STAGING}">STAGING</a>
<a id="foreign" target="_blank" rel="noopener noreferrer" href="https://example.com/">foreign</a>
<a id="same" href="${LAUNCHPAD}files/same.md">same.md</a>
<a id="long" target="_blank" rel="noopener noreferrer" href="${LAUNCHPAD}files/${LONG}">long</a>
<script>
  // Launchpad's app start flow: opens about:blank on click, then navigates it asynchronously.
  window.startThenOpen = (address, delayMs = 0) => {
    const tab = window.open("about:blank", "_blank");
    if (tab === null) return "null";
    tab.opener = null;
    if (delayMs > 0) {
      setTimeout(() => {
        tab.location.href = address;
      }, delayMs);
    } else {
      tab.location.href = address;
    }
    return "opened";
  };
  window.openBlankAndClose = () => {
    const tab = window.open("about:blank", "_blank");
    if (tab === null) return "null";
    tab.close();
    return "closed";
  };
</script>`);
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
  const rules = [
    ...HOSTS.map((host) => `MAP ${host} 127.0.0.1:${address.port}`),
    "MAP * ~NOTFOUND",
  ];
  userData = temporaryUserData();
  downloads = NodePath.join(userData, "downloads");
  NodeFS.mkdirSync(downloads, { recursive: true });
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: LAUNCHPAD,
      LAZURIO_APP_E2E_DOWNLOADS: downloads,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await app.firstWindow();
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

const singleVisiblePage = { count: 1, visible: 1, empty: 0, atTarget: 1 };

const remoteState = (target: string, initial = false) =>
  app.evaluate(
    async ({ BaseWindow }, expected) => {
      const pages = () =>
        (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .filter((view) => !view.webContents.getURL().startsWith("lazurio-app:"));

      // The topbar loads before the first remote navigation even starts. Observe the attached
      // view in one main-process turn so a load cannot finish between the check and subscription.
      if (expected.initial) {
        const views = pages();
        const contents = views.length === 1 ? views[0]?.webContents : undefined;
        if (contents && (contents.getURL() === "" || contents.isLoading())) {
          await new Promise<void>((resolve) => {
            const done = () => {
              contents.off("destroyed", done);
              contents.off("did-stop-loading", done);
              resolve();
            };
            contents.once("destroyed", done);
            contents.once("did-stop-loading", done);
          });
          if (contents.isDestroyed()) throw new Error("initial remote view destroyed");
        }
      }

      // Read the attached views again after navigation. Keep URLs out of assertion diffs.
      const views = pages();
      return {
        count: views.length,
        visible: views.filter((view) => view.getVisible()).length,
        empty: views.filter((view) => view.webContents.getURL() === "").length,
        atTarget: views.filter((view) => view.webContents.getURL() === expected.target).length,
      };
    },
    { target, initial },
  );

const blankWebContentsCount = () =>
  app.evaluate(
    ({ webContents }) =>
      webContents.getAllWebContents().filter((wc) => {
        const url = wc.getURL();
        return url === "" || url === "about:blank";
      }).length,
  );

const waitForUrl = async (target: string) => {
  await expect.poll(() => remoteState(target)).toEqual(singleVisiblePage);
};

const downloadFrom = async (linkId: string): Promise<string> => {
  const before = output.join("").length;
  await app.evaluate(async ({ BaseWindow }, id) => {
    const view = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((candidate) => !candidate.webContents.getURL().startsWith("lazurio-app:"));
    await view?.webContents.executeJavaScript(
      `document.getElementById(${JSON.stringify(id)}).click()`,
      true,
    );
  }, linkId);
  await expect.poll(() => output.join("").slice(before).includes("download ended")).toBe(true);
  const tail = output.join("").slice(before);
  return /outcome[:=]\s*['"]?completed['"]?/u.test(tail) ? "completed" : "not completed";
};

describe("Lazurio App single-page remote view", () => {
  it("opens module apps from target=_blank in the same view with session and Back/Forward history", async () => {
    const strip = await localPage(app, "view=unified-topbar");
    assert.deepStrictEqual(await remoteState(LAUNCHPAD, true), singleVisiblePage);
    assert.strictEqual(await strip.locator("[data-tab]").count(), 0);
    assert.strictEqual(await strip.locator('[data-action="tab-new"]').count(), 0);

    // Click PROD target=_blank -> navigates the single remote view, no second view spawned.
    await app.evaluate(async ({ BaseWindow }) => {
      const view = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((candidate) => !candidate.webContents.getURL().startsWith("lazurio-app:"));
      await view?.webContents.executeJavaScript(`document.getElementById("prod").click()`, true);
    });
    await waitForUrl(PROD);

    // Verify isolation: single persist:lazurio-remote session, zero preload/Node/Electron power.
    const facts = await app.evaluate(async ({ BaseWindow, session }) => {
      const views = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .filter((view) => !view.webContents.getURL().startsWith("lazurio-app:"));
      const remote = session.fromPartition("persist:lazurio-remote");
      return Promise.all(
        views.map(async (view) => ({
          session: view.webContents.session === remote,
          page: (await view.webContents.executeJavaScript(
            `({ bridge: typeof window.lazurio, process: typeof process, require: typeof require })`,
          )) as unknown,
        })),
      );
    });
    assert.deepStrictEqual(facts, [
      { session: true, page: { bridge: "undefined", process: "undefined", require: "undefined" } },
    ]);

    // Back returns to Launchpad, then STAGING target=_blank carries the Environment session cookie.
    await strip.locator('[data-action="tab-back"]').click();
    await waitForUrl(LAUNCHPAD);
    await strip.locator('[data-action="tab-forward"]').click();
    await waitForUrl(PROD);
    await strip.locator('[data-action="tab-back"]').click();
    await waitForUrl(LAUNCHPAD);

    await app.evaluate(async ({ BaseWindow }) => {
      const view = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((candidate) => !candidate.webContents.getURL().startsWith("lazurio-app:"));
      await view?.webContents.executeJavaScript(`document.getElementById("staging").click()`, true);
    });
    await waitForUrl(STAGING);
    assert.isTrue(
      requests.includes(`notes.env.example.lazurio.io/ ${COOKIE}`),
      "missing session cookie",
    );

    await strip.locator('[data-action="tab-back"]').click();
    await waitForUrl(LAUNCHPAD);
  });

  it("sends a foreign target=_blank link to the system browser and keeps the single view", async () => {
    await waitForUrl(LAUNCHPAD);
    const before = output.join("").length;
    await app.evaluate(async ({ BaseWindow }) => {
      const view = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((candidate) => !candidate.webContents.getURL().startsWith("lazurio-app:"));
      await view?.webContents.executeJavaScript(`document.getElementById("foreign").click()`, true);
    });
    await expect
      .poll(() => output.join("").slice(before).includes("system-browser https://example.com/"))
      .toBe(true);
    assert.deepStrictEqual(await remoteState(LAUNCHPAD), singleVisiblePage);
  });

  it("handles Launchpad's window.open(about:blank) + location.href for Lazurio, foreign URLs, and closed blanks", async () => {
    await waitForUrl(LAUNCHPAD);
    const strip = await localPage(app, "view=unified-topbar");
    const runOnLaunchpad = (code: string) =>
      app.evaluate(async ({ BaseWindow }, expr) => {
        const view = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find((candidate) => !candidate.webContents.getURL().startsWith("lazurio-app:"));
        return (await view?.webContents.executeJavaScript(expr, true)) as string;
      }, code);

    // 1. Lazurio target via about:blank (async, matching Launchpad's start-then-open flow) ->
    //    navigates the single remote view with session cookie, preserves Back history, and
    //    disposes the temporary blank WebContents.
    const openedStaging = await runOnLaunchpad(
      `window.startThenOpen(${JSON.stringify(STAGING)}, 50)`,
    );
    assert.strictEqual(openedStaging, "opened");
    await waitForUrl(STAGING);
    assert.isTrue(
      requests.includes(`notes.env.example.lazurio.io/ ${COOKIE}`),
      "missing session cookie",
    );
    await expect.poll(blankWebContentsCount).toBe(0);
    await strip.locator('[data-action="tab-back"]').click();
    await waitForUrl(LAUNCHPAD);

    // 2. Foreign target via about:blank (async) -> opens in system browser once, keeps Launchpad
    //    in the single remote view, and disposes the temporary blank WebContents.
    const beforeForeign = output.join("").length;
    const openedForeign = await runOnLaunchpad(
      `window.startThenOpen(${JSON.stringify("https://example.com/from-blank")}, 50)`,
    );
    assert.strictEqual(openedForeign, "opened");
    await expect
      .poll(() =>
        output
          .join("")
          .slice(beforeForeign)
          .includes("system-browser https://example.com/from-blank"),
      )
      .toBe(true);
    await expect.poll(blankWebContentsCount).toBe(0);
    assert.deepStrictEqual(await remoteState(LAUNCHPAD), singleVisiblePage);
    const browserMentions =
      output
        .join("")
        .slice(beforeForeign)
        .match(/system-browser https:\/\/example\.com\/from-blank/gu)?.length ?? 0;
    assert.strictEqual(browserMentions, 1);

    // 3. Unnavigated about:blank closed by the page leaves Launchpad intact and zero blank views.
    const closedBlank = await runOnLaunchpad("window.openBlankAndClose()");
    assert.strictEqual(closedBlank, "closed");
    await expect.poll(blankWebContentsCount).toBe(0);
    assert.deepStrictEqual(await remoteState(LAUNCHPAD), singleVisiblePage);
  });

  it("lets a page of Lazurio write to the clipboard only after a click in it, never read it", async () => {
    await waitForUrl(LAUNCHPAD);
    const outcome = await app.evaluate(async ({ BaseWindow, clipboard }) => {
      const page = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().startsWith("https://launchpad."));
      if (page === undefined) throw new Error("no Launchpad");
      const contents = page.webContents;
      const write = (gesture: boolean) =>
        contents.executeJavaScript(
          `navigator.clipboard.writeText("gh auth login --hostname github.com").then(
            () => "written", (error) => "refused " + error.name)`,
          gesture,
        ) as Promise<string>;
      await clipboard.writeText("before");
      await new Promise<void>((resolve) => {
        contents.once("did-stop-loading", () => resolve());
        contents.reload();
      });
      contents.focus();
      const withoutClick = await write(true);
      const [x, y] = (await contents.executeJavaScript(
        `(() => {
          const button = document.createElement("button");
          button.textContent = "Copy";
          button.style.cssText = "position:fixed;right:20px;bottom:20px;width:120px;height:40px";
          button.addEventListener("click", () => {
            window.copied = navigator.clipboard
              .writeText("gh auth login --hostname github.com")
              .then(
              () => "written", (error) => "refused " + error.name);
          });
          document.body.append(button);
          const box = button.getBoundingClientRect();
          return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
        })()`,
      )) as [number, number];
      contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      const afterClick = (await contents.executeJavaScript(
        `new Promise((resolve) => {
          const wait = () =>
            window.copied === undefined
              ? requestAnimationFrame(wait)
              : window.copied.then(resolve);
          wait();
        })`,
      )) as string;
      const read = (await contents.executeJavaScript(
        `navigator.clipboard.readText().then(() => "read", (error) => "refused " + error.name)`,
        true,
      )) as string;
      return { withoutClick, afterClick, read, clipboard: await clipboard.readText() };
    });
    assert.deepStrictEqual(outcome, {
      withoutClick: "refused NotAllowedError",
      afterClick: "written",
      read: "refused NotAllowedError",
      clipboard: "gh auth login --hostname github.com",
    });
  });

  it("opens a browser menu on right-click into a field, whose Copy copies from the page", async () => {
    await waitForUrl(LAUNCHPAD);
    const outcome = await app.evaluate(async ({ BaseWindow, Menu }) => {
      const page = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().startsWith("https://launchpad."));
      if (page === undefined) throw new Error("no Launchpad");
      const contents = page.webContents;
      const shown = new Promise<Electron.Menu>((resolve) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function (this: Electron.Menu) {
          Menu.prototype.popup = popup;
          resolve(this);
        };
      });
      contents.focus();
      const [x, y] = (await contents.executeJavaScript(
        `(() => {
          const field = document.createElement("input");
          field.value = "gh auth login";
          document.body.append(field);
          field.focus();
          field.select();
          const box = field.getBoundingClientRect();
          return [Math.round(box.x + 10), Math.round(box.y + box.height / 2)];
        })()`,
        true,
      )) as [number, number];
      contents.sendInputEvent({ type: "mouseDown", x, y, button: "right", clickCount: 1 });
      contents.sendInputEvent({ type: "mouseUp", x, y, button: "right", clickCount: 1 });
      const menu = await shown;
      const labels = menu.items.map((item) => (item.type === "separator" ? "-" : item.label));
      let copied = false;
      const copy = contents.copy.bind(contents);
      contents.copy = () => {
        copied = true;
        copy();
      };
      menu.items.find((item) => item.label === "Copy" || item.label === "Kopírovat")?.click();
      contents.copy = copy;
      return { labels, copied };
    });
    assert.include(
      [
        ["Cut", "Copy", "Paste", "-", "Select all"].join("|"),
        ["Vyjmout", "Kopírovat", "Vložit", "-", "Vybrat vše"].join("|"),
      ],
      outcome.labels.join("|"),
    );
    assert.isTrue(outcome.copied);
  });

  it("keeps the page intact on downloads, keeps the folder visible in a narrow window, and reveals the file", async () => {
    await waitForUrl(LAUNCHPAD);
    assert.strictEqual(await downloadFrom("same"), "completed");
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(downloads, "same.md"), "utf8"),
      "# same.md\n",
    );
    assert.deepStrictEqual(await remoteState(LAUNCHPAD), singleVisiblePage);

    const size = await app.evaluate(({ BaseWindow }) => {
      const window = BaseWindow.getAllWindows()[0];
      if (window === undefined) throw new Error("no window");
      const [width, height] = window.getSize();
      window.setSize(720, height ?? 800);
      return { width: width ?? 1280, height: height ?? 800 };
    });
    assert.strictEqual(await downloadFrom("long"), "completed");
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(downloads, LONG), "utf8"), `# ${LONG}\n`);
    const strip = await localPage(app, "view=unified-topbar");
    await strip.locator('[data-download="saved"] .tabs__note-text').waitFor({ state: "visible" });
    const note = await strip.evaluate(() => {
      const text = document.querySelector<HTMLElement>(".tabs__note-text");
      if (text === null) throw new Error("no download note");
      const cut = text.scrollWidth > text.clientWidth;
      const sentence = text.textContent ?? "";
      text.click();
      return { text: sentence, cut };
    });
    await app.evaluate(({ BaseWindow }, { width, height }) => {
      BaseWindow.getAllWindows()[0]?.setSize(width, height);
    }, size);
    assert.isTrue(note.cut, "the sentence is longer than the strip has room for");
    await expect
      .poll(() => output.some((line) => line.includes(`lazurio-app-e2e reveal ${LONG}`)))
      .toBe(true);
    assert.match(note.text, /^\S+ to downloads: |^Sta\S+ do složky downloads: /u);
    assert.isTrue(note.text.endsWith(LONG));
  });
});
