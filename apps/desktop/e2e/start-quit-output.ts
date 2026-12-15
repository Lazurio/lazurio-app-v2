// @effect-diagnostics-next-line nodeBuiltinImport:off - The launched test process's stdout.
import type * as NodeStream from "node:stream";

interface Started {
  readonly child: { readonly stdout: NodeStream.Readable | null };
  readonly output: ReadonlyArray<string>;
}

type Marker = "lazurio-app-e2e start-gated" | "lazurio-app-e2e quit-held";

// The child can exit before the pipe has delivered its last bytes. Only the stream knows
// when it has finished. The launch's data listener also keeps lines written before this wait.
export const outputLine = (started: Started, line: Marker): Promise<string> =>
  new Promise((resolve, reject) => {
    const stdout = started.child.stdout;
    const phase = line === "lazurio-app-e2e start-gated" ? "start-gated" : "quit-held";
    const check = () => {
      const written = started.output.join("");
      const lines = written.split(/\r?\n/u);
      // A prefix can grow into a different line. Accept a final unterminated marker only at EOF.
      if (!stdout?.readableEnded) lines.pop();
      const failed = lines.includes("lazurio-app-e2e start-watch-failed");
      const found = lines.includes(line);
      if (!failed && !found && !ended) return;
      stdout?.off("data", check).off("end", finish).off("close", finish).off("error", finish);
      if (failed) reject(new Error("start-quit: start gate watch failed"));
      else if (!found) reject(new Error(`start-quit: output ended before ${phase}`));
      else resolve(written);
    };
    let ended = !stdout || stdout.readableEnded || stdout.destroyed || stdout.closed;
    const finish = () => {
      ended = true;
      check();
    };
    stdout?.on("data", check).once("end", finish).once("close", finish).once("error", finish);
    check();
  });
