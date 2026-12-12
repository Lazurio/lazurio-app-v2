// End-to-end: the 0248 frame's label in a unified window already open follows the names a Launchpad
// gives later (ShellNames.read → NativeChatCatalog.updateNames). The Launchpad holds its shell.json
// until the bar shows the name from the address; then the bar names the Environment as it does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server is the Launchpad.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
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
    await readHeld(app);
    assert.notInclude(fromAddress, ENVIRONMENT_NAME);
    for (const release of heldReads.splice(0)) release();
    const named = await labelWhen(app, (label) => label.includes(ENVIRONMENT_NAME));
    assert.strictEqual(named, `${ENVIRONMENT_NAME} · ${ORGANIZATION_NAME}`);
  });
});
