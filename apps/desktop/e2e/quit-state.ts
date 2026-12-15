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

// The quit's steps the app wrote since the mark, apart from an earlier launch's with the same data.
// None says only that no step was written: holdQuit may have held the quit before its first step.
export const quitSteps = (userData: string | undefined, since = 0): string => {
  const file = restartsFile(userData);
  const written =
    file !== undefined && NodeFS.existsSync(file)
      ? NodeFS.readFileSync(file).subarray(since).toString("utf8")
      : "";
  const label = since > 0 ? "since this launch" : "of this data";
  return written === "" ? `(no quit step written ${label})\n` : `(${label})\n${written}`;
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
): string =>
  [
    `app process ${child?.pid}: exitCode ${child?.exitCode}, signal ${child?.signalCode}`,
    `its processes:\n${tree}`,
    `quit steps:\n${quitSteps(userData, since)}${quitOutput(output)}`,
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
export const reportAndStop = (message: string, options: QuitDetails): void => {
  const { child, userData, output, since } = options;
  const family = snapshot(child);
  try {
    process.stderr.write(`${message}\n${quitReport(child, userData, output, since, family)}`);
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
  options: QuitDetails & { readonly name: string; readonly within?: number },
): Promise<void> => {
  const within = options.within ?? 45_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The timer ends with the race, also when the close fails.
  let reason: string;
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
  reportAndStop(message, options);
  throw new Error(message);
};
