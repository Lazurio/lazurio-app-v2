// End-to-end: when Chromium's GPU process ends, the app's log says so with the process's type, the
// reason and the exit code, and nothing else of it, so a window that stopped painting can be told
// apart in a person's log. The test ends the GPU process as the system would.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the main window's page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, aroundAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { childGoneCleanup } from "./child-process-gone-cleanup.ts";
import { localPage } from "./local-page.ts";
import { temporaryUserData } from "./user-data.ts";

describe("Lazurio App GEN4 when Chromium's GPU process ends", () => {
  const cleanup = childGoneCleanup();
  let stage = "server start";
  let stopping = false;
  const collect = (chunk: Buffer) => output.push(chunk.toString("utf8"));
  let stopWatching: (() => void) | undefined;
  let userData: string | undefined;
  let server: NodeHttp.Server;
  let app: ElectronApplication;
  const output: Array<string> = [];

  const report = (message: string) => {
    try {
      process.stderr.write(`${message}\n`);
    } catch {
      // Preserve the original test failure and still release the fixture.
    }
  };

  aroundAll(async (runSuite) => {
    await runSuite();
    cleanup.reportPending();
  });

  beforeAll(async () => {
    try {
      server = NodeHttp.createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>page</title><p>page</p>");
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (stopping) {
        // The setup hook already timed out. Its rejection alone is no longer visible.
        if (!server.listening) return;
        report("GPU test: late server close requested");
        try {
          server.close((error) => {
            if (error) report("GPU test: late server close failed");
          });
        } catch (error) {
          report("GPU test: late server close failed");
          throw error;
        }
        return;
      }
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no server address");
      stage = "profile creation";
      userData = temporaryUserData();
      stage = "Electron launch";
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
      if (stopping) {
        const reportClose = (result: "requested" | "rejected") => {
          let state = "unavailable";
          try {
            const child = app.process();
            state =
              child.signalCode !== null
                ? "signalled"
                : child.exitCode !== null
                  ? "exited"
                  : "running";
          } catch {
            // Process metadata is optional even when the late app still needs closing.
          }
          report(`GPU test: late Electron close ${result}, process=${state}`);
        };
        reportClose("requested");
        try {
          await app.close();
        } catch (error) {
          reportClose("rejected");
          throw error;
        }
        return;
      }
      stage = "top bar";
      app.process().stdout?.on("data", collect);
      await localPage(app, "view=unified-topbar");
      stage = "GPU lookup";
    } catch {
      throw new Error(`GPU test: ${stage} failed`);
    }
  });

  afterAll(async () => {
    stopping = true;
    stopWatching?.();
    app?.process().stdout?.off("data", collect);
    if (stage !== "passed" && stage !== "skipped") {
      report(`GPU test stopped at ${stage} before cleanup`);
    }
    await cleanup.run(app, userData, server);
  });

  // Resolves with the app's output from the mark on, once it has the line.
  const printed = (line: string, from: number): Promise<string> =>
    new Promise((resolve) => {
      const check = () => {
        const text = output.join("").slice(from);
        if (!text.includes(line)) return;
        stopWatching?.();
        resolve(text);
      };
      stopWatching = () => app.process().stdout?.off("data", check);
      app.process().stdout?.on("data", check);
      check();
    });

  it("logs the GPU process's end with its type, reason and exit code only", async (context) => {
    const gpu = await app
      .evaluate(
        ({ app: electronApp }) =>
          electronApp.getAppMetrics().find((metric) => metric.type === "GPU")?.pid,
      )
      .catch(() => {
        throw new Error("GPU test: GPU lookup failed");
      });
    if (stopping || context.signal.aborted) return;
    // A run without a GPU process (software rendering in the browser process) has nothing to end,
    // and says so as skipped.
    if (gpu === undefined) {
      stage = "skipped";
      context.skip();
      return;
    }
    const from = output.join("").length;
    stage = "GPU stop";
    try {
      process.kill(gpu, "SIGKILL");
    } catch {
      throw new Error("GPU test: GPU stop failed");
    }
    stage = "GPU log";
    const text = await printed("child process gone", from);
    // The log's colours are no part of what it says.
    const plain = text.replaceAll(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gu"), "");
    const line = plain.slice(plain.indexOf("child process gone")).split("\n").slice(0, 4).join(" ");
    stage = "GPU type";
    assert.isTrue(/type: '?GPU'?/u.test(line), stage);
    stage = "GPU reason";
    assert.isTrue(/reason: '?(crashed|killed|abnormal-exit)'?/u.test(line), stage);
    stage = "GPU exit code";
    assert.isTrue(/exitCode: -?\d+/u.test(line), stage);
    stage = "GPU unexpected name";
    assert.isFalse(/serviceName|\bname:/u.test(line), stage);
    stage = "passed";
  });
});
