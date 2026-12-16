import type { ElectronApplication } from "playwright-core";

import type { signInOutput } from "./first-run-address.ts";
import { observeClose } from "./native-chat-close.ts";
import { readQuitSteps } from "./quit-state.ts";
import { removeUserData } from "./user-data.ts";

export type FirstRunStage =
  | "launch"
  | "sign-in output"
  | "status column"
  | "test body"
  | "double submit panel"
  | "copy link"
  | "link handoff"
  | "authorize"
  | "fill return"
  | "submit twice"
  | "signed-in panel"
  | "double submit result";

// Main-process evaluations and close() have no Playwright locator timeout.
// Keep the global test limit intact and leave room for cleanup on failure.
export const bounded = async <A>(step: string | Error, operation: Promise<A>) => {
  const signal = AbortSignal.timeout(10_000);
  const timeout = Promise.withResolvers<never>();
  const fail = () =>
    timeout.reject(typeof step === "string" ? new Error(`First run: ${step} timed out`) : step);
  signal.addEventListener("abort", fail);
  try {
    return await Promise.race([operation, timeout.promise]);
  } finally {
    signal.removeEventListener("abort", fail);
  }
};

type TestApp = Pick<ElectronApplication, "process" | "close">;

// The outer test can expire during cleanup. Report failures before the next wait.
const report = (message: string) => {
  try {
    process.stderr.write(`First run: ${message}\n`);
  } catch {
    // The final error still carries the failure if stderr is unavailable.
  }
};

const closeTestApp = async (app: TestApp, profile: string, failures: string[]) => {
  const child = app.process();
  const snapshot = observeClose(child);
  // Only our own deadline can mean pending, even if Playwright rejects with a timeout.
  const closeDeadline = new Error("Electron shutdown timed out");
  try {
    await bounded(closeDeadline, app.close());
  } catch (error) {
    const result = error === closeDeadline ? "pending" : "rejected";
    const trace = snapshot(result);
    const steps = readQuitSteps(profile, 0);
    const last = steps ? (steps.steps.at(-1) ?? "none") : "unavailable";
    const state =
      child.signalCode !== null ? "signalled" : child.exitCode !== null ? "exited" : "running";
    const message = `Electron shutdown ${result}, process=${state}, last=${last}, ${trace}`;
    failures.push(message);
    report(message);
    if (child.exitCode === null && child.signalCode === null) {
      const exitDeadline = new Error("Electron process exit timed out");
      const exited = Promise.withResolvers<void>();
      const onExit = () => exited.resolve();
      child.once("exit", onExit);
      try {
        child.kill("SIGKILL");
        await bounded(exitDeadline, exited.promise);
      } catch (exitError) {
        failures.push(
          exitError === exitDeadline ? "process exit timed out" : "process stop failed",
        );
      } finally {
        child.off("exit", onExit);
      }
    }
    return;
  }
  const trace = snapshot("resolved");
  if (failures.length > 0) failures.push(trace);
};

// Discard exception text at the suite boundary. An assertion or a Playwright error can
// include the return address. Keep the failed stage even if every cleanup step fails.
export const finishFirstRun = async (
  app: TestApp | undefined,
  profile: string,
  output: Pick<ReturnType<typeof signInOutput>, "count" | "dispose"> | undefined,
  failedAt: FirstRunStage | undefined,
) => {
  const failures: string[] = [];
  if (failedAt) failures.push(`failed at ${failedAt}`);
  try {
    output?.dispose();
  } catch {
    failures.push("output cleanup failed");
  }
  if (failures.length > 0) report(failures.join("; "));
  try {
    if (app) await closeTestApp(app, profile, failures);
  } catch {
    failures.push("Electron cleanup failed");
  }
  try {
    removeUserData(profile);
  } catch {
    failures.push("profile cleanup failed");
  }
  if (failures.length > 0) {
    throw new Error(`First run: ${failures.join("; ")}; handoffs=${output?.count() ?? 0}`);
  }
};
