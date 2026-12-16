// One independent callback in the unpackaged fixture. This is not the Effect deadline.
// Keep it off the steps file: its last write dates the last real quit phase.
export const observeDeviceWait = () => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (step: string) => {
    if (step === "lazurio-device stop wait started" && timer === undefined) {
      const start = performance.now();
      // @effect-diagnostics-next-line globalTimers:off - Observe the main loop independently of Effect.
      timer = setTimeout(() => {
        try {
          if (performance.now() - start > 2000)
            process.stdout.write("lazurio-app-e2e device-wait-loop\n");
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
