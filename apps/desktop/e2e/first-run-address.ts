// @effect-diagnostics-next-line nodeBuiltinImport:off - The launched Electron child's stdout.
import type * as NodeStream from "node:stream";

type Route = "system-browser" | "sign-in-offered";

// One reader per launch. A handoff can precede the assertion or span several chunks.
// Keep only complete handoffs and never include their contents in diagnostics.
export const signInOutput = (stdout: NodeStream.Readable | null) => {
  if (!stdout) throw new Error("Missing Electron stdout");
  const offers: Array<{ route: string; address: string }> = [];
  let partial = "";
  let ended = stdout.readableEnded || stdout.destroyed;
  let notify: (() => void) | undefined;
  const read = (chunk: Buffer) => {
    const lines = (partial + chunk.toString("utf8")).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const match = /lazurio-app-e2e (system-browser|sign-in-offered) (\S+)\r?$/u.exec(line);
      if (match?.[1] && match[2]) offers.push({ route: match[1], address: match[2] });
    }
    notify?.();
  };
  const end = () => {
    ended = true;
    notify?.();
  };
  stdout.on("data", read).on("end", end).on("close", end).on("error", end);
  return {
    count: () => offers.length,
    nextAddress: (route: Route, attempt: number, signal = AbortSignal.timeout(10_000)) =>
      new Promise<string>((resolve, reject) => {
        const label = `${route} attempt ${attempt}`;
        const check = () => {
          const offer = offers[attempt - 1];
          if (!offer && !ended && !signal.aborted) return;
          notify = undefined;
          signal.removeEventListener("abort", check);
          if (!offer) reject(new Error(`${label}: ${ended ? "output ended" : "missing handoff"}`));
          else if (offer.route !== route) reject(new Error(`${label}: wrong handoff`));
          else resolve(offer.address);
        };
        if (notify) return reject(new Error(`${label}: overlapping waits`));
        notify = check;
        signal.addEventListener("abort", check);
        check();
      }),
    dispose: () => {
      stdout.off("data", read).off("end", end).off("close", end).off("error", end);
      end();
    },
  };
};
