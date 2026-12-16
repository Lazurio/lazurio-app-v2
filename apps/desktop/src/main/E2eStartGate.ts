import * as Effect from "effect/Effect";

interface Watcher {
  once(event: "error", fail: () => void): void;
  close(): void;
}

// Only the unpackaged test hook supplies a gate. Register before checking the file so that
// opening it in between cannot be missed. Never pass a watch error (it includes the path) on.
export const waitForStartGate = (
  watch: (changed: () => void) => Watcher,
  opened: () => boolean,
  report: (step: "start-gated" | "start-watch-failed") => void,
) =>
  Effect.callback<void>((resume) => {
    let watcher: Watcher | undefined;
    let finished = false;
    const close = () => {
      finished = true;
      watcher?.close();
      watcher = undefined;
    };
    const failed = () => {
      if (finished) return;
      close();
      report("start-watch-failed");
      resume(Effect.die("E2E start gate watch failed"));
    };
    const check = () => {
      if (finished || !opened()) return;
      close();
      resume(Effect.void);
    };
    try {
      watcher = watch(check);
    } catch {
      failed();
      return;
    }
    watcher.once("error", failed);
    report("start-gated");
    check();
    return Effect.sync(close);
  });
