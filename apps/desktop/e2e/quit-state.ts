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
export const processTree = (pid: number | undefined, listing: string): string => {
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
  const family = new Set([String(pid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { id, parent } of rows) {
      if (id !== undefined && parent !== undefined && family.has(parent) && !family.has(id)) {
        family.add(id);
        grew = true;
      }
    }
  }
  return rows
    .filter(({ id }) => id !== undefined && family.has(id))
    .map(({ line }) => line)
    .join("\n");
};

const processState = (child: AppProcess | undefined): string => {
  const listed = NodeChildProcess.spawnSync("ps", ["-eo", "pid,ppid,stat,etime,comm"], {
    encoding: "utf8",
  });
  const tree = processTree(child?.pid, listed.stdout ?? "");
  return [
    `app process ${child?.pid}: exitCode ${child?.exitCode}, signal ${child?.signalCode}`,
    `its processes:\n${tree || "(none, or not listed)"}`,
  ].join("\n");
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
): string =>
  `${processState(child)}\nquit steps:\n${quitSteps(userData, since)}${quitOutput(output)}`;

// Closes the app as app.close() does; a close still running after `within` prints where the quit
// stopped, sends SIGKILL to the app's process and fails.
export const closeOrTell = async (
  app: ElectronApplication,
  options: {
    readonly name: string;
    readonly child: AppProcess | undefined;
    readonly userData: string | undefined;
    readonly output: ReadonlyArray<string>;
    readonly within?: number;
    // The steps file's end before this launch (quitStepsMark), when its data had a launch before.
    readonly since?: number;
  },
): Promise<void> => {
  const within = options.within ?? 45_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The timer ends with the race, also when the close fails.
  const closed = await Promise.race([
    app.close().then(() => true),
    new Promise<false>((resolve) => {
      // @effect-diagnostics-next-line globalTimers:off - Playwright's close, a plain promise, is bounded.
      timer = setTimeout(() => resolve(false), within);
    }),
  ]).finally(() => clearTimeout(timer));
  if (closed) return;
  process.stderr.write(
    `${options.name}: app.close() did not end within ${within} ms\n` +
      quitReport(options.child, options.userData, options.output, options.since),
  );
  options.child?.kill("SIGKILL");
  throw new Error(`${options.name}: app.close() did not end within ${within} ms`);
};
