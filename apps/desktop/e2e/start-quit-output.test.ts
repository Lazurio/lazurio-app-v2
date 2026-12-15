// @effect-diagnostics-next-line nodeBuiltinImport:off - Simulate Electron's stdout independently of exit.
import * as NodeStream from "node:stream";

import { assert, it } from "@effect/vitest";

import { outputLine } from "./start-quit-output.ts";

const gate = "lazurio-app-e2e start-gated";
const held = "lazurio-app-e2e quit-held";
const failed = "lazurio-app-e2e start-watch-failed";
const setup = () => {
  const stdout = new NodeStream.PassThrough();
  const output: string[] = [];
  stdout.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  const child = { stdout, exitCode: null as number | null };
  const closed = new Promise<void>((resolve) => stdout.once("close", resolve));
  const read = (line: typeof gate | typeof held) =>
    outputLine({ child, output }, line).then(
      () => "matched",
      (error: unknown) => (error instanceof Error ? error.message : "unexpected failure"),
    );
  return { child, stdout, closed, read };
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
    assert.strictEqual(stdout.listenerCount("data"), 1);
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
  assert.strictEqual(await state(waiting), "start-quit: output ended before quit-held");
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
