// @effect-diagnostics-next-line nodeBuiltinImport:off - The launched test process's stdout.
import type * as NodeStream from "node:stream";

// A marker wait covers only part of a launch. Keep handling errors even between waits,
// after the last marker and on the second launch, which has no marker at all.
export const captureOutput = (
  stdout: NodeStream.Readable | null,
  role: "startup" | "quit request",
) => {
  const chunks: string[] = [];
  const closed = Promise.withResolvers<void>();
  // Resolve with a fixed error. A rejected promise could be unhandled before the first wait.
  const failure = Promise.withResolvers<Error>();
  let failed = false;
  const fail = () => {
    failed = true;
    failure.resolve(new Error(`start-quit: ${role} output failed`));
  };
  const append = (chunk: Buffer) => chunks.push(chunk.toString("utf8"));
  const close = () => {
    stdout?.off("data", append).off("error", fail);
    if (!stdout?.readableEnded) fail();
    closed.resolve();
  };
  if (!stdout || stdout.closed) close();
  else stdout.on("error", fail).on("data", append).once("close", close);
  return { chunks, failed: () => failed, failure: failure.promise, closed: closed.promise };
};

type Output = ReturnType<typeof captureOutput>;

interface Started {
  readonly child: { readonly stdout: NodeStream.Readable | null };
  readonly output: Output;
}

// Keep the original exit promise for cleanup. A successful test also needs a clean pipe
// close. While the quit request runs, a failure of the first pipe must still stop the test.
export const waitForExit = async (
  started: { readonly exit: Promise<number | null>; readonly output: Output },
  startup?: Output,
) => {
  const result = await Promise.race([
    Promise.all([started.exit, started.output.closed]),
    started.output.failure,
    ...(startup ? [startup.failure] : []),
  ]);
  if (result instanceof Error) throw result;
  return result[0];
};

type Marker = "lazurio-app-e2e start-gated" | "lazurio-app-e2e quit-held";

// The child can exit before the pipe has delivered its last bytes. Only the stream knows
// when it has finished. The launch's data listener also keeps lines written before this wait.
export const outputLine = (started: Started, line: Marker): Promise<string> =>
  new Promise((resolve, reject) => {
    const stdout = started.child.stdout;
    const phase = line === "lazurio-app-e2e start-gated" ? "start-gated" : "quit-held";
    const check = () => {
      const written = started.output.chunks.join("");
      const lines = written.split(/\r?\n/u);
      // A prefix can grow into a different line. Accept a final unterminated marker only at EOF.
      if (!stdout?.readableEnded) lines.pop();
      const failed = lines.includes("lazurio-app-e2e start-watch-failed");
      const found = lines.includes(line);
      const broken = started.output.failed();
      if (!failed && !found && !ended && !broken) return;
      stdout?.off("data", check).off("end", finish).off("close", finish).off("error", finish);
      if (failed) reject(new Error("start-quit: start gate watch failed"));
      else if (broken) reject(new Error(`start-quit: output failed at ${phase}`));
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
