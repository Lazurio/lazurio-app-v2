// End-to-end: the 0248 frame's label in a unified window already open follows the names a Launchpad
// gives later (ShellNames.read → NativeChatCatalog.updateNames). The Launchpad holds its shell.json
// until the bar shows the name from the address; then the bar names the Environment as it does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server is the Launchpad.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { closeOrTell } from "./quit-state.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const BASE_HOST = "team-01.e2e.lazurio.io";
const LAUNCHPAD_HOST = `launchpad.${BASE_HOST}`;
const LAUNCHPAD = `https://${LAUNCHPAD_HOST}`;
const ENVIRONMENT_NAME = "Sdílené Prostředí Žofie";
const ORGANIZATION_NAME = "Ukázková Organizace";

let app: ElectronApplication | undefined;
// The app's process and its output, kept at launch: a close that does not end (#26) says where the
// app's quit stopped.
let child: ReturnType<ElectronApplication["process"]> | undefined;
const output: Array<string> = [];
let userData: string | undefined;
let launchpad: NodeHttps.Server;
let launchpadPort = 0;
// The reads of shell.json the Launchpad holds until the test lets them go.
const heldReads: Array<() => void> = [];

beforeAll(async () => {
  const { cert, key } = selfSigned([LAUNCHPAD_HOST]);
  launchpad = NodeHttps.createServer({ cert, key }, (request, response) => {
    request.resume();
    if (request.url !== "/.lazurio/shell.json") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>launchpad</title><p>launchpad</p>");
      return;
    }
    heldReads.push(() => {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(
        JSON.stringify({
          schema: "lazurio.shell.v1",
          current: "env-e2e",
          environments: [
            {
              id: "env-e2e",
              label: "team-01",
              kind: "team",
              organizations: ["ukazkova"],
              name: ENVIRONMENT_NAME,
            },
          ],
          organizations: [
            { slug: "ukazkova", name: ORGANIZATION_NAME, avatar: null, dashboard: null },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => launchpad.listen(0, "127.0.0.1", resolve));
  const address = launchpad.address();
  if (address === null || typeof address === "string") throw new Error("no Launchpad");
  launchpadPort = address.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => launchpad.close(() => resolve()));
});

afterEach(async () => {
  for (const release of heldReads.splice(0)) release();
  try {
    if (app !== undefined) {
      await closeOrTell(app, { name: "environment-frame-names", child, userData, output });
    }
  } finally {
    app = undefined;
    child = undefined;
    if (userData !== undefined) removeUserData(userData);
    userData = undefined;
  }
});

const launch = async () => {
  userData = temporaryUserData();
  output.length = 0;
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  const rules = [`MAP ${LAUNCHPAD_HOST} 127.0.0.1:${launchpadPort}`, "MAP * ~NOTFOUND"];
  const running = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--show-native-chat",
      `--host-resolver-rules=${rules.join(", ")}`,
      // The Launchpad's run-time certificate, this launch only.
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      // The main window shows the Launchpad, which is when the app reads its names.
      LAZURIO_APP_E2E_REMOTE_URL: `${LAUNCHPAD}/`,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          kind: "team",
          baseHost: BASE_HOST,
          apps: ["launchpad", "t3code"],
          state: "active",
        },
      ]),
    },
  });
  child = running.process();
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  return running;
};

// The frame's label in the unified window's top bar once it satisfies `wanted`; each ask is a round
// trip until the bar shows such a label.
const labelWhen = async (running: ElectronApplication, wanted: (label: string) => boolean) => {
  for (;;) {
    const label = await running.evaluate(async ({ webContents }) => {
      const bar = webContents
        .getAllWebContents()
        .find((each) => each.getURL().includes("view=unified-topbar") && !each.isLoading());
      if (bar === undefined) return null;
      return (await bar.executeJavaScript(
        `document.querySelector(".unified-frame__name")?.textContent ?? null`,
        true,
      )) as string | null;
    });
    if (label !== null && wanted(label)) return label;
  }
};

// Each round trip until the Launchpad holds the app's read of shell.json.
const readHeld = async (running: ElectronApplication) => {
  while (heldReads.length === 0) await running.evaluate(() => undefined);
};

describe("the 0248 frame's label in a window already open", () => {
  it("follows the names a Launchpad gives after the window showed the address's", async () => {
    app = await launch();
    const fromAddress = await labelWhen(app, (label) => label !== "");
    assert.notInclude(fromAddress, ENVIRONMENT_NAME);
    // Open the right panel on the Environment's Launchpad, which triggers ShellNames.read.
    await app.evaluate(async ({ webContents }) => {
      const bar = webContents
        .getAllWebContents()
        .find((each) => each.getURL().includes("view=unified-topbar") && !each.isLoading());
      await bar?.executeJavaScript(`window.lazurio.shell.command({ _tag: "PanelToggle" })`, true);
    });
    await readHeld(app);
    for (const release of heldReads.splice(0)) release();
    const named = await labelWhen(app, (label) => label.includes(ENVIRONMENT_NAME));
    assert.strictEqual(named, `${ENVIRONMENT_NAME} · ${ORGANIZATION_NAME}`);
  });
});

// This fixture supplies records at startup without a real issuer. Exercise the normal sign-out
// action on an already rendered Launchpad while its shell.json is still in flight.
// With no explicit selection there is no selection change to close the panel for us.
it.each(["chosen", "default"])("sign-out drops the %s panel and Chat", async (choice) => {
  const running = await launch();
  app = running;
  const bar = await localPage(running, "view=unified-topbar");
  await bar.evaluate(async (choose) => {
    if (choose) {
      await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
      await window.lazurio.shell.command({ _tag: "SwitcherChoose" });
    }
    await window.lazurio.shell.command({ _tag: "PanelToggle" });
  }, choice === "chosen");
  await readHeld(running);
  const old = await running.evaluate(({ webContents, session }, address) => {
    const all = webContents.getAllWebContents();
    return {
      panel: all.find((page) => page.getURL() === address)?.id,
      chat: all.find((page) => page.session === session.fromPartition("persist:lazurio-chat"))?.id,
    };
  }, `${LAUNCHPAD}/`);
  assert.isDefined(old.panel);
  assert.isDefined(old.chat);
  // An empty catalog masks a stale choice but cannot hide a retained search.
  const previous = await bar.evaluate(async () => {
    await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
    await window.lazurio.shell.command({ _tag: "SwitcherType", query: "previous search" });
    return window.lazurio.shell.getState();
  });
  assert.isDefined(previous.switcher);
  assert.isNotNull(previous.switcher.current);
  assert.isTrue(previous.switcher.open);
  assert.strictEqual(previous.switcher.query, "previous search");
  assert.isTrue(previous.panel.open);
  await bar.evaluate(() => window.lazurio.signOut());
  for (const release of heldReads.splice(0)) release();
  await expect
    .poll(() =>
      running.evaluate(
        ({ webContents }, ids) =>
          webContents.getAllWebContents().some((page) => ids.includes(page.id)),
        [old.panel, old.chat],
      ),
    )
    .toBe(false);
  // The replacement view already exists. Wait for its document, which may still be
  // loading the pinned bundle when the old view disappears.
  const hosted = await running.evaluate(async ({ webContents, session }) => {
    const chat = webContents
      .getAllWebContents()
      .find((page) => page.session === session.fromPartition("persist:lazurio-chat"));
    if (chat === undefined) throw new Error("Missing replacement Chat view");
    if (chat.isLoading() || chat.getURL() === "") {
      await new Promise<void>((resolve) => chat.once("did-stop-loading", () => resolve()));
    }
    const rows: unknown = await chat.executeJavaScript(
      "window.lazurioDesktopHost.getHostedEnvironments()",
    );
    return rows;
  });
  expect(hosted).toEqual([]);
  const after = await bar.evaluate(() => window.lazurio.shell.getState());
  assert.isFalse(after.panel.open);
  assert.isNull(after.frame);
  assert.isDefined(after.switcher);
  assert.isNull(after.switcher.current);
  assert.isFalse(after.switcher.open);
  assert.strictEqual(after.switcher.query, "");
  assert.deepStrictEqual(
    after.switcher.sections.flatMap((section) => section.rows),
    [],
  );
});
