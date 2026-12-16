import type { ElectronApplication } from "playwright-core";

type AppProcess = ReturnType<ElectronApplication["process"]>;

// Playwright's Electron onExit runs on ChildProcess "close", which can follow "exit"
// much later. Observe lifecycle events only. Never read or change the pipes.
export const observeClose = (child: AppProcess, now = () => performance.now()) => {
  const started = readTime();
  function readTime() {
    try {
      return now();
    } catch {
      return undefined;
    }
  }
  const elapsed = () => {
    const end = readTime();
    return started !== undefined &&
      end !== undefined &&
      Number.isFinite(end - started) &&
      end >= started
      ? `${Math.round(end - started)}ms`
      : "unknown";
  };

  const remove: Array<() => void> = [];
  const events = new Map<string, string>();
  const watch = (name: string, emitter: NodeJS.EventEmitter, event: "exit" | "close") => {
    events.set(name, "unobserved");
    const observed = () => events.set(name, `observed-${elapsed()}`);
    emitter.once(event, observed);
    remove.push(() => emitter.off(event, observed));
  };
  if (child.exitCode !== null || child.signalCode !== null) events.set("exit", "already-exited");
  else watch("exit", child, "exit");
  // Node has no public flag for a ChildProcess close that preceded registration.
  watch("close", child, "close");
  for (const [name, stream] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
    ["pipe3", child.stdio[3]],
    ["pipe4", child.stdio[4]],
  ] as const) {
    if (!stream) events.set(name, "absent");
    else if (stream.closed) events.set(name, "already-closed");
    else watch(name, stream, "close");
  }

  // The first result wins, even if cleanup produces more events or a late settlement.
  let saved: string | undefined;
  return (result: "resolved" | "rejected" | "pending") => {
    if (saved !== undefined) return saved;
    const duration = elapsed();
    for (const off of remove) off();
    const parts = Array.from(events, ([name, value]) => `${name}=${value}`);
    saved = `close trace elapsed=${duration} promise=${result} ${parts.join(" ")}`;
    return saved;
  };
};
