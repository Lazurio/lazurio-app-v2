// End-to-end tests only: what a close that does not end (#26) leaves behind, so a failure in CI says
// where the app's quit stopped. The app writes each quit step to its data (main.ts, quitStep); the
// test adds whether its process still runs and which processes are left, Electron's and the
// helpers'. `ps` is missing on Windows, so the processes are not listed there.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A failure lists the app's processes.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's data on disk.
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import type { ElectronApplication } from "playwright-core";

type AppProcess = ReturnType<ElectronApplication["process"]>;

// ps can include a user's home directory even in the executable name. Emit only the numeric
// process relationships, state, elapsed time and fixed roles. Never request command arguments.
export const processTree = (pid: number | undefined, listing: string, available = true) => {
  const rows = listing.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+([A-Za-z+<>-]+)\s+([\d:-]+)\s+(.+)$/u.exec(line);
    if (match === null) return [];
    const [, id, parent, state, elapsed, executable] = match;
    const name = NodePath.basename(executable ?? "");
    const role =
      name === "lazurio-device" || name === "lazurio-tailnet"
        ? name
        : id === String(pid)
          ? "app"
          : "child";
    return [{ id, parent, line: `${id} ${parent} ${state} ${elapsed} ${role}` }];
  });
  const family = new Set(pid === undefined ? [] : [String(pid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { id, parent } of rows) {
      if (id !== undefined && parent !== undefined && family.has(parent) && !family.has(id)) {
        family.add(id);
        grew = true;
      }
    }
  }
  const members = rows.filter(({ id }) => id !== undefined && family.has(id));
  const tree = members.map(({ line }) => line).join("\n");
  return {
    tree: available ? tree || "(no matching processes)" : "(process listing unavailable)",
    descendants: members.map(({ id }) => Number(id)).filter((id) => id !== pid && id > 0),
  };
};

const snapshot = (child: AppProcess | undefined) => {
  const running = child?.exitCode === null && child.signalCode === null;
  const listed = running
    ? NodeChildProcess.spawnSync("ps", ["-eo", "pid,ppid,stat,etime,comm"], { encoding: "utf8" })
    : undefined;
  if (listed === undefined) return { tree: "(process listing not requested)", descendants: [] };
  return processTree(child?.pid, listed.stdout ?? "", !listed.error && listed.status === 0);
};

// Runs a test stage up to `ms` of the test's 60 s limit; past it, whether the check stays false or
// hangs, the stage fails by name.
export const withinStage = async <A>(
  name: string,
  stage: string,
  ms: number,
  ask: () => Promise<A | undefined>,
): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const timedOut = () => new Error(`${name}: ${stage} did not end within ${ms} ms`);
  const deadline = new Promise<never>((_resolve, reject) => {
    // @effect-diagnostics-next-line globalTimers:off - A deadline for plain-promise test stages.
    timer = setTimeout(() => {
      late = true;
      reject(timedOut());
    }, ms);
  });
  void deadline.catch(() => undefined);
  try {
    for (;;) {
      const answer = await Promise.race([ask(), deadline]);
      if (answer !== undefined) return answer;
      if (late) throw timedOut();
    }
  } finally {
    clearTimeout(timer);
  }
};

const restartsFile = (userData: string | undefined) =>
  userData === undefined ? undefined : NodePath.join(userData, "e2e-restarts");

// Where the app's steps file ends now: taken right before a launch, so that the steps of that
// launch alone can be read, apart from an earlier launch's with the same data.
export const quitStepsMark = (userData: string | undefined): number => {
  const file = restartsFile(userData);
  return file !== undefined && NodeFS.existsSync(file) ? NodeFS.statSync(file).size : 0;
};

// A shared profile can contain restarts and other records. Only complete, fixed quit steps belong
// in a failure. Never include a Playwright message, a path or a raw line from the app.
const allowed = [
  /^ends (?:window-all-closed|before-quit)$/u,
  /^quit (?:ending the unified window's views|window destroy start|window destroy returned)$/u,
  /^quit before-quit (?:end-program|wait|install)$/u,
  /^quit (?:program left its run|switches ended|finalizers start|finalizers ended|window-all-closed handled)$/u,
  /^quit ending (?:Native Chat|the helpers|the app's local scheme|the revocation left over|the tailnets)$/u,
  /^quit ending the (?:Device service|Device switches|Device panel|permissions' refresh|update's own quit|updates|tailnet status subscription|updates' changes)$/u,
  /^quit ending the (?:sign-in's changes|network directory|sign-in's IPC|unrevoked sign-out's notice|updates' IPC|Device's IPC|shell bridge|Chat selection listeners)$/u,
  /^quit ending the (?:last window's end|child processes' watch|before-quit listener|tray or menu bar|window IPC|network setting watch|window subscription|window visibility check)$/u,
  /^quit lazurio-(?:tailnet|device) (?:shutdown requested|stop wait started|writer ended|reader ended|exit code observed|stop wait completed|stop wait failed)$/u,
];

const fixedStep = (line: string) => allowed.some((pattern) => pattern.test(line));

// The file is append-only. Its modification time estimates the last write only when the
// snapshot still has the same size and ends with a complete, recognized step of this launch.
export const quitSteps = (
  userData: string | undefined,
  since = 0,
  closeStarted?: number,
): string => {
  const file = restartsFile(userData);
  const label = since > 0 ? "since this launch" : "of this data";
  let timing = closeStarted === undefined ? "" : "last step timing unavailable\n";
  let steps = "";
  try {
    if (file !== undefined && NodeFS.existsSync(file)) {
      const bytes = NodeFS.readFileSync(file);
      const lines = bytes.subarray(since).toString("utf8").split("\n");
      const complete = lines.pop() === "";
      // Discard the first fragment if the previous launch stopped mid-line.
      if (since > 0 && bytes[since - 1] !== 0x0a) lines.shift();
      steps = lines.filter(fixedStep).join("\n");
      if (closeStarted !== undefined && complete && fixedStep(lines.at(-1) ?? "")) {
        const { size, mtimeMs } = NodeFS.statSync(file);
        const now = Clock.Clock.defaultValue().currentTimeMillisUnsafe();
        if (size === bytes.length && mtimeMs >= closeStarted && mtimeMs <= now) {
          timing = `last step at +${Math.round(mtimeMs - closeStarted)} ms, age ${Math.round(now - mtimeMs)} ms (file estimate)\n`;
        }
      }
    }
  } catch {
    // A diagnostic read must not replace the original failure or reveal a profile path.
    return `(quit steps unavailable)\n${timing}`;
  }
  return (steps === "" ? `(no quit step written ${label})\n` : `(${label})\n${steps}\n`) + timing;
};

// stdout can contain a sign-in URL. Keep only the fixed signal of a second, held quit.
export const quitOutput = (output: ReadonlyArray<string>): string =>
  output.join("").split("\n").includes("lazurio-app-e2e quit-held")
    ? "stdout observed quit-held\n"
    : "";

export const quitReport = (
  child: AppProcess | undefined,
  userData: string | undefined,
  output: ReadonlyArray<string>,
  since = 0,
  { tree } = snapshot(child),
  closeStarted?: number,
): string =>
  [
    `app process ${child?.pid}: exitCode ${child?.exitCode}, signal ${child?.signalCode}`,
    `its processes:\n${tree}`,
    `quit steps:\n${quitSteps(userData, since, closeStarted)}${quitOutput(output)}`,
  ].join("\n");

interface QuitDetails {
  readonly child: AppProcess | undefined;
  readonly userData: string | undefined;
  readonly output: ReadonlyArray<string>;
  // The steps file's end before this launch, when its data had a launch before.
  readonly since?: number;
  readonly onReported?: () => void;
}

// Take one snapshot before stopping the app. Once the parent exits its helpers can be reparented.
export const reportAndStop = (
  message: string,
  options: QuitDetails,
  closeStarted?: number,
): void => {
  const { child, userData, output, since } = options;
  const family = snapshot(child);
  try {
    process.stderr.write(
      `${message}\n${quitReport(child, userData, output, since, family, closeStarted)}`,
    );
    options.onReported?.();
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      for (const pid of family.descendants) {
        if (pid === process.pid) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited with its parent.
        }
      }
    }
  }
};

// Report both a rejected close and a deadline before teardown. Playwright errors can include URLs.
export const closeOrTell = async (
  app: Pick<ElectronApplication, "close">,
  options: QuitDetails & {
    readonly name: string;
    readonly within?: number;
    readonly timeLastStep?: boolean;
  },
): Promise<void> => {
  const within = options.within ?? 45_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The timer ends with the race, also when the close fails.
  let reason: string;
  const closeStarted = options.timeLastStep
    ? Clock.Clock.defaultValue().currentTimeMillisUnsafe()
    : undefined;
  try {
    const closed = await Promise.race([
      app.close().then(() => true),
      new Promise<false>((resolve) => {
        // @effect-diagnostics-next-line globalTimers:off - Playwright's close, a plain promise, is bounded.
        timer = setTimeout(() => resolve(false), within);
      }),
    ]);
    if (closed) return;
    reason = `did not end within ${within} ms`;
  } catch {
    reason = "failed";
  } finally {
    clearTimeout(timer);
  }
  const message = `${options.name}: app.close() ${reason}`;
  reportAndStop(message, options, closeStarted);
  throw new Error(message);
};
