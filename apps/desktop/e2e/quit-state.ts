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

export const processState = (child: AppProcess | undefined): string => {
  const listed = NodeChildProcess.spawnSync("ps", ["-eo", "pid,ppid,stat,etime,args"], {
    encoding: "utf8",
  });
  const rows = (listed.stdout ?? "")
    .split("\n")
    .map((line) => ({ line, ids: /^\s*(\d+)\s+(\d+)/u.exec(line) }))
    .filter((row) => row.ids !== null);
  // The app's process and everything below it: Electron's own processes and the helpers.
  const family = new Set([String(child?.pid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (family.has(row.ids?.[2] ?? "") && !family.has(row.ids?.[1] ?? "")) {
        family.add(row.ids?.[1] ?? "");
        grew = true;
      }
    }
  }
  const tree = rows
    .filter((row) => family.has(row.ids?.[1] ?? ""))
    .map((row) => row.line)
    .join("\n");
  return [
    `app process ${child?.pid}: exitCode ${child?.exitCode}, signal ${child?.signalCode}`,
    `its processes:\n${tree || "(none, or not listed)"}`,
  ].join("\n");
};

// The quit's steps the app wrote: none means the quit never reached the app's program.
export const quitSteps = (userData: string | undefined): string => {
  const file = userData === undefined ? undefined : NodePath.join(userData, "e2e-restarts");
  return file !== undefined && NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8")
    : "(no quit step written)\n";
};

// Closes the app as app.close() does; a close still running after `within` prints where the quit
// stopped, ends the app's process so later files start clean, and fails.
export const closeOrTell = async (
  app: ElectronApplication,
  options: {
    readonly name: string;
    readonly child: AppProcess | undefined;
    readonly userData: string | undefined;
    readonly output: ReadonlyArray<string>;
    readonly within?: number;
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
  const last = options.output.join("").split("\n").slice(-60).join("\n");
  process.stderr.write(
    `${options.name}: app.close() did not end within ${within} ms\n` +
      `${processState(options.child)}\nquit steps:\n${quitSteps(options.userData)}${last}\n`,
  );
  options.child?.kill("SIGKILL");
  throw new Error(`${options.name}: app.close() did not end within ${within} ms`);
};
