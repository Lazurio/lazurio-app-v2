// @effect-diagnostics-next-line nodeBuiltinImport:off - A single best-effort E2E pipe write.
import * as NodeFS from "node:fs";

// One independent callback in the unpackaged fixture. This is not the Effect deadline.
// Keep it off the steps file: its last write dates the last real quit phase.
export const observeDeviceWait = (write = (line: string) => NodeFS.writeSync(1, line)) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (step: string) => {
    if (step === "lazurio-device stop wait started" && timer === undefined) {
      const start = performance.now();
      // @effect-diagnostics-next-line globalTimers:off - Observe the main loop independently of Effect.
      timer = setTimeout(() => {
        try {
          // A stream write can emit an asynchronous EPIPE after this callback returns.
          // Skip a busy pipe. A single descriptor write fails here without an error listener.
          if (
            performance.now() - start > 2000 &&
            process.stdout.writable &&
            !process.stdout.writableLength
          )
            write("lazurio-app-e2e device-wait-loop\n");
        } catch {
          // A lost signal leaves progress unconfirmed.
        }
      }, 2100);
      timer.unref();
    } else if (
      step === "lazurio-device stop wait completed" ||
      step === "lazurio-device stop wait failed"
    ) {
      clearTimeout(timer);
    }
  };
};
