// @effect-diagnostics-next-line nodeBuiltinImport:off - Keep the Vitest hook deadline live during profile removal.
import * as NodeFS from "node:fs";

import type { ElectronApplication } from "playwright-core";

import { observeClose } from "./native-chat-close.ts";
import { readQuitSteps } from "./quit-state.ts";
import { REMOVE_USER_DATA_OPTIONS } from "./user-data.ts";

interface PageServer {
  readonly listening: boolean;
  closeAllConnections(): void;
  close(done: (error?: Error) => void): void;
}

// The nested suite has one 60 s hook budget. Vitest can finish that hook while
// its promise is still pending. The surrounding hook reports what is left, without waiting.
export const childGoneCleanup = () => {
  let started = false;
  let pending: (() => void) | undefined;

  const run = async (
    app: Pick<ElectronApplication, "close" | "process"> | undefined,
    profile: string | undefined,
    server: PageServer | undefined,
  ) => {
    // One instance belongs to the suite's single afterAll, including its late callbacks.
    if (started) throw new Error("GPU test: cleanup already started");
    started = true;
    let expired = false;
    const failures: string[] = [];
    const fail = (message: string) => {
      failures.push(message);
      try {
        process.stderr.write(`GPU test: ${message}\n`);
      } catch {
        // A failed diagnostic must not prevent the remaining cleanup.
      }
    };
    const stopServer = async (afterTimeout = false) => {
      if (!server?.listening) return;
      try {
        server.closeAllConnections();
      } catch {
        fail("server connections failed");
      }
      if (!afterTimeout) pending = () => fail("server close pending");
      try {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      } catch {
        fail("server close failed");
      } finally {
        pending = undefined;
      }
    };

    if (app) {
      const child = app.process();
      const snapshot = observeClose(child);
      const report = (result: "pending" | "rejected") => {
        const trace = snapshot(result);
        const steps = readQuitSteps(profile, 0);
        const last = steps ? (steps.steps.at(-1) ?? "none") : "unavailable";
        const state =
          child.signalCode !== null ? "signalled" : child.exitCode !== null ? "exited" : "running";
        fail(`Electron close ${result}, process=${state}, last=${last}, ${trace}`);
      };
      pending = () => {
        expired = true;
        report("pending");
        void stopServer(true);
      };
      try {
        await app.close();
        if (expired) return;
        snapshot("resolved");
      } catch {
        if (expired) return;
        report("rejected");
      }
      pending = undefined;
      // Never remove a profile on a late settlement or while the owner may still use it.
      if (profile !== undefined && (child.exitCode !== null || child.signalCode !== null)) {
        pending = () => {
          expired = true;
          fail("profile removal pending");
          void stopServer(true);
        };
        try {
          await NodeFS.promises.rm(profile, REMOVE_USER_DATA_OPTIONS);
        } catch {
          fail("profile removal failed");
        }
        pending = undefined;
      } else if (profile !== undefined) {
        fail("profile retained: exit unconfirmed");
      }
    } else if (profile !== undefined) {
      fail("profile retained: launch unconfirmed");
    }
    if (!expired) await stopServer();
    if (failures.length) throw new Error(`GPU test: ${failures.join("; ")}`);
  };

  return {
    run,
    reportPending: () => {
      const report = pending;
      pending = undefined;
      report?.();
    },
  };
};
