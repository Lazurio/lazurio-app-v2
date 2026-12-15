// @effect-diagnostics-next-line nodeBuiltinImport:off - Simulate Electron's stdout independently of exit.
import * as NodeStream from "node:stream";

import { assert, it } from "@effect/vitest";

import { captureOutput, outputLine, waitForExit } from "./start-quit-output.ts";

const gate = "lazurio-app-e2e start-gated";
const held = "lazurio-app-e2e quit-held";
const failed = "lazurio-app-e2e start-watch-failed";
const setup = (role: "startup" | "quit request" = "startup") => {
  const stdout = new NodeStream.PassThrough();
  const output = captureOutput(stdout, role);
  const child = { stdout, exitCode: null as number | null };
  const closed = new Promise<void>((resolve) => stdout.once("close", resolve));
  const read = (line: typeof gate | typeof held) =>
    outputLine({ child, output }, line).then(
      () => "matched",
      (error: unknown) => (error instanceof Error ? error.message : "unexpected failure"),
    );
  return { child, stdout, closed, read, output };
};

// Check at a known event boundary, without letting a missing notification hang the suite.
const state = (result: Promise<string>) => Promise.race([result, Promise.resolve("pending")]);

it("fails when stdout ends without the gate, including a wait begun after close", async () => {
  const { child, stdout, closed, read } = setup();
  const waiting = read(gate);
  child.exitCode = 1;
  stdout.end("private output\n");
  await closed;
  assert.strictEqual(await state(waiting), "start-quit: output ended before start-gated");
  const later = read(held);
  await Promise.resolve();
  assert.strictEqual(await state(later), "start-quit: output ended before quit-held");
});

it("accepts a complete buffered line and a split line drained after exit", async () => {
  const { child, stdout, closed, read } = setup();
  stdout.write(gate + "\r\n");
  assert.strictEqual(await read(gate), "matched");
  const waiting = read(held);
  stdout.write(held.slice(0, 8));
  child.exitCode = 0;
  await Promise.resolve();
  assert.strictEqual(await state(waiting), "pending");
  stdout.end(held.slice(8) + "\n");
  await closed;
  assert.strictEqual(await state(waiting), "matched");
  assert.strictEqual(await read(held), "matched");
});

it.each(["", gate.slice(0, -1), gate + "-extra\n", "prefix " + gate + "\n"])(
  "rejects a missing, incomplete or inexact marker at EOF (%#)",
  async (tail) => {
    const { child, stdout, closed, read } = setup();
    child.exitCode = 0;
    const waiting = read(gate);
    stdout.end(tail);
    await closed;
    assert.strictEqual(await state(waiting), "start-quit: output ended before start-gated");
    assert.strictEqual(stdout.listenerCount("data"), 0);
  },
);

it("distinguishes a watch failure without exposing the surrounding output", async () => {
  const { stdout, closed, read } = setup();
  const waiting = read(gate);
  stdout.write("private output\n" + failed + "\n");
  await Promise.resolve();
  assert.strictEqual(await state(waiting), "start-quit: start gate watch failed");
  stdout.end();
  await closed;
});

it("waits for EOF before accepting an exact last marker without a newline", async () => {
  const { child, stdout, closed, read } = setup();
  const waiting = read(gate);
  child.exitCode = 0;
  stdout.write(gate);
  await Promise.resolve();
  assert.strictEqual(await state(waiting), "pending");
  stdout.end();
  await closed;
  assert.strictEqual(await state(waiting), "matched");
});

it("reports the held-quit phase on a broken pipe and detaches its listeners", async () => {
  const { stdout, closed, read } = setup();
  const waiting = read(held);
  stdout.destroy(new Error("private stream error"));
  await closed;
  assert.strictEqual(await state(waiting), "start-quit: output failed at quit-held");
  for (const event of ["end", "close", "error"]) assert.strictEqual(stdout.listenerCount(event), 0);
});

it("reports a watch failure between readiness and the held quit", async () => {
  const { stdout, closed, read } = setup();
  stdout.write(gate + "\n");
  assert.strictEqual(await read(gate), "matched");
  stdout.end(failed + "\n");
  await closed;
  assert.strictEqual(await read(held), "start-quit: start gate watch failed");
});

const exitResult = (
  run: ReturnType<typeof setup>,
  exit: Promise<number | null>,
  first?: ReturnType<typeof setup>,
) =>
  waitForExit({ exit, output: run.output }, first?.output).then(
    (code) => (code === 0 ? "success" : "nonzero"),
    (error: unknown) => (error instanceof Error ? error.message : "unexpected failure"),
  );

const detached = (stdout: NodeStream.Readable) => {
  for (const event of ["data", "end", "close", "error"])
    assert.strictEqual(stdout.listenerCount(event), 0);
};

it("remembers a pipe error before the wait even if a marker was buffered", async () => {
  const run = setup();
  run.stdout.write(gate + "\n");
  run.stdout.emit("error", new Error("private stream error"));
  const waiting = run.read(gate);
  await Promise.resolve();
  assert.strictEqual(await state(waiting), "start-quit: output failed at start-gated");
  run.stdout.end();
  await run.closed;
  assert.strictEqual(
    await exitResult(run, Promise.resolve(0)),
    "start-quit: startup output failed",
  );
  detached(run.stdout);
});

it("fails between marker waits while the second launch has yet to exit", async () => {
  const first = setup();
  const second = setup("quit request");
  first.stdout.write(gate + "\n");
  assert.strictEqual(await first.read(gate), "matched");
  const exit = Promise.withResolvers<number>();
  const result = exitResult(second, exit.promise, first);
  first.stdout.destroy(new Error("private stream error"));
  await first.closed;
  assert.strictEqual(await result, "start-quit: startup output failed");
  assert.strictEqual(await first.read(held), "start-quit: output failed at quit-held");
  exit.resolve(0);
  second.stdout.end();
  await second.closed;
  detached(first.stdout);
  detached(second.stdout);
});

it.each(["startup", "quit request"] as const)(
  "fails on a late %s pipe error even after exit zero",
  async (role) => {
    const run = setup(role);
    if (role === "startup") {
      run.stdout.write(gate + "\n" + held + "\n");
      assert.strictEqual(await run.read(gate), "matched");
      assert.strictEqual(await run.read(held), "matched");
    }
    const result = exitResult(run, Promise.resolve(0));
    await Promise.resolve();
    run.stdout.destroy(new Error("private stream error"));
    await run.closed;
    assert.strictEqual(await result, `start-quit: ${role} output failed`);
    detached(run.stdout);
  },
);

it("does not mistake a premature close of the quit request for clean EOF", async () => {
  const run = setup("quit request");
  run.stdout.destroy();
  await run.closed;
  assert.strictEqual(
    await exitResult(run, Promise.resolve(0)),
    "start-quit: quit request output failed",
  );
  detached(run.stdout);
});

it("drains both clean pipes, preserves the exit status and releases listeners", async () => {
  const first = setup();
  const second = setup("quit request");
  first.stdout.write(gate + "\n");
  assert.strictEqual(await first.read(gate), "matched");
  const request = exitResult(second, Promise.resolve(0), first);
  second.stdout.end("ordinary output\n");
  assert.strictEqual(await request, "success");
  first.stdout.write(held + "\n");
  assert.strictEqual(await first.read(held), "matched");
  const result = exitResult(first, Promise.resolve(0));
  first.stdout.end();
  assert.strictEqual(await result, "success");
  assert.strictEqual(await exitResult(first, Promise.resolve(1)), "nonzero");
  detached(first.stdout);
  detached(second.stdout);
});

it("continues handling errors after end until the pipe closes", async () => {
  const run = setup("quit request");
  const exit = Promise.withResolvers<number>();
  const result = exitResult(run, exit.promise);
  run.stdout.once("end", () => {
    run.stdout.emit("error", new Error("private stream error"));
  });
  run.stdout.end();
  await run.closed;
  assert.strictEqual(await result, "start-quit: quit request output failed");
  exit.resolve(0);
  detached(run.stdout);
});
