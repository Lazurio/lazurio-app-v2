import type { ElectronApplication } from "playwright-core";

import { quitSteps, quitStepsMark } from "./quit-state.ts";

// A shared profile can contain restarts and other records. Only complete, fixed quit steps belong
// in a failure. Never include a Playwright message, a path or a raw line from the app.
const allowed = [
  /^quit before-quit (?:end-program|wait|install)$/u,
  /^quit (?:program left its run|switches ended|finalizers start|finalizers ended|window-all-closed handled)$/u,
  /^quit ending (?:Native Chat|the helpers|the app's local scheme|the revocation left over|the tailnets)$/u,
  /^quit ending the (?:Device service|Device switches|Device panel|permissions' refresh|update's own quit|updates|tailnet status subscription|updates' changes)$/u,
  /^quit ending the (?:sign-in's changes|network directory|sign-in's IPC|unrevoked sign-out's notice|updates' IPC|Device's IPC|shell bridge|Chat selection listeners)$/u,
  /^quit ending the (?:last window's end|child processes' watch|before-quit listener|tray or menu bar|window IPC|network setting watch|window subscription|window visibility check)$/u,
  /^quit lazurio-(?:tailnet|device) (?:shutdown requested|writer ended|reader ended|exit code observed|stop wait completed|stop wait failed)$/u,
];
// Playwright can repeat this exact log line in a colored launch error.
const color = new RegExp(`\u001b\\[[0-9;]*m`, "gu");
const refused =
  /^(?:\s*(?:- )?\[pid=\d+\]\[out\] )?\[\d+:\d+:\d+(?:\.\d+)?\] INFO \(#\d+\): the app already runs; its window shows\r?$/mu;

interface Start {
  phase: "launch" | "first window" | "Agent Desktop" | "column" | "test" | "close" | "closed";
  child?: Pick<ReturnType<ElectronApplication["process"]>, "exitCode" | "signalCode">;
  observe: (chunk: string) => void;
  snapshot: () => string;
  failure: (error: unknown) => Error;
  seal: () => () => string;
}

export const agentDesktopStart = (
  profile: string | undefined,
  generation: number,
  previous?: Start,
): Start => {
  // Freeze the previous file slice before this start can append. Keep observing the previous
  // process itself: a returned close is not proof of exit.
  const prior = previous?.seal();
  const old = previous?.child;
  const overlap = old?.exitCode === null && old.signalCode === null;
  let mark: number | undefined;
  try {
    if (!overlap) mark = quitStepsMark(profile);
  } catch {
    // A diagnostic read must not stop a launch or expose the profile path.
  }
  let frozen: string | undefined;
  const steps = () => {
    if (frozen !== undefined) return frozen;
    // With two possible writers the file cannot attribute a step to this generation.
    if (overlap) return "ambiguous";
    if (mark === undefined) return "unavailable";
    try {
      return (
        quitSteps(profile, mark)
          .split("\n")
          .filter((line) => allowed.some((pattern) => pattern.test(line)))
          .slice(-12)
          .join(", ") || "none"
      );
    } catch {
      return "unavailable";
    }
  };
  let partial = "";
  let locked = false;
  const details = () => {
    const child = start.child;
    const exit = !child
      ? "unknown"
      : child.exitCode !== null
        ? `code ${child.exitCode}`
        : child.signalCode !== null
          ? "signal"
          : "pending";
    return `exit=${exit} lock=${locked ? "refused" : "unobserved"} steps=${steps()}`;
  };
  const start: Start = {
    phase: "launch",
    observe(chunk) {
      if (locked || start.phase !== "first window") return;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      locked = lines.some((line) => refused.test(line.replace(color, "")));
    },
    snapshot: () =>
      `generation=${generation} phase=${start.phase} ${details()}${prior ? "; " + prior() : ""}`,
    failure(error) {
      if (error instanceof Error && refused.test(error.message.replace(color, ""))) locked = true;
      const reason =
        error instanceof Error && error.name === "TimeoutError" ? "timed out" : "failed";
      return new Error(`agent-desktop: ${start.phase} ${reason}; ${start.snapshot()}`);
    },
    seal() {
      frozen = steps();
      return () => `previous=${generation} ${details()}`;
    },
  };
  return start;
};
