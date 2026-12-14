// End-to-end: the start after a quit that could not install an update says so once in the label at
// the end of the tab strip, which needs no permission of the system. Its "?" says why, and the
// app's status from there ends it for this run; the next start stays quiet.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes the app's note on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the remote page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let server: NodeHttp.Server;
let origin: string;
let userData: string;
let app: ElectronApplication | undefined;

const launch = async (): Promise<ElectronApplication> => {
  const started = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `${origin}/`,
    },
  });
  await started.firstWindow();
  return started;
};

beforeAll(async () => {
  server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>page</title><p>page</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  origin = `http://127.0.0.1:${address.port}`;
  userData = temporaryUserData();
  // A Mac asked for an administrator when the person quit, and nobody allowed it.
  NodeFS.writeFileSync(
    NodePath.join(userData, "update-not-installed.json"),
    JSON.stringify({ version: "99.0.0", reason: "administrator", noticed: false }),
  );
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe("Lazurio App GEN4's label after an update that could not install", () => {
  it("says once that an update waits, until its ? opened the app's status", async () => {
    app = await launch();
    const bar = await localPage(app, "view=unified-topbar");
    const update = bar.locator('[data-strip-label="update"][data-update-reason="administrator"]');
    await update.waitFor();
    assert.match(await update.locator(".tabs__state").innerText(), /Lazurio App 99\.0\.0/u);
    // An unpackaged app never has an update ready: no Update, only "?" with the sentence and the
    // way to the app's status.
    assert.strictEqual(await update.locator('[data-action="update-install"]').count(), 0);
    const columnVisible = () =>
      app?.evaluate(({ BaseWindow }) =>
        BaseWindow.getAllWindows()[0]?.contentView.children[0]?.getVisible(),
      );
    assert.isFalse(await columnVisible());
    await update.locator('[data-action="status-bubble"]').click();
    const bubble = bar.locator("[data-status-bubble]");
    assert.match(
      await bubble.locator('[data-bubble-item="update"]').innerText(),
      /Lazurio App 99\.0\.0 is waiting to install: on this Mac an administrator has to allow it\.|Lazurio App 99\.0\.0 čeká na instalaci: na tomto Macu ji musí povolit správce\./u,
    );
    await bubble.locator('[data-action="status-show"]').click();
    await expect.poll(columnVisible).toBe(true);
    await update.waitFor({ state: "detached" });
    // The status keeps the note for the Updates section.
    const status = await bar.evaluate(() => window.lazurio.status());
    assert.isNull(status.updateWaits);
    assert.deepStrictEqual(status.updates.notInstalled, {
      version: "99.0.0",
      reason: "administrator",
    });
  });

  it("stays quiet at the next start of the same build", async () => {
    await app?.close();
    app = await launch();
    const bar = await localPage(app, "view=unified-topbar");
    const status = await bar.evaluate(() => window.lazurio.status());
    assert.isNull(status.updateWaits);
    assert.strictEqual(await bar.locator('[data-strip-label="update"]').count(), 0);
  });
});

// A start nobody sees, hidden at sign-in, does not count as said: the next start says it again,
// and a start whose window shows the label marks it seen.
describe("Lazurio App GEN4's label after an update that could not install, in a hidden start", () => {
  let hiddenData: string;
  let hidden: ElectronApplication | undefined;
  const notePath = () => NodePath.join(hiddenData, "update-not-installed.json");
  const noticed = () =>
    (JSON.parse(NodeFS.readFileSync(notePath(), "utf8")) as { noticed: boolean }).noticed;
  const launchWith = (extra: ReadonlyArray<string>) =>
    _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), ...extra],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...process.env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: hiddenData,
        LAZURIO_APP_E2E_REMOTE_URL: `${origin}/`,
      },
    });

  beforeAll(() => {
    hiddenData = temporaryUserData();
    NodeFS.writeFileSync(
      notePath(),
      JSON.stringify({ version: "99.0.1", reason: "failed", noticed: false }),
    );
  });

  afterAll(async () => {
    await hidden?.close();
    removeUserData(hiddenData);
  });

  it("says it again at the start after a hidden one, and marks it once the label shows", async () => {
    hidden = await launchWith(["--hidden"]);
    const hiddenBar = await localPage(hidden, "view=unified-topbar");
    await hiddenBar
      .locator('[data-strip-label="update"][data-update-reason="failed"]')
      .waitFor({ state: "attached" });
    await hidden.close();
    hidden = undefined;
    assert.isFalse(noticed());
    hidden = await launchWith([]);
    const bar = await localPage(hidden, "view=unified-topbar");
    const update = bar.locator('[data-strip-label="update"][data-update-reason="failed"]');
    await update.waitFor();
    assert.match(await update.locator(".tabs__state").innerText(), /Lazurio App 99\.0\.1/u);
    await expect.poll(noticed).toBe(true);
  });
});
