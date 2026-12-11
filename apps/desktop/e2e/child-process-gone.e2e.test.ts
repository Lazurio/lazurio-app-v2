// End-to-end: when Chromium's GPU process ends, the app's log says so with the process's type, the
// reason and the exit code, and nothing else of it, so a window that stopped painting can be told
// apart in a person's log. The test ends the GPU process as the system would.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the main window's page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

describe("Lazurio App GEN4 when Chromium's GPU process ends", () => {
  let userData: string;
  let server: NodeHttp.Server;
  let app: ElectronApplication;
  const output: Array<string> = [];

  beforeAll(async () => {
    server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>page</title><p>page</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no server address");
    userData = temporaryUserData();
    app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, "..")],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...process.env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_E2E_REMOTE_URL: `http://127.0.0.1:${address.port}/`,
      },
    });
    app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    await localPage(app, "view=unified-topbar");
  });

  afterAll(async () => {
    await app?.close();
    removeUserData(userData);
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  // Resolves with the app's output from the mark on, once it has the line.
  const printed = (line: string, from: number): Promise<string> =>
    new Promise((resolve) => {
      const check = () => {
        const text = output.join("").slice(from);
        if (!text.includes(line)) return;
        app.process().stdout?.off("data", check);
        resolve(text);
      };
      app.process().stdout?.on("data", check);
      check();
    });

  it("logs the GPU process's end with its type, reason and exit code only", async (context) => {
    const gpu = await app.evaluate(
      ({ app: electronApp }) =>
        electronApp.getAppMetrics().find((metric) => metric.type === "GPU")?.pid,
    );
    // A run without a GPU process (software rendering in the browser process) has nothing to end,
    // and says so as skipped.
    if (gpu === undefined) {
      context.skip();
      return;
    }
    const from = output.join("").length;
    process.kill(gpu, "SIGKILL");
    const text = await printed("child process gone", from);
    // The log's colours are no part of what it says.
    const plain = text.replaceAll(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gu"), "");
    const line = plain.slice(plain.indexOf("child process gone")).split("\n").slice(0, 4).join(" ");
    assert.match(line, /type: '?GPU'?/u);
    assert.match(line, /reason: '?(crashed|killed|abnormal-exit)'?/u);
    assert.match(line, /exitCode: -?\d+/u);
    assert.notMatch(line, /serviceName|\bname:/u);
  });
});
