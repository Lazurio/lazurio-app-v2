import type { ElectronApplication } from "playwright-core";

import { quitSteps, quitStepsMark } from "./quit-state.ts";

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
  seal: (exited: boolean) => void;
  asPrevious: () => string;
}

// One registry per temporary profile. Register before awaiting Playwright. A rejected launch
// with no child handle is still a possible writer, even after a later process has exited.
export const agentDesktopStarts = (profile: string | undefined) => {
  const writers = new Set<Start>();
  let generation = 0;
  return (attached?: Start): Start => {
    for (const writer of writers) {
      const child = writer.child;
      const exited = child !== undefined && (child.exitCode !== null || child.signalCode !== null);
      writer.seal(exited);
      if (exited) writers.delete(writer);
    }
    const start = agentDesktopStart(profile, ++generation, writers.size > 0, attached);
    writers.add(start);
    return start;
  };
};

const agentDesktopStart = (
  profile: string | undefined,
  generation: number,
  overlap: boolean,
  previous?: Start,
): Start => {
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
          .filter((line) => line.startsWith("quit "))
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
      `generation=${generation} phase=${start.phase} ${details()}${previous ? "; " + previous.asPrevious() : ""}`,
    failure(error) {
      if (start.child === undefined) frozen = "ambiguous";
      if (error instanceof Error && refused.test(error.message.replace(color, ""))) locked = true;
      const reason =
        error instanceof Error && error.name === "TimeoutError" ? "timed out" : "failed";
      return new Error(`agent-desktop: ${start.phase} ${reason}; ${start.snapshot()}`);
    },
    // Never reclassify a shared interval as exclusive when the other writer exits.
    seal(exited) {
      frozen = exited ? steps() : "ambiguous";
    },
    asPrevious: () => `previous=${generation} ${details()}`,
  };
  return start;
};
